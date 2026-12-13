// Notifications (PLANNING.md 2.15): target parsing, delivery, the daemon's
// dedupe/rate limit, desktop commands per platform, the per-pass alert and
// how `tyr watch` renders a notification. No real toast is ever shown: the
// desktop sender and journal are fakes.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import type { TyrEvent, TyrEventInput } from "../cli/core/events.js";
import { desktopCommand, showDesktopNotification, WINDOWS_TOAST_APP_ID, type SpawnSpec } from "../cli/integrations/desktop.js";
import { createNotifier, deliverNotification, parseTargets, type TyrNotification } from "../cli/integrations/notify.js";
import { slackPayload, webhookPayload, webhookUrlProblem, type FetchLike } from "../cli/integrations/webhook.js";
import { passNotification, runNotification } from "../cli/engine/alerts.js";
import type { EngineFinding } from "../cli/engine/findings.js";
import type { EngineState, Problem } from "../cli/engine/model.js";
import { emptyEngineState } from "../cli/engine/repo-state.js";
import type { ReviewPassResult } from "../cli/engine/review.js";
import { formatEvent, wantsBell } from "../cli/ui/event-view.js";

function fakeJournal() {
    const events: TyrEventInput[] = [];
    const journal = async (_root: string, input: TyrEventInput): Promise<TyrEvent> => {
        events.push(input);
        return {
            v: 1,
            id: `e${events.length}`,
            ts: new Date(0).toISOString(),
            source: input.source,
            kind: input.kind,
            message: input.message,
            data: input.data,
        };
    };
    return { events, journal };
}

const NOTE: TyrNotification = { title: "Tyr: test regressed", message: "test regressed: 2 failing", severity: "error", key: "k1" };

/* parseTargets */

test("parseTargets keeps known targets once, case-insensitively, and lists the rest", () => {
    assert.deepEqual(parseTargets(["Desktop", "terminal", "desktop", " ", "Slack", "Webhook:https://x/PathCase", "webhook"]), {
        targets: ["desktop", "terminal", "slack", "webhook"],
        webhookUrls: ["https://x/PathCase"],
        unsupported: [],
    });
    assert.deepEqual(parseTargets([]), { targets: [], webhookUrls: [], unsupported: [] });
});

/* deliverNotification */

test("deliver: desktop and terminal both succeed; the event records targets and delivery", async () => {
    const { events, journal } = fakeJournal();
    const shown: { title: string; urgency?: string }[] = [];
    const result = await deliverNotification(
        "/r",
        NOTE,
        { targets: ["terminal", "desktop"] },
        {
            journal,
            desktop: async (note) => {
                shown.push(note);
                return { ok: true };
            },
        },
    );
    assert.equal(result.sent, true);
    assert.deepEqual(result.results, [
        { target: "desktop", ok: true },
        { target: "terminal", ok: true },
    ]);
    assert.equal(shown.length, 1);
    assert.equal(shown[0]!.urgency, "critical", "an error is urgent");
    assert.equal(events.length, 1);
    assert.equal(events[0]!.kind, "notification");
    assert.deepEqual(events[0]!.data!.targets, ["terminal", "desktop"]);
    assert.deepEqual(events[0]!.data!.delivered, ["desktop", "terminal"]);
});

test("deliver: a failing desktop and unsupported targets are reported, still journaled", async () => {
    const { events, journal } = fakeJournal();
    const result = await deliverNotification(
        "/r",
        { ...NOTE, severity: "info" },
        { targets: ["desktop", "pager"] },
        {
            journal,
            desktop: async () => ({ ok: false, reason: "notify-send not found" }),
        },
    );
    assert.deepEqual(result.results, [
        { target: "desktop", ok: false, reason: "notify-send not found" },
        { target: "pager", ok: false, reason: "unknown target (known: terminal, desktop, slack, webhook)" },
    ]);
    assert.equal(events.length, 1);
    assert.deepEqual(events[0]!.data!.targets, ["desktop"]);
    assert.equal(wantsBell(result.event!), false, "no terminal target, no bell");
});

test("deliver: a desktop sender that throws becomes a failed result", async () => {
    const { journal } = fakeJournal();
    const result = await deliverNotification(
        "/r",
        NOTE,
        { targets: ["desktop"] },
        {
            journal,
            desktop: async () => {
                throw new Error("boom");
            },
        },
    );
    assert.deepEqual(result.results, [{ target: "desktop", ok: false, reason: "boom" }]);
});

test("deliver: terminal fails when the journal cannot be written", async () => {
    const result = await deliverNotification("/r", NOTE, { targets: ["terminal"] }, { journal: async () => null });
    assert.deepEqual(result.results, [{ target: "terminal", ok: false, reason: "could not write the event journal" }]);
});

/* Slack and webhooks */

/** Records requests and answers each with `status` and `body`. */
function fakeFetch(status = 200, body = "ok") {
    const calls: { url: string; init: RequestInit; body: Record<string, unknown> }[] = [];
    const fetch: FetchLike = async (url, init) => {
        calls.push({ url, init, body: JSON.parse(String(init.body)) as Record<string, unknown> });
        return new Response(body, { status });
    };
    return { calls, fetch };
}

const SLACK_URL = "https://hooks.slack.test/services/T0/B0/s3cr3tpath";

test("deliver: slack and webhooks post to their URLs; results and the journal never hold a URL", async () => {
    const { events, journal } = fakeJournal();
    const { calls, fetch } = fakeFetch();
    const result = await deliverNotification(
        "/home/me/app",
        { ...NOTE, data: { opened: [] } },
        { targets: ["slack", "webhook", "webhook:https://in.line.test/p4th"], slackWebhook: SLACK_URL, webhook: "https://w.test/t0ken" },
        { journal, webhookOptions: { fetch } },
    );
    assert.deepEqual(result.results, [
        { target: "slack", ok: true },
        { target: "webhook", ok: true },
        { target: "webhook:in.line.test", ok: true },
    ]);
    assert.deepEqual(calls.map((c) => c.url).sort(), [SLACK_URL, "https://in.line.test/p4th", "https://w.test/t0ken"].sort());
    assert.ok(calls.every((c) => c.init.redirect === "manual" && c.init.method === "POST"));
    const generic = calls.find((c) => c.url.includes("w.test"))!.body;
    assert.equal(generic.source, "tyr");
    assert.equal(generic.project, "app", "the directory name, not its path");
    assert.equal(generic.severity, "error");
    assert.deepEqual(events[0]!.data!.targets, ["slack", "webhook", "webhook:in.line.test"]);
    assert.doesNotMatch(JSON.stringify([events, result.results]), /s3cr3tpath|t0ken|p4th/);
});

test("deliver: a target without its URL, or with an unusable one, says why without quoting it", async () => {
    const { journal } = fakeJournal();
    const { calls, fetch } = fakeFetch();
    const { results } = await deliverNotification(
        "/r",
        NOTE,
        { targets: ["slack", "webhook", "webhook:http://h.test/t0ken", "slack:https://x/t0ken", "https://x/t0ken"], webhook: "http://h.test/t0ken" },
        { journal, webhookOptions: { fetch } },
    );
    assert.equal(calls.length, 0);
    assert.ok(results.every((r) => !r.ok));
    const text = JSON.stringify(results);
    assert.match(text, /notifications\.slackWebhook is not set/);
    assert.match(text, /must be an https/);
    assert.doesNotMatch(text, /t0ken/);
});

test("deliver: HTTP errors, redirects and network failures become reasons", async () => {
    const { journal } = fakeJournal();
    const send = async (target: string, fetch: FetchLike) =>
        (
            await deliverNotification(
                "/r",
                NOTE,
                { targets: [target], slackWebhook: SLACK_URL, webhook: "https://w.test/t0ken" },
                { journal, webhookOptions: { fetch } },
            )
        ).results[0];
    assert.deepEqual(await send("slack", fakeFetch(403, "invalid_token").fetch), { target: "slack", ok: false, reason: "HTTP 403 (invalid_token)" });
    assert.deepEqual(await send("webhook", fakeFetch(404, "Cannot POST /t0ken").fetch), { target: "webhook", ok: false, reason: "HTTP 404" });
    assert.deepEqual(await send("webhook", fakeFetch(302).fetch), { target: "webhook", ok: false, reason: "HTTP 302: redirects are not followed" });
    const refused = async () => {
        throw Object.assign(new TypeError("fetch failed https://w.test/t0ken"), { cause: { code: "ECONNREFUSED" } });
    };
    assert.deepEqual(await send("webhook", refused), { target: "webhook", ok: false, reason: "could not connect (ECONNREFUSED)" });
    const slow = async () => {
        throw new DOMException("t", "TimeoutError");
    };
    assert.deepEqual(await send("webhook", slow), { target: "webhook", ok: false, reason: "no answer within 5s" });
});

test("webhook text: Slack mentions are defused and likely secrets masked", () => {
    const note = { title: "a <!channel> & b", message: "token=hunter2hunter2\nsecond", severity: "error" as const };
    const { text } = slackPayload("/x/app", note);
    assert.match(text, /a &lt;!channel&gt; &amp; b/);
    assert.match(text, /\(app\)\ntoken=\[redacted\]\nsecond$/);
    assert.equal(webhookPayload("/x/app", note, new Date(0)).message, "token=[redacted]\nsecond");
});

test("webhookUrlProblem: https anywhere, http only on this machine", () => {
    assert.equal(webhookUrlProblem("https://x.test/a"), null);
    assert.equal(webhookUrlProblem("http://localhost:8080/a"), null);
    assert.equal(webhookUrlProblem("http://127.0.0.1/a"), null);
    for (const bad of ["http://x.test", "http://localhost.x.test", "file:///etc/passwd", "nope"]) assert.notEqual(webhookUrlProblem(bad), null, bad);
});

/* createNotifier */

test("notifier: the same key is dropped within the cooldown and sent again after it", async () => {
    const { events, journal } = fakeJournal();
    let now = 0;
    const notifier = createNotifier("/r", { config: async () => ({ targets: ["terminal"] }), journal, now: () => now, cooldownMs: 1000 });
    assert.equal((await notifier.notify(NOTE)).sent, true);
    assert.equal((await notifier.notify(NOTE)).dropped, "duplicate");
    assert.equal((await notifier.notify({ ...NOTE, key: "k2" })).sent, true, "other news still goes out");
    now = 1000;
    assert.equal((await notifier.notify(NOTE)).sent, true);
    assert.equal(events.length, 3);
});

test("notifier: at most maxPerWindow per window", async () => {
    const { journal } = fakeJournal();
    let now = 0;
    const notifier = createNotifier("/r", { config: async () => ({ targets: ["terminal"] }), journal, now: () => now, maxPerWindow: 2, windowMs: 100 });
    assert.equal((await notifier.notify({ ...NOTE, key: "a" })).sent, true);
    assert.equal((await notifier.notify({ ...NOTE, key: "b" })).sent, true);
    assert.equal((await notifier.notify({ ...NOTE, key: "c" })).dropped, "rate-limited");
    now = 100;
    assert.equal((await notifier.notify({ ...NOTE, key: "c" })).sent, true);
});

test("notifier: empty or unreadable targets send nothing", async () => {
    const { events, journal } = fakeJournal();
    const empty = createNotifier("/r", { config: async () => ({ targets: [] }), journal });
    assert.equal((await empty.notify(NOTE)).dropped, "no-targets");
    const broken = createNotifier("/r", {
        config: async () => {
            throw new Error("bad settings");
        },
        journal,
    });
    assert.equal((await broken.notify(NOTE)).dropped, "no-targets");
    assert.equal(events.length, 0);
});

test("notifier: a broken target is reported once until it works again", async () => {
    const { journal } = fakeJournal();
    const failures: string[] = [];
    let works = false;
    const notifier = createNotifier("/r", {
        config: async () => ({ targets: ["desktop"] }),
        journal,
        desktop: async () => (works ? { ok: true } : { ok: false, reason: "no display" }),
        onFailure: (failure) => failures.push(failure.reason),
    });
    await notifier.notify({ ...NOTE, key: "1" });
    await notifier.notify({ ...NOTE, key: "2" });
    assert.deepEqual(failures, ["no display"]);
    works = true;
    await notifier.notify({ ...NOTE, key: "3" });
    works = false;
    await notifier.notify({ ...NOTE, key: "4" });
    assert.deepEqual(failures, ["no display", "no display"]);
});

test("notifier: news below minSeverity is dropped and does not start a cooldown", async () => {
    const { events, journal } = fakeJournal();
    let minSeverity: "info" | "warning" | "error" = "warning";
    const notifier = createNotifier("/r", { config: async () => ({ targets: ["terminal"], minSeverity }), journal });
    assert.equal((await notifier.notify({ ...NOTE, severity: "info" })).dropped, "below-severity");
    assert.equal((await notifier.notify({ ...NOTE, key: "w", severity: "warning" })).sent, true);
    minSeverity = "info";
    assert.equal((await notifier.notify({ ...NOTE, severity: "info" })).sent, true, "the setting is read at send time");
    assert.equal(events.length, 2);
});

/* desktop commands */

test("desktopCommand: Windows passes text in env vars, never in the script", () => {
    const spec = desktopCommand({ title: "a<b>'$(x)", message: "line1\nline2\u0007", urgency: "critical" }, "win32")!;
    assert.equal(spec.command, "powershell.exe");
    const script = Buffer.from(spec.args[spec.args.indexOf("-EncodedCommand") + 1]!, "base64").toString("utf16le");
    assert.ok(script.includes("SecurityElement]::Escape($env:TYR_NOTIFY_TITLE)"));
    assert.ok(!script.includes("$(x)"), "the title is not in the script");
    assert.deepEqual(spec.env, {
        TYR_NOTIFY_TITLE: "a<b>'$(x)",
        TYR_NOTIFY_MESSAGE: "line1 line2",
        TYR_NOTIFY_URGENT: "1",
        TYR_NOTIFY_APP_ID: WINDOWS_TOAST_APP_ID,
    });
});

test("desktopCommand: macOS uses argv, Linux uses notify-send after --", () => {
    const mac = desktopCommand({ title: 'say "hi"', message: "m" }, "darwin")!;
    assert.equal(mac.command, "osascript");
    assert.deepEqual(mac.args.slice(-2), ['say "hi"', "m"]);
    assert.ok(mac.args.includes("display notification (item 2 of argv) with title (item 1 of argv)"));
    const linux = desktopCommand({ title: "-t", message: "--help" }, "linux")!;
    assert.deepEqual(linux, { command: "notify-send", args: ["--app-name=Tyr", "--urgency=normal", "--", "-t", "--help"] });
    assert.equal(desktopCommand({ title: "t", message: "m" }, "cygwin"), null);
});

test("desktopCommand: long text is clipped", () => {
    const spec = desktopCommand({ title: "t".repeat(500), message: "m".repeat(2000) }, "linux")!;
    assert.equal(Array.from(spec.args[3]!).length, 120);
    assert.equal(Array.from(spec.args[4]!).length, 400);
});

test("showDesktopNotification maps spawn outcomes to results", async () => {
    const run = (outcome: Awaited<ReturnType<NonNullable<Parameters<typeof showDesktopNotification>[1]>["spawner"] & {}>>) =>
        showDesktopNotification({ title: "t", message: "m" }, { platform: "linux", spawner: async () => outcome });
    assert.deepEqual(await run({ code: 0, stderr: "" }), { ok: true });
    assert.deepEqual(await run({ code: null, stderr: "", error: "notify-send not found" }), {
        ok: false,
        reason: "notify-send not found (install libnotify / notify-send)",
    });
    assert.deepEqual(await run({ code: null, stderr: "", timedOut: true }), { ok: false, reason: "notify-send timed out" });
    assert.deepEqual(await run({ code: 1, stderr: "  no\n bus " }), { ok: false, reason: "notify-send exited with 1: no bus" });
    const seen: SpawnSpec[] = [];
    await showDesktopNotification({ title: "t", message: "m" }, { platform: "darwin", spawner: async (spec) => (seen.push(spec), { code: 0, stderr: "" }) });
    assert.equal(seen[0]!.command, "osascript");
    assert.deepEqual(await showDesktopNotification({ title: "t", message: "m" }, { platform: "cygwin" }), {
        ok: false,
        reason: "desktop notifications are not supported on cygwin",
    });
});

/* passNotification */

function problem(kind: Problem["kind"], regression: boolean, runId = "r1"): Problem {
    return {
        key: `check:${kind}`,
        kind,
        title: `${kind} failed`,
        detail: "",
        firstSeenRunId: runId,
        lastSeenRunId: runId,
        firstSeenAt: "t",
        lastSeenAt: "t",
        regression,
    };
}

function state(problems: Problem[]): EngineState {
    return { ...emptyEngineState(), problems };
}

function review(added: Partial<EngineFinding>[]): ReviewPassResult {
    const findings = added.map((f, i) => ({ source: "diff", severity: "error", title: `f${i}`, fingerprint: `fp${i}`, ...f }) as EngineFinding);
    return { findings, all: findings, added: findings, resolved: [], regressions: [], report: null, notes: [] };
}

test("alerts: nothing changed, nothing to say", () => {
    assert.equal(passNotification({ before: state([problem("test", true)]), after: state([problem("test", true)]), review: review([]) }), null);
});

test("alerts: a regression is an error naming the check", () => {
    const note = passNotification({ before: state([]), after: state([problem("test", true)]), review: null })!;
    assert.equal(note.severity, "error");
    assert.equal(note.title, "Tyr: test regressed");
    assert.equal(note.message, "test regressed: test failed");
    assert.equal(note.key, "open:check:test:r1");
});

test("alerts: a pre-existing failure is a warning; recovery alone is info", () => {
    assert.equal(passNotification({ before: state([]), after: state([problem("lint", false)]), review: null })!.severity, "warning");
    const fixed = passNotification({ before: state([problem("build", true), problem("test", false)]), after: state([]), review: null })!;
    assert.equal(fixed.severity, "info");
    assert.equal(fixed.title, "Tyr: build and test passing again");
});

test("alerts: a re-opened problem (new first run) counts as new", () => {
    const note = passNotification({ before: state([problem("test", true, "r1")]), after: state([problem("test", true, "r9")]), review: null })!;
    assert.equal(note.key, "open:check:test:r9");
});

test("alerts: serious new diff findings alert; check findings and warnings do not", () => {
    assert.equal(passNotification({ before: state([]), after: state([]), review: review([{ source: "check" }, { severity: "warning" }]) }), null);
    const note = passNotification({ before: state([]), after: state([]), review: review([{ severity: "critical", title: "secret", file: "a.ts", line: 3 }]) })!;
    assert.equal(note.severity, "error");
    assert.equal(note.title, "Tyr: 1 new problem in your changes");
    assert.equal(note.message, "critical: secret (a.ts:3)");
});

test("alerts: long news is cut to three lines plus a count", () => {
    const note = passNotification({
        before: state([]),
        after: state([problem("build", true), problem("test", true), problem("lint", false), problem("typecheck", false)]),
        review: null,
    })!;
    const lines = note.message.split("\n");
    assert.equal(lines.length, 4);
    assert.equal(lines[3], "+1 more (tyr status)");
});

test("runNotification: severity follows the run's status and the prompt is clipped", () => {
    const run = { id: "x1", prompt: `fix\n${"y".repeat(200)}`, summary: "2/3 checks passed", intent: { mode: "agent" as const, role: "fixer", task: "t" } };
    const failed = runNotification({ ...run, status: "failed" });
    assert.equal(failed.severity, "error");
    assert.equal(failed.title, "Tyr: run found problems");
    assert.ok(failed.message.startsWith('2/3 checks passed\n"fix yyy'));
    assert.ok(failed.message.length < 120);
    assert.equal(failed.key, "run:x1");
    assert.equal(runNotification({ ...run, status: "succeeded" }).severity, "info");
});

/* tyr watch rendering */

test("event-view renders a notification by severity and bells only for the terminal target", () => {
    const event: TyrEvent = {
        v: 1,
        id: "n1",
        ts: new Date().toISOString(),
        source: "tyr",
        kind: "notification",
        message: "Tyr: test regressed: test regressed: x",
        data: {
            title: "Tyr: test regressed",
            body: "test regressed: x",
            severity: "error",
            targets: ["terminal"],
            delivered: ["terminal"],
            failed: [{ target: "desktop", reason: "no display" }],
        },
    };
    const line = formatEvent(event, { color: false, unicode: true, verbose: true });
    assert.match(line, /Tyr: test regressed - test regressed: x/);
    assert.match(line, /sent to terminal/);
    assert.match(line, /not sent to desktop: no display/);
    assert.equal(wantsBell(event), true);
    assert.equal(wantsBell({ ...event, data: { ...event.data, targets: ["desktop"] } }), false);
    assert.equal(wantsBell({ ...event, kind: "check.failed" }), false);
});
