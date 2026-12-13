// cli/integrations/github.ts — publish a Tyr report to GitHub (PLANNING.md
// 2.15): a pull request comment, a check run (or commit status), an issue.
//
// Everything goes through the `gh` CLI, so Tyr never sees or stores a GitHub
// token and works wherever `gh` is logged in, GitHub Actions included.
// Arguments are an argv array and bodies travel as JSON on stdin: no shell.
//
// Publishing is always an explicit command (cli/commands/github.ts); the
// background process and agents never call this module.
//
// What leaves the machine is the report's checks and findings. The prompt, a
// model's answer and notes stay local. Finding text comes from tools and code
// Tyr does not control, so it is neutralized before it is posted: likely
// secrets masked, the project's path removed, Markdown escaped, @mentions and
// #references broken so a compiler message cannot ping anyone.
//
// Re-running is safe: the comment and the issue carry a hidden marker, so the
// next run updates the comment Tyr wrote before and does not open the same
// issue twice. Only things the logged-in account wrote itself are matched.
//
// The gh runner is injectable. Functions throw TyrError for anything the user
// can act on (gh missing, not logged in, no pull request, a refused request).

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { redactSecrets } from "../core/claude-hooks.js";
import { TyrError, UsageError } from "../core/errors.js";
import { FINDING_SEVERITIES, listReports, readReport, type Finding, type FindingSeverity, type TyrReport } from "../core/reports.js";

/* -------------------------------------------------------------------------
 * Running gh
 * ---------------------------------------------------------------------- */

export interface GhResult {
    /** Exit code; null when gh did not run or was killed. */
    code: number | null;
    stdout: string;
    stderr: string;
    /** gh is not installed. */
    missing?: boolean;
    timedOut?: boolean;
}

export type GhRunner = (args: readonly string[], options: { cwd: string; input?: string }) => Promise<GhResult>;

export const GH_TIMEOUT_MS = 30_000;

export const defaultGhRunner: GhRunner = (args, { cwd, input }) =>
    new Promise((resolve) => {
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        const child = spawn("gh", [...args], {
            cwd,
            windowsHide: true,
            stdio: ["pipe", "pipe", "pipe"],
            // Never wait for an answer nobody can give, and keep output parseable.
            env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1", CLICOLOR_FORCE: "0" },
        });
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill();
        }, GH_TIMEOUT_MS);
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
        child.on("error", (error: NodeJS.ErrnoException) => {
            clearTimeout(timer);
            resolve({ code: null, stdout, stderr: error.message, missing: error.code === "ENOENT" });
        });
        child.on("close", (code) => {
            clearTimeout(timer);
            resolve({ code, stdout, stderr, timedOut });
        });
        // gh may exit before reading its input; the exit code tells the story.
        child.stdin.on("error", () => undefined);
        child.stdin.end(input ?? "");
    });

/** gh's exit code for "authentication required". */
const GH_EXIT_AUTH = 4;

function ghError(doing: string, result: GhResult): TyrError {
    if (result.missing) {
        return new TyrError("The GitHub CLI (gh) is not installed.", { hint: 'Install it from https://cli.github.com, then run "gh auth login".' });
    }
    if (result.timedOut) return new TyrError(`Could not ${doing}: gh did not answer within ${GH_TIMEOUT_MS / 1000}s.`);
    const detail = redactSecrets(result.stderr.trim().split(/\r?\n/).slice(0, 3).join(" ")) || `gh exited with ${result.code ?? "a signal"}`;
    if (result.code === GH_EXIT_AUTH || /gh auth login|HTTP 401/.test(result.stderr)) {
        return new TyrError(`Could not ${doing}: gh is not logged in.`, { hint: 'Run "gh auth login", or set GH_TOKEN.' });
    }
    return new TyrError(`Could not ${doing}: ${detail}`);
}

/* -------------------------------------------------------------------------
 * Client
 * ---------------------------------------------------------------------- */

export interface GitHubRepo {
    owner: string;
    name: string;
    /** "github.com", or a GitHub Enterprise host. */
    host: string;
}

export interface PullRequest {
    number: number;
    url: string;
    /** Head commit on GitHub. */
    head: string;
    state: string;
}

export interface GitHubOptions {
    root: string;
    /** "owner/name" or "host/owner/name"; default: the repository gh picks for this directory. */
    repo?: string;
    gh?: GhRunner;
}

export interface Published {
    url: string;
    action: "created" | "updated" | "exists";
}

type Json = Record<string, unknown>;

/** A report's own comment and issue are found again by these. */
export const COMMENT_MARKER = "<!-- tyr:report -->";
const issueMarker = (key: string): string => `<!-- tyr:issue:${key} -->`;

/** Pages of 100 searched for an earlier comment or issue. */
const MAX_PAGES = 10;

export class GitHub {
    private readonly gh: GhRunner;
    private resolved: GitHubRepo | null = null;

    constructor(private readonly options: GitHubOptions) {
        this.gh = options.gh ?? defaultGhRunner;
    }

    private run(args: readonly string[], input?: string): Promise<GhResult> {
        return this.gh(args, { cwd: this.options.root, ...(input !== undefined ? { input } : {}) });
    }

    private async json(doing: string, args: readonly string[], input?: string): Promise<Json> {
        const result = await this.run(args, input);
        if (result.code !== 0) throw ghError(doing, result);
        try {
            return JSON.parse(result.stdout) as Json;
        } catch {
            throw new TyrError(`Could not ${doing}: gh returned something that is not JSON.`);
        }
    }

    async repo(): Promise<GitHubRepo> {
        if (this.resolved === null) {
            const view = await this.json("find the GitHub repository", ["repo", "view", ...(this.options.repo ? [this.options.repo] : []), "--json", "url"]);
            const url = new URL(String(view.url));
            const [owner = "", name = ""] = url.pathname.split("/").filter((part) => part !== "");
            this.resolved = { owner, name, host: url.host };
        }
        return this.resolved;
    }

    private async api(method: string, endpoint: string, body: Json): Promise<GhResult> {
        const { owner, name, host } = await this.repo();
        const args = ["api", "--hostname", host, "--method", method, `repos/${owner}/${name}/${endpoint}`, "--input", "-"];
        return this.run(args, JSON.stringify(body));
    }

    private async send(doing: string, method: string, endpoint: string, body: Json): Promise<Json> {
        const result = await this.api(method, endpoint, body);
        if (result.code !== 0) throw ghError(doing, result);
        try {
            return JSON.parse(result.stdout) as Json;
        } catch {
            return {};
        }
    }

    /** The given pull request, or the one for the current branch. */
    async pullRequest(number?: number): Promise<PullRequest> {
        const { owner, name, host } = await this.repo();
        if (number === undefined && this.options.repo) throw new UsageError("--repo needs a pull request number.");
        const args = [
            "pr",
            "view",
            ...(number === undefined ? [] : [String(number), "--repo", `${host}/${owner}/${name}`]),
            "--json",
            "number,url,headRefOid,state",
        ];
        const view = await this.json(number === undefined ? "find a pull request for this branch" : `find pull request #${number}`, args);
        return { number: Number(view.number), url: String(view.url), head: String(view.headRefOid), state: String(view.state) };
    }

    /**
     * Newest first, the nodes of a connection this account wrote. Asking for
     * `viewerDidAuthor` works with every token; reading the user's login does
     * not (GitHub Actions' token may not).
     */
    private async findOwn(
        doing: string,
        query: string,
        pick: (repository: Json) => Json | undefined,
        number: number | null,
        marker: string,
    ): Promise<Json | null> {
        const { owner, name, host } = await this.repo();
        let before: string | null = null;
        for (let page = 0; page < MAX_PAGES; page++) {
            const variables = { owner, name, before, ...(number === null ? {} : { number }) };
            const answer = await this.json(doing, ["api", "--hostname", host, "graphql", "--input", "-"], JSON.stringify({ query, variables }));
            const repository = (answer.data as Json | undefined)?.repository as Json | undefined;
            const connection = repository ? pick(repository) : undefined;
            if (!connection) return null;
            const nodes = (connection.nodes as Json[]).slice().reverse();
            const found = nodes.find((node) => node.viewerDidAuthor === true && String(node.body).includes(marker));
            if (found) return found;
            const info = connection.pageInfo as { hasPreviousPage: boolean; startCursor: string | null };
            if (!info.hasPreviousPage) return null;
            before = info.startCursor;
        }
        return null;
    }

    /** Comment on a pull request, updating Tyr's earlier comment unless `fresh`. */
    async comment(pr: number, body: string, options: { fresh?: boolean } = {}): Promise<Published> {
        const earlier = options.fresh
            ? null
            : await this.findOwn("read the pull request's comments", COMMENTS_QUERY, (r) => (r.pullRequest as Json)?.comments as Json, pr, COMMENT_MARKER);
        if (earlier !== null) {
            const updated = await this.send("update the comment", "PATCH", `issues/comments/${Number(earlier.databaseId)}`, { body });
            return { url: String(updated.html_url ?? earlier.url), action: "updated" };
        }
        const created = await this.send("comment on the pull request", "POST", `issues/${pr}/comments`, { body });
        return { url: String(created.html_url), action: "created" };
    }

    /** Open an issue unless an open one for the same findings exists. */
    async issue(input: { key: string; title: string; body: string; labels: readonly string[] }, options: { fresh?: boolean } = {}): Promise<Published> {
        const marker = issueMarker(input.key);
        const earlier = options.fresh ? null : await this.findOwn("read the open issues", ISSUES_QUERY, (r) => r.issues as Json, null, marker);
        if (earlier !== null) return { url: String(earlier.url), action: "exists" };
        const created = await this.send("open the issue", "POST", "issues", {
            title: input.title,
            body: `${marker}\n${input.body}`,
            ...(input.labels.length > 0 ? { labels: [...input.labels] } : {}),
        });
        return { url: String(created.html_url), action: "created" };
    }

    /**
     * Put the result on a commit. Only GitHub Apps may create check runs
     * (GitHub Actions' token is one; a personal login is not), so "auto"
     * falls back to a commit status, which any account with push access may set.
     */
    async check(sha: string, check: CheckPayload, as: CheckStyle): Promise<{ url: string | null; kind: "check-run" | "status" }> {
        if (as !== "status") {
            const result = await this.api("POST", "check-runs", {
                name: CHECK_NAME,
                head_sha: sha,
                status: "completed",
                conclusion: check.conclusion,
                output: check.output,
            });
            if (result.code === 0) return { url: htmlUrl(result.stdout), kind: "check-run" };
            const notAnApp = /HTTP 403/.test(result.stderr);
            if (as === "check-run" && notAnApp) {
                throw new TyrError("GitHub only lets GitHub Apps create check runs, and this login is not one.", {
                    hint: "Run it in GitHub Actions with permission checks: write, or use --as status.",
                });
            }
            if (!notAnApp) throw commitError("create the check run", sha, result);
        }
        const state = check.conclusion === "success" ? "success" : "failure";
        const result = await this.api("POST", `statuses/${sha}`, { state, context: STATUS_CONTEXT, description: clip(check.output.title, MAX_STATUS_CHARS) });
        if (result.code !== 0) throw commitError("set the commit status", sha, result);
        const { owner, name, host } = await this.repo();
        return { url: `https://${host}/${owner}/${name}/commit/${sha}`, kind: "status" };
    }
}

function htmlUrl(stdout: string): string | null {
    try {
        const url = (JSON.parse(stdout) as Json).html_url;
        return typeof url === "string" ? url : null;
    } catch {
        return null;
    }
}

/** An unknown commit is nearly always one that was not pushed. */
function commitError(doing: string, sha: string, result: GhResult): TyrError {
    if (/No commit found/i.test(result.stderr)) {
        return new TyrError(`GitHub does not know commit ${sha.slice(0, 12)}.`, { hint: "Push it first." });
    }
    return ghError(doing, result);
}

const COMMENTS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $before: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    comments(last: 100, before: $before) { nodes { databaseId url body viewerDidAuthor } pageInfo { hasPreviousPage startCursor } }
  } }
}`;

const ISSUES_QUERY = `query($owner: String!, $name: String!, $before: String) {
  repository(owner: $owner, name: $name) {
    issues(last: 100, before: $before, states: OPEN) { nodes { url body viewerDidAuthor } pageInfo { hasPreviousPage startCursor } }
  }
}`;

/* -------------------------------------------------------------------------
 * Picking a report
 * ---------------------------------------------------------------------- */

export interface CheckSummary {
    kind: string;
    outcome: string;
    durationMs: number | null;
}

/** The checks a report ran: `data.runs` for reviews, `data.checks` for `tyr run`. */
export function reportChecks(report: TyrReport): CheckSummary[] {
    const raw = report.data?.runs ?? report.data?.checks;
    if (!Array.isArray(raw)) return [];
    return raw
        .filter((run): run is Json => run !== null && typeof run === "object")
        .map((run) => ({ kind: String(run.kind), outcome: String(run.outcome), durationMs: typeof run.durationMs === "number" ? run.durationMs : null }));
}

/** Why a report is not a verdict on code, or null when it is. */
function unpublishable(report: TyrReport): string | null {
    if (report.kind !== "review" && report.kind !== "run") return `it is a ${report.kind} report`;
    if (report.kind === "review") return null;
    const mode = (report.data?.intent as Json | undefined)?.mode;
    if (mode === "ask") return "it answers a question instead of checking code";
    const status = report.data?.status;
    // "error" and "cancelled" runs did not finish: they say nothing about the code.
    if (status !== "succeeded" && status !== "failed") return "that run did not finish";
    return null;
}

/** The report named by `id`, or the newest one that says something about the code. */
export async function pickReport(root: string, id?: string): Promise<TyrReport> {
    if (id !== undefined) {
        const report = await readReport(root, id);
        if (report === null) throw new UsageError(`No report "${id}" in .tyr/reports/.`, { hint: "Use a file name from there without its extension." });
        const why = unpublishable(report);
        if (why !== null) throw new UsageError(`Report "${id}" cannot be published: ${why}.`);
        return report;
    }
    for (const summary of await listReports(root)) {
        const report = await readReport(root, summary.id);
        if (report !== null && unpublishable(report) === null) return report;
    }
    throw new TyrError("There is no report to publish yet.", { hint: 'Run: tyr run "check everything"' });
}

/* -------------------------------------------------------------------------
 * Rendering
 * ---------------------------------------------------------------------- */

export const CHECK_NAME = "Tyr";
export const STATUS_CONTEXT = "tyr";
export type CheckStyle = "auto" | "check-run" | "status";
export const CHECK_STYLES: readonly CheckStyle[] = ["auto", "check-run", "status"];

/** GitHub's limits: 65,536 characters per body, 50 annotations per request, 140 per status. */
const MAX_LISTED_FINDINGS = 50;
/** Stop listing findings here, well inside the body limit. */
const MAX_FINDINGS_CHARS = 50_000;
const MAX_STATUS_CHARS = 140;
const MAX_TITLE_CHARS = 200;
const MAX_DETAIL_CHARS = 600;

export interface CheckPayload {
    conclusion: "success" | "failure";
    output: { title: string; summary: string; annotations: Json[] };
}

function clip(text: string, max: number): string {
    const chars = Array.from(text);
    return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

/** Text that may leave the machine: no likely secrets, no local path, no control characters. */
function publishable(text: string, root: string): string {
    const local = [root, root.replace(/\\/g, "/")].reduce((out, dir) => out.split(`${dir}/`).join("").split(`${dir}\\`).join("").split(dir).join("."), text);
    return redactSecrets(local.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " "));
}

/** One line of untrusted text as inert Markdown. */
function inline(text: string, root: string): string {
    return (
        clip(publishable(text, root).replace(/\s+/g, " ").trim(), MAX_TITLE_CHARS)
            .replace(/[\\`*_[\]<>|~&]/g, (c) => (c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === "&" ? "&amp;" : `\\${c}`))
            .replace(/@/g, "@​")
            .replace(/#(?=\d)/g, "#​")
            // owner/repo#1 and bare links are autolinked too.
            .replace(/:\/\//g, ":​//")
    );
}

/** A code span that its content cannot close. */
function code(text: string, root: string): string {
    return `\`${clip(publishable(text, root).replace(/\s+/g, " "), MAX_TITLE_CHARS).replace(/`/g, "'")}\``;
}

/** A fenced block that its content cannot close; nothing in it is a mention. */
function fenced(text: string, root: string): string[] {
    const body = clip(publishable(text, root).trim(), MAX_DETAIL_CHARS);
    const longest = Math.max(0, ...Array.from(body.matchAll(/`+/g), (m) => m[0].length));
    const fence = "`".repeat(Math.max(3, longest + 1));
    return [`${fence}text`, ...body.split("\n"), fence];
}

const ICONS: Record<FindingSeverity, string> = { critical: "🛑", error: "❌", warning: "⚠️", info: "ℹ️" };

function isSerious(finding: Finding): boolean {
    return finding.severity === "critical" || finding.severity === "error";
}

/** Failed when a check did not pass, or a finding is an error or worse. */
export function reportFailed(report: TyrReport): boolean {
    return report.data?.status === "failed" || reportChecks(report).some((c) => c.outcome !== "passed") || report.findings.some(isSerious);
}

/** "2/3 checks passed, 1 error, 2 warnings" */
export function reportHeadline(report: TyrReport): string {
    const checks = reportChecks(report);
    const parts: string[] = [];
    if (checks.length > 0) parts.push(`${checks.filter((c) => c.outcome === "passed").length}/${checks.length} checks passed`);
    for (const severity of FINDING_SEVERITIES) {
        const count = report.findings.filter((f) => f.severity === severity).length;
        if (count > 0) parts.push(`${count} ${severity}${count === 1 || severity === "info" || severity === "critical" ? "" : "s"}`);
    }
    if (report.findings.length === 0) parts.push("no findings");
    return parts.join(", ");
}

/** The shared body: what was checked, against which commit, and every finding. */
export function renderBody(report: TyrReport, root: string): string {
    const failed = reportFailed(report);
    const lines = [`### ${failed ? "❌" : "✅"} Tyr: ${reportHeadline(report)}`, ""];

    const checks = reportChecks(report);
    if (checks.length > 0) {
        lines.push("| Check | Result | Time |", "| --- | --- | --- |");
        for (const c of checks) {
            const time = c.durationMs === null ? "" : `${(c.durationMs / 1000).toFixed(1)}s`;
            lines.push(`| ${inline(c.kind, root)} | ${c.outcome === "passed" ? "✅" : "❌"} ${inline(c.outcome, root)} | ${time} |`);
        }
        lines.push("");
    }

    let listed = 0;
    let size = 0;
    for (const finding of report.findings.slice(0, MAX_LISTED_FINDINGS)) {
        const start = lines.length;
        const where = finding.file === undefined ? "" : ` ${code(`${finding.file}${finding.line === undefined ? "" : `:${finding.line}`}`, root)}`;
        lines.push(`- ${ICONS[finding.severity]} **${finding.severity}**${where} ${inline(finding.title, root)}`);
        if (finding.detail !== undefined && finding.detail.trim() !== "") {
            lines.push(
                "",
                ...["<details><summary>Details</summary>", "", ...fenced(finding.detail, root), "", "</details>", ""].map((line) =>
                    line === "" ? "" : `  ${line}`,
                ),
            );
        }
        listed += 1;
        size += lines.slice(start).join("\n").length;
        if (size > MAX_FINDINGS_CHARS) break;
    }
    const hidden = report.findings.length - listed;
    if (hidden > 0) lines.push(`- …and ${hidden} more`);
    if (report.findings.length > 0) lines.push("");

    const commit = report.git?.headCommit ? `commit ${report.git.headCommit.slice(0, 12)}` : "no commit";
    const changes = report.git?.dirty === true ? " plus uncommitted changes" : "";
    lines.push(`<sub>Checked ${commit}${changes} at ${report.createdAt}.</sub>`);
    return lines.join("\n");
}

export function renderComment(report: TyrReport, root: string): string {
    return `${COMMENT_MARKER}\n${renderBody(report, root)}`;
}

const ANNOTATION_LEVELS: Record<FindingSeverity, string> = { critical: "failure", error: "failure", warning: "warning", info: "notice" };

export function renderCheck(report: TyrReport, root: string): CheckPayload {
    const annotations = report.findings
        .filter((f) => f.file !== undefined && f.line !== undefined && f.line > 0 && !/^([/\\]|[A-Za-z]:|\.\.)/.test(f.file))
        .slice(0, 50)
        .map((f) => ({
            path: f.file,
            start_line: f.line,
            end_line: f.line,
            annotation_level: ANNOTATION_LEVELS[f.severity],
            title: clip(publishable(f.title, root), MAX_TITLE_CHARS),
            message: clip(publishable(f.detail?.trim() || f.title, root), MAX_DETAIL_CHARS),
        }));
    return {
        conclusion: reportFailed(report) ? "failure" : "success",
        output: { title: reportHeadline(report), summary: renderBody(report, root), annotations },
    };
}

/**
 * The same problems give the same key, so they are not filed twice: line
 * numbers and other digits are left out because they drift as code moves.
 */
export function issueKey(report: TyrReport): string {
    const parts = report.findings.map((f) => [f.rule ?? "", f.file ?? "", f.title.replace(/\d+/g, "#")].join("\u0000"));
    const failing = reportChecks(report)
        .filter((c) => c.outcome !== "passed")
        .map((c) => `check:${c.kind}`);
    return createHash("sha1")
        .update([...new Set([...parts, ...failing])].sort().join("\u0001"))
        .digest("hex")
        .slice(0, 16);
}

/** Null when the report has nothing to file. */
export function renderIssue(report: TyrReport, root: string): { key: string; title: string; body: string } | null {
    if (report.findings.length === 0 && !reportFailed(report)) return null;
    const failing = reportChecks(report).filter((c) => c.outcome !== "passed");
    const subject =
        report.findings.length === 1
            ? clip(publishable(report.findings[0].title, root).replace(/\s+/g, " "), 100)
            : failing.length > 0
              ? `${failing.map((c) => c.kind).join(", ")} failing`
              : reportHeadline(report);
    return { key: issueKey(report), title: `Tyr: ${subject}`, body: renderBody(report, root) };
}
