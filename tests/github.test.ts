// GitHub publishing (PLANNING.md 2.15): report selection, rendering, and the
// gh calls behind `tyr github`. No test talks to GitHub: gh is a fake runner
// that records its arguments, and the CLI tests only use --dry-run.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { reportGitContext, writeReport, type Finding, type ReportInput, type TyrReport } from "../cli/core/reports.js";
import { runGit } from "../cli/core/git-exec.js";
import {
    COMMENT_MARKER,
    GitHub,
    issueKey,
    pickReport,
    renderBody,
    renderCheck,
    renderComment,
    renderIssue,
    reportFailed,
    reportHeadline,
    type GhResult,
} from "../cli/integrations/github.js";
import { makeProject, removeProject } from "./helpers.js";

const ROOT = "/home/me/app";
const SHA = "a".repeat(40);

function report(findings: Finding[] = [], data: Record<string, unknown> = {}): TyrReport {
    return {
        version: 1,
        id: "20261213-000000-run-x",
        kind: "run",
        title: "x",
        createdAt: "2026-12-13T00:00:00.000Z",
        summary: "Prompt: my private prompt",
        git: { branch: "main", headCommit: SHA, dirty: false },
        findings,
        data: { status: "succeeded", intent: { mode: "checks" }, checks: [], prompt: "my private prompt", notes: ["private note"], ...data },
    };
}

const check = (kind: string, outcome: string) => ({ kind, outcome, durationMs: 1234 });

interface Call {
    args: readonly string[];
    body: Record<string, unknown>;
}

/** A gh that knows one repository and answers each `api` call with `answer`. */
function fakeGh(answer: (call: Call) => Partial<GhResult> | Record<string, unknown>) {
    const calls: Call[] = [];
    const github = new GitHub({
        root: ROOT,
        gh: async (args, { input }) => {
            if (args[0] === "repo") return { code: 0, stdout: '{"url":"https://github.com/o/r"}', stderr: "" };
            const call = { args, body: input === undefined ? {} : (JSON.parse(input) as Record<string, unknown>) };
            calls.push(call);
            const result = answer(call);
            return "code" in result ? { stdout: "", stderr: "", code: 0, ...result } : { code: 0, stdout: JSON.stringify(result), stderr: "" };
        },
    });
    return { github, calls };
}

const isGraphql = (call: Call): boolean => call.args.includes("graphql");
const comments = (nodes: object[], pageInfo: object = { hasPreviousPage: false, startCursor: null }) => ({
    data: { repository: { pullRequest: { comments: { nodes, pageInfo } } } },
});

/* Rendering */

test("body: checks, findings and the commit; never the prompt, notes or the local path", () => {
    const r = report([{ severity: "error", title: `TS2322 in ${ROOT}/src/a.ts`, detail: `at ${ROOT}/src/a.ts:3`, file: "src/a.ts", line: 3 }], {
        status: "failed",
        checks: [check("build", "passed"), check("test", "failed")],
    });
    const body = renderBody(r, ROOT);
    assert.match(body, /❌ Tyr: 1\/2 checks passed, 1 error/);
    assert.match(body, /\| test \| ❌ failed \| 1\.2s \|/);
    assert.match(body, /`src\/a\.ts:3`/);
    assert.match(body, /commit aaaaaaaaaaaa at/);
    assert.doesNotMatch(body, /private|home\/me/);
    assert.match(renderBody({ ...r, git: { ...r.git!, dirty: true } }, ROOT), /plus uncommitted changes/);
});

test("body: text from tools cannot ping, link, format or break out of its block", () => {
    const body = renderBody(
        report([{ severity: "warning", title: "@octocat fixes #12 <img src=x> **b** token=hunter2hunter2", detail: "```\n@everyone\n````", file: "a`b.ts" }]),
        ROOT,
    );
    const title = body.split("\n").find((line) => line.startsWith("- "))!;
    assert.doesNotMatch(title, /@octocat|#12|<img|\*\*b\*\*|hunter2/);
    assert.match(title, /`a'b\.ts`/);
    assert.match(body, /`````text\n {2}```\n {2}@everyone\n {2}````\n {2}`````/, "the fence is longer than any inside");
});

test("body: many long findings stay under GitHub's limit and say how many are missing", () => {
    const many = Array.from({ length: 300 }, (_, i): Finding => ({ severity: "error", title: `<${"&".repeat(400)}${i}`, detail: "d".repeat(5000) }));
    const body = renderComment(report(many), ROOT);
    assert.ok(body.length < 65_000, String(body.length));
    assert.match(body, /…and \d+ more/);
});

test("headline and verdict", () => {
    assert.equal(reportHeadline(report([], { checks: [check("test", "passed")] })), "1/1 checks passed, no findings");
    assert.equal(reportFailed(report([{ severity: "warning", title: "w" }])), false);
    assert.equal(reportFailed(report([{ severity: "critical", title: "c" }])), true);
    assert.equal(reportFailed(report([], { checks: [check("test", "timeout")] })), true);
    const review = { ...report(), kind: "review", data: { runs: [check("lint", "failed")] } };
    assert.equal(reportFailed(review), true, "a review keeps its checks under runs");
});

test("check: annotations only for findings on a line of a file in the repository", () => {
    const { conclusion, output } = renderCheck(
        report([
            { severity: "error", title: "e", file: "a.ts", line: 2 },
            { severity: "warning", title: "no line", file: "a.ts" },
            { severity: "warning", title: "outside", file: "/etc/x", line: 1 },
        ]),
        ROOT,
    );
    assert.equal(conclusion, "failure");
    assert.deepEqual(output.annotations, [{ path: "a.ts", start_line: 2, end_line: 2, annotation_level: "failure", title: "e", message: "e" }]);
});

test("issue: the key ignores shifted lines and numbers; nothing wrong means no issue", () => {
    const a = report([{ severity: "error", title: "3 tests failed", file: "a.ts", line: 1, rule: "test" }]);
    const b = report([{ severity: "error", title: "4 tests failed", file: "a.ts", line: 9, rule: "test" }]);
    assert.equal(issueKey(a), issueKey(b));
    assert.notEqual(issueKey(a), issueKey(report([{ severity: "error", title: "3 tests failed", file: "b.ts" }])));
    assert.equal(renderIssue(a, ROOT)!.title, "Tyr: 3 tests failed");
    assert.equal(renderIssue(report(), ROOT), null);
});

/* gh calls */

test("comment: creates the first one, with the body on stdin and not in the arguments", async () => {
    const { github, calls } = fakeGh((call) => (isGraphql(call) ? comments([]) : { html_url: "https://github.com/o/r/pull/7#c1" }));
    const result = await github.comment(7, "BODY");
    assert.deepEqual(result, { url: "https://github.com/o/r/pull/7#c1", action: "created" });
    assert.deepEqual(calls[1].args, ["api", "--hostname", "github.com", "--method", "POST", "repos/o/r/issues/7/comments", "--input", "-"]);
    assert.deepEqual(calls[1].body, { body: "BODY" });
});

test("comment: updates its own marked comment, found on an older page, and nobody else's", async () => {
    const mine = { databaseId: 42, url: "u", body: `${COMMENT_MARKER}\nold`, viewerDidAuthor: true };
    const { github, calls } = fakeGh((call) => {
        if (!isGraphql(call)) return { html_url: "new" };
        const { before } = call.body.variables as { before: string | null };
        return before === null
            ? comments(
                  [
                      { ...mine, databaseId: 1, viewerDidAuthor: false },
                      { ...mine, databaseId: 2, body: "mine, but not Tyr's" },
                  ],
                  { hasPreviousPage: true, startCursor: "c" },
              )
            : comments([mine]);
    });
    assert.deepEqual(await github.comment(7, "BODY"), { url: "new", action: "updated" });
    const last = calls.at(-1)!;
    assert.ok(last.args.includes("PATCH") && last.args.includes("repos/o/r/issues/comments/42"));
});

test("comment --new skips the search", async () => {
    const { github, calls } = fakeGh(() => ({ html_url: "u" }));
    assert.equal((await github.comment(7, "B", { fresh: true })).action, "created");
    assert.equal(calls.length, 1);
});

test("issue: an open one for the same findings is returned, not duplicated", async () => {
    const issues = (nodes: object[]) => ({ data: { repository: { issues: { nodes, pageInfo: { hasPreviousPage: false, startCursor: null } } } } });
    const input = { key: "k1", title: "T", body: "B", labels: ["bug"] };
    const open = fakeGh(() => issues([{ url: "old", body: "<!-- tyr:issue:k1 -->\nB", viewerDidAuthor: true }]));
    assert.deepEqual(await open.github.issue(input), { url: "old", action: "exists" });
    assert.equal(open.calls.length, 1);
    const none = fakeGh((call) => (isGraphql(call) ? issues([]) : { html_url: "new" }));
    assert.deepEqual(await none.github.issue(input), { url: "new", action: "created" });
    assert.deepEqual(none.calls[1].body, { title: "T", body: "<!-- tyr:issue:k1 -->\nB", labels: ["bug"] });
});

test("check: a check run where allowed, a commit status where only Apps may create one", async () => {
    const payload = renderCheck(report([], { checks: [check("test", "passed")] }), ROOT);
    const app = fakeGh(() => ({ html_url: "run" }));
    assert.deepEqual(await app.github.check(SHA, payload, "auto"), { url: "run", kind: "check-run" });
    assert.equal(app.calls[0].body.head_sha, SHA);

    const forbidden = { code: 1, stderr: "gh: You must authenticate via a GitHub App. (HTTP 403)" };
    const user = fakeGh((call) => (call.args.includes("repos/o/r/check-runs") ? forbidden : {}));
    assert.deepEqual(await user.github.check(SHA, payload, "auto"), { url: `https://github.com/o/r/commit/${SHA}`, kind: "status" });
    assert.deepEqual(user.calls[1].body, { state: "success", context: "tyr", description: "1/1 checks passed, no findings" });

    await assert.rejects(fakeGh(() => forbidden).github.check(SHA, payload, "check-run"), /only lets GitHub Apps/);
});

test("gh failures are explained", async () => {
    const payload = renderCheck(report(), ROOT);
    const fail = (result: Partial<GhResult>) => fakeGh(() => ({ code: 1, ...result })).github;
    await assert.rejects(fail({ stderr: "gh: No commit found for SHA: x (HTTP 422)" }).check(SHA, payload, "auto"), /does not know commit aaaaaaaaaaaa/);
    await assert.rejects(fail({ code: 4, stderr: "To get started with GitHub CLI, please run: gh auth login" }).pullRequest(), /not logged in/);
    await assert.rejects(fail({ stderr: 'no pull requests found for branch "x"' }).pullRequest(), /find a pull request for this branch: no pull requests/);
    const missing = new GitHub({ root: ROOT, gh: async () => ({ code: null, stdout: "", stderr: "", missing: true }) });
    await assert.rejects(missing.repo(), /gh\) is not installed/);
});

/* Reports on disk and the CLI */

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "cli", "index.js");
const tyr = (root: string, ...args: string[]) => spawnSync(process.execPath, [CLI, "--cwd", root, "github", ...args], { encoding: "utf8" });

async function withProject(fn: (root: string) => Promise<void>): Promise<void> {
    const root = await makeProject({ ".tyr/tyr.json": "{}", ".tyr/.gitignore": "reports/\nstate/\nlogs/\n", "a.txt": "a\n" });
    try {
        await runGit(root, ["init", "-q"]);
        await runGit(root, ["add", "."]);
        await runGit(root, ["commit", "-qm", "init"]);
        await fn(root);
    } finally {
        await removeProject(root);
    }
}

test("reportGitContext: dirty means changes outside .tyr/", async () => {
    await withProject(async (root) => {
        const { writeFile } = await import("node:fs/promises");
        await writeFile(path.join(root, ".tyr", "settings.json"), "{}");
        const clean = await reportGitContext(root);
        assert.equal(clean.dirty, false);
        assert.match(clean.headCommit!, /^[0-9a-f]{40}$/);
        await writeFile(path.join(root, "new.txt"), "x");
        assert.equal((await reportGitContext(root)).dirty, true);
    });
});

test("pickReport: the newest report that is a verdict on code", async () => {
    await withProject(async (root) => {
        const write = (minute: number, title: string, data: ReportInput["data"]) =>
            writeReport(root, { kind: "run", title, data }, { now: new Date(Date.UTC(2026, 11, 13, 0, minute)), retention: false });
        await assert.rejects(pickReport(root), /no report to publish/);
        const good = await write(1, "checks", { status: "failed", intent: { mode: "checks" } });
        const ask = await write(2, "question", { status: "succeeded", intent: { mode: "ask" } });
        await write(3, "crashed", { status: "error", intent: { mode: "checks" } });
        assert.equal((await pickReport(root)).id, good.id);
        await assert.rejects(pickReport(root, ask.id), /answers a question/);
        await assert.rejects(pickReport(root, "../../etc/passwd"), /No report/);
    });
});

test("the CLI: --dry-run prints the comment; a dirty report is refused for a check", async () => {
    await withProject(async (root) => {
        const git = await reportGitContext(root);
        await writeReport(root, {
            kind: "run",
            title: "t",
            git: { ...git, dirty: true },
            data: { status: "succeeded", intent: { mode: "checks" }, checks: [check("test", "passed")] },
        });
        const comment = tyr(root, "comment", "7", "--dry-run", "--json");
        assert.equal(comment.status, 0, comment.stderr);
        const json = JSON.parse(comment.stdout) as { dryRun: boolean; body: string };
        assert.equal(json.dryRun, true);
        assert.ok(json.body.startsWith(COMMENT_MARKER));
        const refused = tyr(root, "check", "--dry-run");
        assert.equal(refused.status, 1);
        assert.match(refused.stderr, /covers uncommitted changes/);
        assert.equal(tyr(root, "check", "--dry-run", "--allow-dirty").status, 0);
        assert.equal(tyr(root, "comment", "x", "--dry-run").status, 2);
        assert.equal(tyr(root, "issue", "--dry-run").status, 1, "nothing to file");
    });
});

test("tyr notify: the message after -t is the message, and targets may be comma-separated", async () => {
    await withProject(async (root) => {
        const run = spawnSync(process.execPath, [CLI, "--cwd", root, "notify", "-t", "terminal,pager", "hello", "--json"], { encoding: "utf8" });
        const json = JSON.parse(run.stdout) as { targets: string[] };
        assert.deepEqual(json.targets, ["terminal", "pager"]);
    });
});
