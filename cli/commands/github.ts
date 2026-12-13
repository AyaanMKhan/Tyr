// `tyr github` — publish a report to GitHub (PLANNING.md 2.15).
//
//   tyr github status              is gh ready, which repository, PR and report
//   tyr github comment [pr]        comment on a pull request (updated in place)
//   tyr github check               check run, or commit status, on the checked commit
//   tyr github issue               open an issue for the findings
//
// Wiring only: cli/integrations/github.ts picks the report, renders it and
// talks to `gh`. Nothing is published except by these commands; --dry-run
// prints what would be sent and sends nothing.
//
// Exit codes: OK when it was published (whatever the report says), FAILURE
// when GitHub or gh refused, USAGE for a bad report id or PR number.

import { Command, InvalidArgumentError, Option } from "commander";
import { findProjectRoot } from "../core/discovery.js";
import { NotInitializedError, TyrError } from "../core/errors.js";
import { appendEvent } from "../core/events.js";
import { printJson, readGlobals, verbosityOf } from "../core/globals.js";
import type { TyrReport } from "../core/reports.js";
import { loadConfig } from "../core/scaffold.js";
import {
    CHECK_STYLES,
    GitHub,
    pickReport,
    renderCheck,
    renderComment,
    renderIssue,
    reportFailed,
    reportHeadline,
    type CheckStyle,
    type PullRequest,
} from "../integrations/github.js";
import { createReporter } from "../ui/reporter.js";

interface PublishOptions {
    report?: string;
    repo?: string;
    dryRun?: boolean;
}

interface Context {
    root: string;
    json: boolean;
    reporter: ReturnType<typeof createReporter>;
    github: GitHub;
}

async function open(command: Command, repo: string | undefined): Promise<Context> {
    const globals = readGlobals(command);
    const json = globals.json === true;
    const reporter = createReporter({ verbosity: verbosityOf(globals), stream: json ? process.stderr : undefined });
    const root = await findProjectRoot();
    if ((await loadConfig(root)).missing) throw new NotInitializedError(root);
    return { root, json, reporter, github: new GitHub({ root, ...(repo !== undefined ? { repo } : {}) }) };
}

function parsePr(value: string): number {
    const match = /^#?(\d+)$/.exec(value);
    if (match === null || Number(match[1]) < 1) throw new InvalidArgumentError("Expected a pull request number.");
    return Number(match[1]);
}

/** The options every publishing subcommand shares. */
function publishing(command: Command): Command {
    return command
        .option("--report <id>", "Publish this report (a file name in .tyr/reports/ without its extension) instead of the newest")
        .option("-R, --repo <owner/name>", "Publish to this repository instead of the one gh picks")
        .option("--dry-run", "Print what would be sent and send nothing");
}

export function registerGitHubCommand(program: Command): void {
    const github = program
        .command("github")
        .description("Publish a report to GitHub: a pull request comment, a check on the commit, or an issue")
        .addHelpText(
            "after",
            `
Uses the GitHub CLI (gh) and its login; Tyr never sees your token. Nothing is
published unless you run one of these commands: the background process and
agents never do.

By default the newest review or "tyr run" report is published. It contains the
checks and findings, with likely secrets masked; your prompt and the model's
answers stay local. Remember that findings on a public repository are public.

Examples:
  $ tyr github status
  $ tyr run "check everything"; tyr github comment
  $ tyr github comment 42 --dry-run       Show the comment without posting it
  $ tyr github check                      Mark the checked commit
  $ tyr github issue --label bug`,
        );

    github
        .command("status", { isDefault: true })
        .description("Show whether gh is ready, and which repository, pull request and report would be used")
        .allowExcessArguments(false)
        .action(async (_options: unknown, command: Command) => {
            const { root, json, reporter, github: client } = await open(command, undefined);
            const { owner, name, host } = await client.repo();
            const pr = await optional(() => client.pullRequest());
            const report = await optional(() => pickReport(root));
            if (json) {
                printJson({
                    ok: true,
                    repo: `${host}/${owner}/${name}`,
                    pullRequest: pr,
                    report: report && { id: report.id, failed: reportFailed(report), headline: reportHeadline(report) },
                });
                return;
            }
            reporter.success(`Repository: ${owner}/${name}${host === "github.com" ? "" : ` on ${host}`}`);
            if (pr) reporter.success(`Pull request: #${pr.number} (${pr.state.toLowerCase()}) ${pr.url}`);
            else reporter.muted("No pull request for this branch");
            if (report) reporter.success(`Report: ${report.id} (${reportHeadline(report)})`);
            else reporter.muted('No report to publish; run: tyr run "check everything"');
            reporter.stop();
        });

    publishing(github.command("comment"))
        .description("Comment on a pull request, updating the comment Tyr left before")
        .argument("[pr]", "Pull request number (default: the one for the current branch)", parsePr)
        .option("--new", "Add another comment instead of updating the earlier one")
        .action(async (number: number | undefined, options: PublishOptions & { new?: boolean }, command: Command) => {
            const context = await open(command, options.repo);
            const { root, github: client, reporter } = context;
            const report = await pickReport(root, options.report);
            const body = renderComment(report, root);
            if (options.dryRun) return dryRun(context, report, { body });
            const pr = await client.pullRequest(number);
            warnIfStale(reporter, report, pr);
            const result = await client.comment(pr.number, body, { fresh: options.new === true });
            await published(
                context,
                "comment",
                report,
                { ...result, pullRequest: pr.number },
                `${result.action === "updated" ? "Updated the" : "Added a"} comment on #${pr.number}`,
            );
        });

    publishing(github.command("check"))
        .description("Put the result on the commit that was checked")
        .addOption(new Option("--as <style>", "What to create; auto tries a check run, then a commit status").choices([...CHECK_STYLES]).default("auto"))
        .option("--allow-dirty", "Publish even though the work tree had uncommitted changes")
        .addHelpText(
            "after",
            `
Only GitHub Apps can create check runs. GitHub Actions' own token is one, so in
a workflow you get a check run with annotations on the changed lines (it needs
"permissions: checks: write"). With your personal login, auto falls back to a
commit status.

A report made with uncommitted changes does not describe the commit, so it is
refused unless you pass --allow-dirty.`,
        )
        .action(async (options: PublishOptions & { as: CheckStyle; allowDirty?: boolean }, command: Command) => {
            const context = await open(command, options.repo);
            const { root, github: client, reporter } = context;
            const report = await pickReport(root, options.report);
            const sha = report.git?.headCommit ?? null;
            if (sha === null) throw new TyrError("The report was not made on a commit, so there is nothing to mark.");
            const check = renderCheck(report, root);
            if (report.git?.dirty === true && options.allowDirty !== true) {
                throw new TyrError(`The report covers uncommitted changes, not just commit ${sha.slice(0, 12)}.`, {
                    hint: 'Commit, run "tyr run" again and publish that report, or pass --allow-dirty.',
                });
            }
            if (report.git?.dirty === undefined) reporter.warn("This report does not say whether the work tree had uncommitted changes.");
            if (options.dryRun) return dryRun(context, report, { sha, ...check, body: check.output.summary });
            const result = await client.check(sha, check, options.as);
            const what = result.kind === "check-run" ? "check run" : "commit status";
            await published(
                context,
                "check",
                report,
                { ...result, sha, conclusion: check.conclusion },
                `Set a ${what} on ${sha.slice(0, 12)}: ${check.conclusion}`,
            );
        });

    publishing(github.command("issue"))
        .description("Open an issue for the findings, unless one is already open for them")
        .option("--title <title>", "Issue title")
        .option("-l, --label <label>", "Add a label; repeatable", (value: string, previous: string[] | undefined) => [...(previous ?? []), value])
        .option("--new", "Open another issue even if one is open for the same findings")
        .action(async (options: PublishOptions & { title?: string; label?: string[]; new?: boolean }, command: Command) => {
            const context = await open(command, options.repo);
            const { root, github: client } = context;
            const report = await pickReport(root, options.report);
            const issue = renderIssue(report, root);
            if (issue === null) throw new TyrError("The report has no findings, so there is nothing to file.");
            const title = options.title ?? issue.title;
            const labels = options.label ?? [];
            if (options.dryRun) return dryRun(context, report, { title, labels, body: issue.body });
            const result = await client.issue({ ...issue, title, labels }, { fresh: options.new === true });
            await published(
                context,
                "issue",
                report,
                { ...result },
                result.action === "exists" ? "An issue for these findings is already open" : "Opened an issue",
            );
        });
}

async function optional<T>(get: () => Promise<T>): Promise<T | null> {
    try {
        return await get();
    } catch (error) {
        if (error instanceof TyrError) return null;
        throw error;
    }
}

function warnIfStale(reporter: Context["reporter"], report: TyrReport, pr: PullRequest): void {
    const checked = report.git?.headCommit ?? null;
    if (checked !== null && checked !== pr.head) {
        reporter.warn(`The report is for commit ${checked.slice(0, 12)}, but #${pr.number} is at ${pr.head.slice(0, 12)}.`);
    }
    if (report.git?.dirty === true) reporter.warn("The report includes uncommitted changes that are not in the pull request.");
}

function dryRun({ json, reporter }: Context, report: TyrReport, content: { title?: string; body: string } & Record<string, unknown>): void {
    if (json) {
        printJson({ ok: true, dryRun: true, reportId: report.id, ...content });
        return;
    }
    if (content.title !== undefined) process.stdout.write(`${content.title}\n\n`);
    process.stdout.write(`${content.body}\n`);
    reporter.muted("Dry run: nothing was sent.");
    reporter.stop();
}

/** Journal it (every outward action leaves a trace) and tell the user where it is. */
async function published(
    { root, json, reporter }: Context,
    what: "comment" | "check" | "issue",
    report: TyrReport,
    result: { url: string | null } & Record<string, unknown>,
    message: string,
): Promise<void> {
    await appendEvent(root, {
        source: "user",
        kind: `github.${what}`,
        message: `${message}${result.url ? `: ${result.url}` : ""}`,
        data: { reportId: report.id, ...result },
    });
    if (json) printJson({ ok: true, reportId: report.id, ...result });
    else reporter.success(`${message}${result.url ? `: ${result.url}` : ""}`);
    reporter.stop();
}
