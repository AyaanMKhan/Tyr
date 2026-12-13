// cli/integrations/notify.ts — deliver notifications to the user's targets
// (PLANNING.md 2.15, setting `notifications.targets`).
//
// Targets:
//   terminal  journaled as a `notification` event; `tyr watch` shows it
//             highlighted and rings the terminal bell. The daemon has no
//             terminal of its own, so the journal is how it reaches one.
//   desktop   a native OS notification (cli/integrations/desktop.ts)
//   slack     a Slack incoming webhook; its URL is notifications.slackWebhook
//   webhook   a JSON POST to notifications.webhook; `webhook:https://…` names
//             the URL in the target itself, for endpoints that need no secret
//             (both in cli/integrations/webhook.ts)
//
// Every notification is journaled, whatever the targets, so `tyr watch`
// and the history always show what Tyr said and where it went; the event's
// `data.targets` says whether a terminal should ring for it.
//
// Anything else in the setting is reported as unsupported and skipped. A
// webhook URL is a credential, so results and the journal name a target
// ("slack", "webhook:hooks.example.com"), never its URL.
//
// A Notifier deduplicates: the same `key` is not delivered again within the
// cooldown, and at most `maxPerWindow` notifications go out per window, so a
// flapping check cannot flood the desktop. News below
// `notifications.minSeverity` is dropped first. Nothing here throws.

import { appendEvent, type TyrEvent } from "../core/events.js";
import { SEVERITIES, type Severity } from "../core/settings-types.js";
import { showDesktopNotification, type DesktopResult, type ShowDesktopOptions } from "./desktop.js";
import { sendSlack, sendWebhook, webhookUrlProblem, type WebhookOptions, type WebhookResult } from "./webhook.js";

export type NotifyTarget = "terminal" | "desktop" | "slack" | "webhook";
export const NOTIFY_TARGETS: readonly NotifyTarget[] = ["terminal", "desktop", "slack", "webhook"];

export type NotificationSeverity = Severity;

/** The `notifications.*` settings a delivery needs; URLs are optional. */
export interface NotificationConfig {
    targets: readonly string[];
    minSeverity?: Severity;
    slackWebhook?: string | null;
    webhook?: string | null;
}

export interface TyrNotification {
    title: string;
    message: string;
    severity: NotificationSeverity;
    /** Dedupe identity: the same key within the cooldown is dropped. */
    key: string;
    /** Extra structured data recorded with the journal event. */
    data?: Record<string, unknown>;
}

/** The `notification` event kind in the journal. */
export const NOTIFICATION_EVENT_KIND = "notification";

export const DEFAULT_COOLDOWN_MS = 10 * 60_000;
export const DEFAULT_WINDOW_MS = 60_000;
export const DEFAULT_MAX_PER_WINDOW = 5;

export interface ParsedTargets {
    targets: NotifyTarget[];
    /** URLs written in the setting itself (`webhook:https://…`). */
    webhookUrls: string[];
    /** Entries Tyr cannot deliver to, safe to show: a URL in one is cut to its host. */
    unsupported: { target: string; reason: string }[];
}

const INLINE_WEBHOOK = /^webhook:(.+)$/i;

/** "webhook:hooks.example.com": says where it goes without the path, which may hold a token. */
function webhookLabel(url: string): string {
    try {
        return `webhook:${new URL(url).host}`;
    } catch {
        return "webhook";
    }
}

/** Normalize the setting: lower-case, deduplicated, known targets first-seen order. */
export function parseTargets(raw: readonly string[]): ParsedTargets {
    const targets: NotifyTarget[] = [];
    const webhookUrls: string[] = [];
    const unsupported: ParsedTargets["unsupported"] = [];
    const reject = (target: string, reason: string): void => {
        if (!unsupported.some((u) => u.target === target && u.reason === reason)) unsupported.push({ target, reason });
    };
    for (const entry of raw) {
        const value = entry.trim();
        if (value === "") continue;
        const name = value.toLowerCase();
        const url = INLINE_WEBHOOK.exec(value)?.[1]?.trim();
        if ((NOTIFY_TARGETS as readonly string[]).includes(name)) {
            if (!targets.includes(name as NotifyTarget)) targets.push(name as NotifyTarget);
        } else if (url !== undefined) {
            const problem = webhookUrlProblem(url);
            if (problem !== null) reject(webhookLabel(url), problem);
            else if (!webhookUrls.includes(url)) webhookUrls.push(url);
        } else if (/^slack:/i.test(value)) {
            reject("slack", 'put the URL in notifications.slackWebhook and use the target "slack"');
        } else {
            // A bare URL pasted as a target may hold a token: show its scheme only.
            reject(value.replace(/:\/\/.*$/s, "://…"), `unknown target (known: ${NOTIFY_TARGETS.join(", ")})`);
        }
    }
    return { targets, webhookUrls, unsupported };
}

export type TargetResult = { target: string; ok: true } | { target: string; ok: false; reason: string };

export interface DeliveryResult {
    /** False when dropped (nothing was sent or journaled). */
    sent: boolean;
    dropped?: "duplicate" | "rate-limited" | "no-targets" | "below-severity";
    results: TargetResult[];
    event: TyrEvent | null;
}

export interface DeliverDeps {
    /** Journal writer; default appendEvent. */
    journal?: (root: string, input: Parameters<typeof appendEvent>[1]) => Promise<TyrEvent | null>;
    /** Desktop delivery; default showDesktopNotification. */
    desktop?: (note: { title: string; message: string; urgency?: "low" | "normal" | "critical" }, options?: ShowDesktopOptions) => Promise<DesktopResult>;
    desktopOptions?: ShowDesktopOptions;
    /** HTTP options for Slack and webhooks (tests inject `fetch`). */
    webhookOptions?: WebhookOptions;
}

/**
 * Send one notification to `config.targets` now, without dedupe or the
 * minimum severity. Outside targets are tried at the same time and first, so
 * the journal event can record which of them worked.
 */
export async function deliverNotification(root: string, note: TyrNotification, config: NotificationConfig, deps: DeliverDeps = {}): Promise<DeliveryResult> {
    const { targets, webhookUrls, unsupported } = parseTargets(config.targets);
    const sends: { target: string; send: () => Promise<DesktopResult | WebhookResult> }[] = [];
    for (const target of targets) {
        if (target === "desktop") {
            const show = deps.desktop ?? showDesktopNotification;
            const urgency = note.severity === "error" ? "critical" : "normal";
            sends.push({ target, send: () => show({ title: note.title, message: note.message, urgency }, deps.desktopOptions) });
        } else if (target === "slack") {
            sends.push({ target, send: withUrl(config.slackWebhook, "notifications.slackWebhook", (url) => sendSlack(url, root, note, deps.webhookOptions)) });
        } else if (target === "webhook") {
            sends.push({ target, send: withUrl(config.webhook, "notifications.webhook", (url) => sendWebhook(url, root, note, deps.webhookOptions)) });
        }
    }
    for (const url of webhookUrls) sends.push({ target: webhookLabel(url), send: () => sendWebhook(url, root, note, deps.webhookOptions) });

    const results: TargetResult[] = await Promise.all(
        sends.map(async ({ target, send }): Promise<TargetResult> => {
            try {
                return { target, ...(await send()) };
            } catch (error) {
                return { target, ok: false, reason: error instanceof Error ? error.message : String(error) };
            }
        }),
    );
    if (targets.includes("terminal")) results.push({ target: "terminal", ok: true });
    for (const { target, reason } of unsupported) results.push({ target, ok: false, reason });

    const journal = deps.journal ?? appendEvent;
    let event: TyrEvent | null;
    try {
        event = await journal(root, {
            source: "tyr",
            kind: NOTIFICATION_EVENT_KIND,
            message: `${note.title}: ${note.message}`,
            data: {
                title: note.title,
                body: note.message,
                severity: note.severity,
                key: note.key,
                targets: [...targets, ...webhookUrls.map(webhookLabel)],
                delivered: results.filter((r) => r.ok).map((r) => r.target),
                failed: results.filter((r): r is Extract<TargetResult, { ok: false }> => !r.ok).map((r) => ({ target: r.target, reason: r.reason })),
                ...(note.data ?? {}),
            },
        });
    } catch {
        event = null;
    }
    // Terminal delivery *is* the journal event.
    if (targets.includes("terminal") && event === null) {
        const index = results.findIndex((r) => r.target === "terminal");
        results[index] = { target: "terminal", ok: false, reason: "could not write the event journal" };
    }
    return { sent: true, results, event };
}

/** A send that needs a URL from the settings: says which setting is missing when it is. */
function withUrl(url: string | null | undefined, key: string, send: (url: string) => Promise<WebhookResult>): () => Promise<WebhookResult> {
    const value = url?.trim() ?? "";
    if (value === "") return async () => ({ ok: false, reason: `${key} is not set (tyr config set --global ${key} -)` });
    return () => send(value);
}

export interface NotifierOptions extends DeliverDeps {
    /** Read the settings at send time, so a `tyr config set` applies without a restart. */
    config: () => Promise<NotificationConfig>;
    cooldownMs?: number;
    windowMs?: number;
    maxPerWindow?: number;
    now?: () => number;
    /** Told about failed targets (the daemon logs them). */
    onFailure?: (result: Extract<TargetResult, { ok: false }>, note: TyrNotification) => void;
}

export interface Notifier {
    notify(note: TyrNotification): Promise<DeliveryResult>;
}

/** A deduplicating, rate-limited sender for long-lived processes (the daemon). */
export function createNotifier(root: string, options: NotifierOptions): Notifier {
    const cooldown = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    const maxPerWindow = options.maxPerWindow ?? DEFAULT_MAX_PER_WINDOW;
    const now = options.now ?? Date.now;
    const lastByKey = new Map<string, number>();
    let recent: number[] = [];
    const reportedFailures = new Set<string>();

    return {
        async notify(note) {
            let config: NotificationConfig;
            try {
                config = await options.config();
            } catch {
                config = { targets: [] };
            }
            if (config.targets.length === 0) return { sent: false, dropped: "no-targets", results: [], event: null };
            if (SEVERITIES.indexOf(note.severity) < SEVERITIES.indexOf(config.minSeverity ?? "info")) {
                return { sent: false, dropped: "below-severity", results: [], event: null };
            }

            const at = now();
            for (const [key, ts] of lastByKey) if (at - ts >= cooldown) lastByKey.delete(key);
            if (lastByKey.has(note.key)) return { sent: false, dropped: "duplicate", results: [], event: null };
            recent = recent.filter((ts) => at - ts < windowMs);
            if (recent.length >= maxPerWindow) return { sent: false, dropped: "rate-limited", results: [], event: null };

            lastByKey.set(note.key, at);
            recent.push(at);
            const result = await deliverNotification(root, note, config, options);
            for (const r of result.results) {
                if (r.ok) {
                    reportedFailures.delete(r.target);
                    continue;
                }
                // Log a broken target once until it works again, not on every notification.
                if (reportedFailures.has(r.target)) continue;
                reportedFailures.add(r.target);
                try {
                    options.onFailure?.(r, note);
                } catch {
                    // Observer only.
                }
            }
            return result;
        },
    };
}
