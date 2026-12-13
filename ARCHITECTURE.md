# Tyr architecture

This is the contributor's map of Tyr: what the processes are, how the code is
layered, and how data moves from "Claude Code edited a file" to "a regression
notification on your desktop". User documentation lives in [`docs/`](docs/);
the per-layer notes are in [`cli/engine/ENGINE.md`](cli/engine/ENGINE.md),
[`agents/AGENTS.md`](agents/AGENTS.md) and
[`integrations/INTEGRATIONS.md`](integrations/INTEGRATIONS.md).

## The big picture

```
 Claude Code ──hooks──▶ tyr hook ─┐                        ┌──▶ tyr watch (live view)
                                  │                        │
 your edits ──fs.watch──┐         ▼                        ├──▶ tyr status
                        ├──▶ .tyr/state/events.jsonl ──────┤
 git ──.git watch───────┘     (the event journal)          └──▶ daemon engine
       (in the daemon)                ▲                              │
                                      │                              ▼
                     check.* / review.* / notification     run checks, review the diff,
                     events written back by the engine     update engine.json/findings.json,
                                                           write reports, notify, correct
```

Tyr is a CLI plus an optional background process (the **daemon**), per
project. Everything they share lives in `.tyr/` at the repository root, as
plain files. There is no server, socket or database.

## Processes

| Process | Entry | Lifetime | What it does |
|---|---|---|---|
| CLI | `cli/index.ts` (`dist/cli/index.js`, the `tyr` bin) | One command | Parses options (commander), runs one command, exits with a documented code |
| Daemon | `cli/daemon-main.ts` | `tyr start` to `tyr stop` | Watches files and git, hosts the engine, sends notifications |
| Hook | `tyr hook` (same CLI binary) | One Claude Code hook call | Turns the hook payload into a journal event and answers with corrections |
| Agent run | `tyr run --agent <role>` (in the CLI process) | One run | Tool-using model loop, optionally in a git worktree |

The daemon is a detached `node daemon-main.js <root>` child. `startDaemon()`
(`cli/core/daemon.ts`) writes `.tyr/state/daemon.pid`, waits for the child to
report itself running, and unrefs it. Stopping is cooperative first (a
request file the daemon polls), because on Windows `SIGTERM` is a hard kill and
no handler runs. A hard kill with cleanup is the fallback.

## Code layers

```
cli/
├── index.ts, daemon-main.ts   entry points
├── commands/                  wiring only: options → calls → reporter output
├── ui/                        all terminal output (reporter, status view, watch panel, prompts)
├── agents/                    tool-using model runs, safety gate, worktrees, corrections
├── engine/                    policy: when to run checks, what a result means, what to report
├── integrations/              delivery to the outside world (notifications, webhooks, GitHub)
└── core/                      infrastructure: .tyr/ storage, git, watchers, journal, settings
```

Imports point downward only:

```
commands ──▶ agents ──▶ engine ──▶ core
   │            │          │
   └──▶ ui      └──────────┴──▶ integrations ──▶ core
```

- **`core/`** never imports `engine/`, with one exception: `core/daemon.ts`
  hosts the engine for the daemon's lifetime.
- **`engine/`** never imports `agents/`. When `tyr run --agent` has to be
  recorded like any other run, the command passes a `RunAgentDelegate` into
  `executeRun()`, so the engine sees only the outcome.
- **`integrations/`** knows nothing about the engine. The engine decides
  *what* to say (`engine/alerts.ts`) and hands it to a `Notifier`.
- **`commands/`** is the only layer that wires the others together.

### Module conventions

These hold everywhere below `commands/` and are what make the code testable:

- **Never print.** Only `ui/` writes to the terminal. Modules return data, and
  the daemon writes to `.tyr/logs/`.
- **Never throw for normal conditions.** A missing git binary, a repo with no
  commits, a malformed `package.json` or an unreadable directory all return a
  documented `null` or empty value. Errors meant for the user are typed
  (`core/errors.ts`) and carry an exit code and a hint.
- **Detect from evidence.** A detected command records the file that proved
  it. If Tyr cannot prove a command it records `null` instead of guessing.
- **Inject the outside world.** Clocks, spawners, `fetch`, the Anthropic
  client and terminal streams are parameters with real defaults, so tests
  pass fakes.

## `.tyr/` on disk

```
.tyr/
├── tyr.json           detection snapshot (profile, commands, git at init)   committed
├── settings.json      project preferences (checks, review, notifications)  committed
├── .gitignore         keeps everything below out of git
├── state/
│   ├── state.json     lifecycle: initialized/running/stopped/error, counters
│   ├── engine.json    working-tree snapshot, last and last-good run per check, open problems
│   ├── findings.json  the last review pass's findings, for regression detection
│   ├── corrections.json  queue fed back to Claude Code by tyr hook
│   ├── events.jsonl   the event journal (rotated)
│   ├── daemon.pid, tyr.lock, requests/
├── reports/           <utc>-<kind>-<slug>.json + .md (review, run), with retention
├── logs/              tyr.log (rotated at 1 MiB), daemon.log
└── worktrees/         isolated agent runs on tyr/<role>-<time> branches
```

- JSON files are written atomically (temp file plus `rename`).
- Read-modify-write goes through `withTyrLock()` (`core/lock.ts`), an
  exclusive-create lock file that a waiter can break when its owner died.
  `state.json` is only updated through `core/state-store.ts`, whose named
  transitions guard the lifecycle.
- `tyr.json` and `state.json` carry schema versions; `core/schema.ts`
  validates them and `core/migrate.ts` upgrades old ones.
- Settings resolve **default < global (`~/.config/tyr/config.json`) <
  project (`.tyr/settings.json`) < `TYR_*` env** (`core/settings.ts`). API
  keys and webhook URLs are only accepted from the global or env layer, never the committed one.

## The event journal (IPC)

`.tyr/state/events.jsonl` is the spine. Every writer (the daemon's watchers,
the engine, CLI commands, Claude Code hooks) appends one complete JSON line
with a single `O_APPEND` write, so processes never interleave. Readers tail it
with `followEvents()` (`core/event-stream.ts`): `fs.watch` with a polling
fallback, half-line buffering, and rotation followed by inode.

Why not a socket? It works the same on Windows, writers don't need the daemon
to be running, a late reader can replay history, and many writers need no
broker. The costs are up to 500 ms latency on the polling path and a
separate channel for requests. In the other direction, the CLI drops atomic
request files into `.tyr/state/requests/` (`core/daemon-requests.ts`,
`stop` and `ping`), and the daemon answers through the journal.

Event kinds are listed in [`docs/reference/events.mdx`](docs/reference/events.mdx).

## Data flow: from an edit to a notification

1. **Observe.** In the daemon, `core/fs-watch.ts` batches file changes
   (stat-compared against a baseline, so noise is dropped) and
   `core/git-watch.ts` watches `.git/` and re-reads the real state through
   `git`. `core/observe.ts` merges a checkout's file churn into one
   `fs.changed` event attributed to the git operation. Claude Code's hooks
   arrive through `tyr hook` (`core/claude-hooks.ts`).
2. **Normalize.** `engine/bus.ts` turns journal lines into a typed
   `EngineEvent` union (`engine/model.ts`) and fans them out.
3. **Schedule.** `engine/scheduler.ts` triggers a pass 5 s after the last
   edit, on a commit, or on Claude Code `Stop` when files changed. It holds
   idle runs while Claude is mid-turn, never overlaps runs, and ignores the
   checks' own output.
4. **Run.** `engine/pass.ts` re-reads the commands, snapshots the tree into
   `engine.json`, then runs the enabled checks in order (build, typecheck,
   lint, test, format) through `engine/executor.ts`. Each check runs as a
   shell command with `CI=1`, a timeout, a process-tree kill and a 64 KiB
   output tail. Test is skipped when the build fails.
5. **Review.** `engine/review.ts` merges findings from three places.
   `check-parsers.ts` turns tool output into file and line findings.
   `diff-review.ts` applies 24 heuristic rules to the diff: secrets, deleted
   tests, risky patterns and size. `llm-review.ts` runs an opt-in model
   review against CLAUDE.md and the README. Findings are fingerprinted so
   they survive line drift and compared with `findings.json`, which marks
   them new, resolved or regressed. A report is written when anything changed.
6. **Tell.** `engine/alerts.ts` reduces the pass to at most one notification
   (regression, new failure, new serious finding, recovery).
   `integrations/notify.ts` delivers it to the configured targets, with
   dedupe and a rate cap. `agents/coordinate.ts` turns open problems into
   corrections that `tyr hook` feeds back to Claude Code (`agents.correct`).

`tyr run` reuses step 4 onwards in the foreground through the same
`runCheckPass`, and records itself as a `run` report. It notifies only with
`--notify`.

`tyr github` publishes one of those reports through the `gh` CLI
(`integrations/github.ts`). Only the command calls it: the daemon and agents
never publish.

## Agents

`tyr run --agent reviewer|test-runner|fixer` runs a manual tool-use loop over
the Messages API (`agents/provider.ts`), with prompt caching on the system
prompt and the conversation. Each role (`agents/roles.ts`) has a permission
ceiling (read, execute or write), a tool set and a turn cap. Every tool call
passes `agents/safety.ts`, which enforces the role ceiling and a path policy:
no secrets, no `.git/`, no lockfiles, nothing outside the workspace. Runs
are dry runs unless `--apply`. In-place changes need per-change approval,
and `--isolate` runs in a worktree on a `tyr/` branch. Details are in
[`agents/AGENTS.md`](agents/AGENTS.md).

## Tests

`node:test`, compiled by `tsconfig.test.json` into `.test-build/`. Unit tests
pass fakes for the injected dependencies. Integration tests spawn the
compiled CLI and real daemons against temporary git repos. The git config is
pinned hermetically through `GIT_CONFIG_COUNT` in `tests/helpers.ts`. CI runs
everything on Linux, macOS and Windows. See
[`CONTRIBUTING.md`](CONTRIBUTING.md).
