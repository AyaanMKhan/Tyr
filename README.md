# Tyr

> A background engineering manager and reviewer for repositories where AI coding agents work.

Tyr sits **beside** your coding agent instead of acting as one. It learns how
your project builds, tests, lints and type-checks, and watches your files, git
and Claude Code. When you or Claude finish a change, it runs your checks and
reviews the diff. Then it tells you, and Claude, what broke.

```text
13:07:48 ✎ fs      1 file changed: a.test.js
13:07:53 ▣ check   build passed in 125ms  ✓
13:07:54 ▣ check   test failed (exit 1)  ✗
13:07:54 ● tyr     Review: 1 finding, 1 regression, 1 new
```

**Documentation:** [`docs/`](docs/), a [Mintlify](https://mintlify.com) site
(preview it with `cd docs && mint dev`). It has installation, a quickstart,
guides, configuration and a page for every command.

## Why

Coding agents are good at writing code within one session. They are weaker at
what surrounds it:

- **The agent checks its own work.** Tyr is a separate process with its own
  view of the repo. It runs the real checks and reviews the diff whether or
  not the agent thought to.
- **Project knowledge is rebuilt every session.** `tyr init` detects the
  build, test, lint, format and typecheck commands from evidence (manifests,
  lockfiles, configs) and stores them as data in `.tyr/tyr.json`.
- **Nothing remembers what was green.** Tyr keeps the last good run of every
  check and fingerprints findings. A failure that passed before is reported
  as a **regression**, not just a failure.
- **Nobody pushes back mid-session.** Through Claude Code's hooks, Tyr feeds
  open problems back into the live session. It can also block Claude from
  stopping while an error is open.

## Install

```bash
npm install -g tyr-agent    # the command is `tyr`
```

You need Node.js 22 or newer, and git. Until the first release is on npm,
[build from source](docs/getting-started/installation.mdx#build-from-source).

## Quickstart

```bash
cd your-repo
tyr init            # profile the repo, write .tyr/
tyr hooks install   # optional: let Claude Code report to Tyr
tyr start           # background process: checks and reviews on change
tyr watch           # live view, in a second terminal
tyr status          # what Tyr knows right now
```

## Commands

| Command | What it does |
|---|---|
| `tyr init` | Profile the repository and write `.tyr/` |
| `tyr start` / `tyr stop` | Start or stop the background process |
| `tyr watch` | Live view of files, git, Claude Code, checks and reviews |
| `tyr status` | Profile, background process, checks, open findings, drift |
| `tyr run "<prompt>"` | Do something now: run checks, review the diff, ask about the repo |
| `tyr run "<prompt>" --agent reviewer\|test-runner\|fixer` | Run a tool-using agent, dry run unless `--apply`, optionally in a worktree (`--isolate`) |
| `tyr agents list` / `clean` | Agent roles and the worktrees of isolated runs |
| `tyr hooks install` / `uninstall` / `status` | Connect Tyr to Claude Code |
| `tyr config` | View and change settings |
| `tyr notify [message]` | Send a test notification |
| `tyr github comment` / `check` / `issue` | Publish a report to GitHub through the `gh` CLI, only when you ask |

Every command takes `--json`, `--quiet`, `--cwd <dir>` and `--debug`. The
full reference is in [`docs/cli/`](docs/cli/).

## What it does

- **Checks** run your detected commands when you stop typing, on commit, or
  when Claude finishes a turn. Each run has a timeout and kills the whole
  process tree when it ends.
- **Findings** come from your tools' output: tsc, ESLint, node:test, Jest,
  Vitest, pytest, cargo, Go, ruff, mypy and more, each with file and line.
- **Diff review** applies 24 rules to the diff: secrets, deleted or skipped
  tests, risky patterns and oversized changes. An optional model review
  checks the diff against your CLAUDE.md and README.
- **Reports** are written to `.tyr/reports/` as JSON plus Markdown.
  **Notifications** go to the terminal, the desktop, Slack or a webhook on
  regressions, new failures and recoveries.
- **Agents** (`tyr run --agent`) run a reviewer, test-runner or fixer. Each
  has a permission ceiling and a path policy, asks before every change, and
  can work in an isolated git worktree. They need an Anthropic API key, and
  so does the model review. Everything else works without one.

## Project status

Tyr is usable end to end. [`PLANNING.md`](PLANNING.md) has the detailed
checklist. Known gaps:

- The agent loop and the model review have only been tested against a
  scripted client, not the live API.
- Posting to GitHub and Slack has only been tested against stand-ins.
- The background process does not dispatch agents on its own.
- An isolated fixer run leaves its changes uncommitted in its worktree.

## Contributing

Start with [`ARCHITECTURE.md`](ARCHITECTURE.md) for how the pieces fit, then
[`CONTRIBUTING.md`](CONTRIBUTING.md) for setup, scripts and conventions.
`npm run check` runs what CI runs. CI covers Linux, macOS and Windows.

## License

[MIT](LICENSE) © 2026 Ayaan Khan
