// cli/integrations/webhook.ts — deliver a notification over HTTP: a Slack
// incoming webhook or any endpoint that takes JSON (PLANNING.md 2.15).
//
// A webhook URL is a credential (whoever has it can post), so it never
// appears in a result, a log line or the journal: failures name the target
// and at most the host. Likely secrets in the text are masked before it
// leaves the machine, and only the project's directory name is sent, never
// its path.
//
// Plain http is refused except to this machine, and redirects are not
// followed: the payload goes to the host the user named or nowhere.
//
// Nothing here throws. `fetch` is injectable so tests never use the network.

import * as path from "node:path";
import { redactSecrets } from "../core/claude-hooks.js";

export interface WebhookNote {
    title: string;
    message: string;
    severity: "info" | "warning" | "error";
    data?: Record<string, unknown>;
}

export type WebhookResult = { ok: true } | { ok: false; reason: string };

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface WebhookOptions {
    fetch?: FetchLike;
    timeoutMs?: number;
    now?: () => Date;
}

/** The engine waits for delivery, so a dead endpoint must not hold it long. */
export const WEBHOOK_TIMEOUT_MS = 5_000;
export const WEBHOOK_PAYLOAD_VERSION = 1;
/** Slack cuts longer messages itself; keep the payload small. */
export const WEBHOOK_TEXT_CHARS = 3_000;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Why `url` cannot be used as a webhook, or null when it can. Never quotes the URL. */
export function webhookUrlProblem(url: string): string | null {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return "not a valid URL";
    }
    if (parsed.protocol === "https:") return null;
    if (parsed.protocol === "http:" && LOCAL_HOSTS.has(parsed.hostname)) return null;
    return "must be an https:// URL";
}

function outgoing(text: string): string {
    const clean = redactSecrets(text.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ")).trim();
    const chars = Array.from(clean);
    return chars.length <= WEBHOOK_TEXT_CHARS ? clean : `${chars.slice(0, WEBHOOK_TEXT_CHARS - 1).join("")}…`;
}

/** Slack's three control characters; escaping them also defuses <!channel> and <@user>. */
function escapeSlack(text: string): string {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const SLACK_ICONS: Record<WebhookNote["severity"], string> = { error: ":red_circle:", warning: ":large_yellow_circle:", info: ":large_green_circle:" };

export function slackPayload(root: string, note: WebhookNote): { text: string } {
    const project = escapeSlack(path.basename(root));
    return { text: `${SLACK_ICONS[note.severity]} *${escapeSlack(outgoing(note.title))}* (${project})\n${escapeSlack(outgoing(note.message))}` };
}

export function webhookPayload(root: string, note: WebhookNote, now: Date = new Date()): Record<string, unknown> {
    return {
        version: WEBHOOK_PAYLOAD_VERSION,
        source: "tyr",
        project: path.basename(root),
        severity: note.severity,
        title: outgoing(note.title),
        message: outgoing(note.message),
        sentAt: now.toISOString(),
        data: note.data ?? {},
    };
}

async function post(url: string, body: unknown, options: WebhookOptions): Promise<{ response: Response } | { reason: string }> {
    const problem = webhookUrlProblem(url);
    if (problem !== null) return { reason: problem };
    const timeoutMs = options.timeoutMs ?? WEBHOOK_TIMEOUT_MS;
    try {
        const response = await (options.fetch ?? fetch)(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
            redirect: "manual",
            signal: AbortSignal.timeout(timeoutMs),
        });
        return { response };
    } catch (error) {
        if (error instanceof Error && error.name === "TimeoutError") return { reason: `no answer within ${Math.round(timeoutMs / 1000)}s` };
        // Only the code (ECONNREFUSED, ENOTFOUND): a message may quote the URL.
        const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
        return { reason: `could not connect${typeof code === "string" ? ` (${code})` : ""}` };
    }
}

function refusal(status: number): string {
    return status >= 300 && status < 400 ? `HTTP ${status}: redirects are not followed` : `HTTP ${status}`;
}

export async function sendSlack(url: string, root: string, note: WebhookNote, options: WebhookOptions = {}): Promise<WebhookResult> {
    const sent = await post(url, slackPayload(root, note), options);
    if ("reason" in sent) return { ok: false, reason: sent.reason };
    if (sent.response.ok) return drain(sent.response);
    // Slack explains itself in one word ("invalid_token", "no_service"); ignore anything else.
    const text = (await sent.response.text().catch(() => "")).trim();
    return { ok: false, reason: `${refusal(sent.response.status)}${/^[a-z_]{1,40}$/.test(text) ? ` (${text})` : ""}` };
}

export async function sendWebhook(url: string, root: string, note: WebhookNote, options: WebhookOptions = {}): Promise<WebhookResult> {
    const sent = await post(url, webhookPayload(root, note, options.now?.()), options);
    if ("reason" in sent) return { ok: false, reason: sent.reason };
    if (sent.response.ok) return drain(sent.response);
    await drain(sent.response);
    return { ok: false, reason: refusal(sent.response.status) };
}

/** Release the connection without reading a body nobody needs. */
async function drain(response: Response): Promise<{ ok: true }> {
    await response.body?.cancel().catch(() => undefined);
    return { ok: true };
}
