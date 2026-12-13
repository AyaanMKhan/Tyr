# Integrations

How Tyr connects to the tools around it. The code lives in
`cli/integrations/` (delivery to the outside world) and `cli/core/`
(Claude Code hooks and transcripts, which the daemon observes).

| Integration | Status | Code |
|---|---|---|
| Claude Code: hooks and transcripts | Done | `cli/core/claude-hooks.ts`, `cli/core/claude-transcripts.ts`, `cli/commands/hooks.ts` |
| Claude Code: correcting a live session | Done | `cli/agents/coordinate.ts` (see `agents/AGENTS.md`) |
| Notifications: terminal and desktop | Done | `cli/integrations/notify.ts`, `cli/integrations/desktop.ts`, `cli/engine/alerts.ts` |
| Notifications: Slack, webhooks | Done | `cli/integrations/webhook.ts` |
| GitHub: PR comments, check runs, issues | Done | `cli/integrations/github.ts`, `cli/commands/github.ts` |

## Claude Code

`tyr hooks install` adds Tyr's hook to `.claude/settings.json` for every
Claude Code hook event. Each event is journaled as a `claude.*` event
(`tyr watch` shows them), and the hook can answer with corrections when
`agents.correct` is `context` or `block`. Transcripts under
`~/.claude/projects/` are discovered and summarized by
`cli/core/claude-transcripts.ts`, which no command uses yet. The user guide
is `docs/guides/claude-code.mdx`.

## Notifications

The background process tells you when something changes for the worse, or
gets fixed, without you watching a terminal.

### When Tyr notifies

After each check pass the daemon compares `.tyr/state/engine.json` before
and after, plus the review result (`passNotification` in
`cli/engine/alerts.ts`), and sends **at most one notification per pass**:

| Severity | When | Example title |
|---|---|---|
| error | a check regressed (it passed before), or the diff review found a new error or critical problem | `Tyr: test regressed` |
| warning | a check started failing that never passed | `Tyr: lint failing` |
| info | only good news: failing checks pass again | `Tyr: build passing again` |

A check that keeps failing says nothing new, so no notification. The body
lists up to three changes, then `+N more (tyr status)`.

News below `notifications.minSeverity` (default `info`, env
`TYR_NOTIFY_MIN_SEVERITY`) is dropped: not sent, not journaled, and not
counted by the limits below.

`tyr run` does not notify, because you are already looking at its output.
`tyr run --notify` sends one notification when the run ends
(`runNotification` in `alerts.ts`), for every route and for agents. You
asked for that one, so `minSeverity` does not apply.

### Targets

Set with `notifications.targets` (env `TYR_NOTIFY`), default `["terminal"]`:

| Target | What happens |
|---|---|
| `terminal` | The notification is shown highlighted in `tyr watch`, which rings the terminal bell for it (live events only, not history) |
| `desktop` | A native notification: a toast on Windows 10+ (through PowerShell, no install needed), Notification Center on macOS (`osascript`), `notify-send` on Linux (install libnotify if it's missing) |
| `slack` | A message through a Slack incoming webhook. URL: `notifications.slackWebhook` (env `TYR_SLACK_WEBHOOK`) |
| `webhook` | A JSON `POST`. URL: `notifications.webhook` (env `TYR_WEBHOOK`) |
| `webhook:https://…` | The same, with the URL in the target. It is committed with the project's settings, so only for URLs without a secret |

Every notification is journaled as a `notification` event (source `tyr`)
whatever the targets, recording where it was sent and which targets failed.
An entry that is none of these is reported as an unknown target.

```bash
tyr config set notifications.targets terminal,desktop   # both
tyr config set notifications.targets none               # off
tyr notify                                              # send a test now
tyr notify -t desktop "hello"                           # test one target
tyr config set --global notifications.slackWebhook -    # read the URL from stdin
```

### Limits

- The same news (the same problems, identified by check and the run that
  opened them) is sent at most once every 10 minutes.
- At most 5 notifications a minute.
- A broken target (no display, `notify-send` missing) is logged to
  `.tyr/logs/tyr.log` once, and again only after it has worked in between.
- Targets are read at send time, so `tyr config set` applies without
  restarting the background process.

### Safety

Notification text never becomes code. On Windows the title and message
reach PowerShell through environment variables and are XML-escaped inside a
fixed script; `osascript` receives them as `argv`; `notify-send` gets them
after `--`. Control characters are stripped and text is clipped (title 120,
body 400 characters).

A webhook URL is a credential: whoever has it can post.

- `notifications.slackWebhook` and `notifications.webhook` are secret
  settings, so they are masked on display and refused in the committed
  `.tyr/settings.json`.
- Results, logs and the journal name a target (`slack`,
  `webhook:hooks.example.com`), never its URL. A network failure is
  reported by its code, since the message may quote the URL.
- URLs must be `https`, except to this machine. Redirects are not
  followed, so the payload goes to the named host or nowhere.
- Likely secrets in the text are masked, and Slack's `<!channel>` and
  `<@user>` syntax is escaped. The project's folder name is sent, not its
  path.

### Verified

Each target was sent for real once: `desktop` on Windows 10 and macOS 26
(`osascript` accepted it; macOS shows it under Script Editor, if its
notifications are allowed), and on Linux with `notify-send` against a D-Bus
notification service in a container. `slack` and `webhook` were sent to a
local receiver, not yet to Slack itself.

## GitHub

`tyr github comment|check|issue` publishes a report from `.tyr/reports/`.
Usage is in `docs/cli/github.mdx`. How it works:

- **Only on request.** Nothing but the command calls `github.ts`. The
  background process and agents never publish. `--dry-run` renders without
  calling `gh`.
- **Through `gh`.** Tyr never sees a token, and it works wherever `gh` is
  logged in, GitHub Enterprise and GitHub Actions included. Arguments are an
  array and bodies go as JSON on stdin.
- **Which report.** The newest `review` or `run` report that is a verdict on
  code (`pickReport`). Questions and unfinished runs are skipped.
- **Idempotent.** The comment holds a hidden `<!-- tyr:report -->` marker and
  an issue `<!-- tyr:issue:<key> -->`, where the key is a hash of the
  findings without their numbers. Tyr looks for the marker in comments or
  open issues that this login wrote itself (`viewerDidAuthor`), up to 1,000
  of them.
- **Check run or status.** GitHub only lets Apps create check runs. The
  GitHub Actions token is one. A personal login gets a 403, and `auto` then
  sets a commit status (context `tyr`) instead.
- **Honest about the commit.** Reports record whether the work tree had
  uncommitted changes (`git.dirty`, Tyr's own files aside). `check` refuses
  such a report unless you pass `--allow-dirty`, and `comment` warns when the
  report is for another commit than the pull request's head.

Finding text comes from tools and code Tyr does not control, so it is made
inert before posting: likely secrets masked, the project's path removed,
Markdown escaped, and @mentions, issue references and links broken. Details
go in a fenced block that is longer than any fence inside. The prompt, the
model's answer and the run's notes are never included.

The read side (repository, pull request and the two searches) has run
against the real API. Creating a comment, check run, status or issue has
only run against a stub `gh`.
