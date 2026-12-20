# Tyr

> A reviewer that rides along with Claude Code, so the agent isn't the only one checking its own work.

Tyr is a **Claude Code plugin**. Install it once, enable it in a repo, and it
runs beside every Claude Code session. When Claude finishes a change, Tyr
runs your project's real build, tests, lint and type checks, and reviews the
diff. It tells Claude what broke while the session is still going, and it
tells **you** about anything serious, through channels Claude can't edit or
silence.

```text
tyr ✓build ✗test(regressed) ⚠2
```

> **Status:** the plugin is in development and not released yet. The plan
> and its checklist are in
> [`PLANNING.md` section 7](PLANNING.md#7-next-direction-tyr-attached-to-the-agent-with-a-human-in-the-loop).

## Why

Coding agents are good at writing code within a session. They're weaker at
what surrounds it:

- **The agent checks its own work.** Tyr is a separate process with its own
  view of the repo. It runs the real checks and reviews the diff whether or
  not the agent thought to.
- **Nothing remembers what was green.** Tyr keeps the last good run of every
  check and fingerprints findings. A failure in something that passed before
  is reported as a **regression**, not just a failure.
- **The agent decides what you hear.** If a reviewer only reports to the
  agent, the agent can play findings down. Tyr reaches you directly.
- **Nobody pushes back mid-session.** Tyr feeds open problems back into the
  live session and can keep Claude from finishing while a check is failing.

## Install

```text
/plugin install tyr@<marketplace>   # once per machine
/tyr:enable                         # once per repo
```

You need Node.js 22 or newer and git. Tyr is opt-in per repo: it never starts
running builds and tests in a repo you didn't enable.

`/tyr:enable` detects your build, test, lint, format and type-check commands
from evidence (manifests, lockfiles, configs) and shows them so you can catch
wrong ones. It can also add Tyr to the repo's shared `.claude/settings.json`,
so your teammates get it too.

## How it works

1. **It starts with your session.** In an enabled repo, starting Claude Code
   starts Tyr's background process. Several sessions in one repo share it,
   and it shuts itself down after 30 minutes with no session open and
   nothing happening.
2. **It watches.** Tyr sees file changes, git activity and what Claude does,
   through Claude Code's hooks.
3. **It checks.** When you stop editing, on a commit, or when Claude finishes
   a turn, Tyr runs your checks in order (build, typecheck, lint, test,
   format), each with a timeout.
4. **It reviews.** Findings come from your tools' output (tsc, ESLint, Jest,
   Vitest, pytest, cargo, Go, ruff, mypy and more), from 24 rules applied to
   the diff (secrets, deleted or skipped tests, risky patterns, oversized
   changes), and from an optional model review against your CLAUDE.md and
   README. Each finding is marked new, resolved or regressed.
5. **It tells the right person.** Small things go to Claude as corrections.
   Serious things also go to you.

## The human stays in the loop

Every finding gets a level, and the level decides who hears about it:

| Level | Examples | Goes to |
|---|---|---|
| **Info** | Lint or format issues | Claude only |
| **Warn** | A check that never passed starts failing | Claude and the status line |
| **Alert** | A regression; Claude couldn't fix a failure after two tries | Claude, the status line, and a desktop or Slack notification |
| **Gate** | Tests deleted or skipped, secrets in the diff, Claude saying "tests pass" while a check is red | Commits are blocked until you type `/tyr:ack` |

- **Notifications and a session summary** are the channels you can count on:
  what changed, what Tyr found, what Claude fixed and what's still open.
- **A status line** under Claude's input box is optional. Turn it on with
  `/tyr:statusline`. It reads Tyr's state directly, never through Claude.
- **Claude can't switch Tyr off.** It can't edit Tyr's files or settings,
  and `tyr` isn't on its PATH. Only text you type can clear a gate.
- **Every escalation and acknowledgement is recorded**, so you can see what
  Tyr flagged and who decided.

## Commands

| Command | What it does |
|---|---|
| `/tyr:enable` | Turn Tyr on for this repo |
| `/tyr:disable` | Turn it off for this repo (keeps its data) |
| `/tyr:statusline` | Add Tyr's status line to your Claude Code settings |
| `/tyr:ack [id]` | Acknowledge a gate so work can continue |
| `/tyr:dismiss [id]` | Dismiss a finding, on the record |

For CI, scripts and debugging, the `tyr-agent` npm package also has a CLI:
`tyr run` runs the checks and review in the foreground, `tyr status --json`
shows what Tyr knows, and `tyr config` changes settings. See
[`docs/`](docs/).

## Data and privacy

Everything Tyr knows lives in `.tyr/` at the repo root, as plain files.
There's no server and no account. The checks and the diff review work
without an API key; only the optional model review and agents need an
Anthropic key. Keys and webhook URLs are never written to logs, reports or
`.tyr/`.

## Roadmap

- Claude Code first. Adapters for Cursor, Codex and other coding agents come
  later.
- An MCP server so Claude can ask Tyr for its status and findings directly.

## Contributing

Start with [`ARCHITECTURE.md`](ARCHITECTURE.md) for how the pieces fit, then
[`CONTRIBUTING.md`](CONTRIBUTING.md) for setup, scripts and conventions.
`npm run check` runs what CI runs. CI covers Linux, macOS and Windows.

## License

[MIT](LICENSE) © 2026 Ayaan Khan
