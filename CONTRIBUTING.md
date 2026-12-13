# Contributing to Tyr

Thanks for helping. This page covers setting up, the checks a change must
pass, and the conventions the code keeps. For how the pieces fit together,
read [`ARCHITECTURE.md`](ARCHITECTURE.md) first.

## Setup

You need Node.js 22 or newer, npm and git.

```bash
git clone https://github.com/AyaanMKhan/Tyr.git
cd Tyr
npm install          # also builds dist/ (prepare)
node dist/cli/index.js --help
npm link             # optional: put your checkout's `tyr` on PATH
```

## Scripts

| Script | What it does |
|---|---|
| `npm run build` | `tsc` → `dist/` |
| `npm test` | Compiles `cli/` and `tests/` into `.test-build/` and runs every `tests/*.test.ts` with `node:test` |
| `npm run typecheck` | `tsc --noEmit` over the code and the tests |
| `npm run lint` | ESLint (`eslint.config.js`: typescript-eslint recommended, Prettier owns formatting) |
| `npm run format` / `format:check` | Prettier (4 spaces, double quotes, 160 columns). Markdown and `docs/` are formatted by hand |
| `npm run clean` | Removes `dist/` and `.test-build/` |
| `npm run check` | Everything CI runs: typecheck, lint, format check, tests |

Every script works the same in `cmd.exe`, PowerShell and POSIX shells. Run a
single test file after `npm run build:test` with
`node --test .test-build/tests/<name>.test.js`.

## Before you open a pull request

1. `npm run check` passes.
2. New behavior has tests. Unit-test pure logic with fakes for injected
   dependencies. When a change affects what a command prints or exits with,
   add an integration test that spawns the compiled CLI (see
   `tests/smoke.test.ts`).
3. User-facing changes are documented in `docs/` (the Mintlify site). Update
   `PLANNING.md` when you finish or change a checklist item.
4. CI runs on Linux, macOS and Windows. Use `path.join`, not `/`. Don't
   assume POSIX signals. Test fixtures go under `os.tmpdir()`.

## Conventions

- **TypeScript, strict, ESM** (`NodeNext`). Relative imports end in `.js`
  (`import { scaffold } from "../core/scaffold.js"`).
- **Layers import downward only.** The order is `commands` → `agents` →
  `engine` → `core`, and `integrations` → `core`. `core/` never imports
  `engine/`, and `engine/` never imports `agents/`. Details are in
  [`ARCHITECTURE.md`](ARCHITECTURE.md#code-layers).
- **Commands are wiring.** A command lives in
  `cli/commands/<name>.ts`, exports `register<Name>Command(program)` and is
  registered in `cli/index.ts`. Logic goes in the layers below. Output goes
  through the reporter (`cli/ui/`) and honors `--json` and `--quiet`.
- **Modules never print and never throw for normal conditions.** They return
  `null` or empty values and document them. Errors meant for the user are
  typed classes from `cli/core/errors.ts`, and the exit codes are fixed
  (0 ok, 1 failure, 2 usage, 3 not initialized, 4 config, 130 interrupted).
- **Inject side effects** (clock, spawn, fetch, model client, streams) with
  real defaults, so tests stay deterministic.
- **Secrets stay put.** API keys and webhook URLs never reach a log, the
  journal, an error or a report. Text that leaves the machine goes through
  `redactSecrets`.
- **`.tyr/` writes** go through the existing accessors. That gives you
  atomic JSON writes, `withTyrLock()` for read-modify-write, and
  `state-store.ts` for `state.json`.
- **The version** lives only in `package.json` (read by `cli/core/version.ts`).

## Trying changes safely

This repo dogfoods `.tyr/`. Running `tyr init --force` here rewrites the
committed `tyr.json`. To experiment, use a scratch repo or a copy:

```bash
git archive HEAD | tar -x -C /tmp/tyr-test
```

## Releasing

Maintainers bump `version` in `package.json`, commit, then tag:

```bash
git tag v1.2.3 && git push --tags
```

The tag triggers `.github/workflows/release.yml`. It checks that the tag
matches `package.json`, runs `npm run check`, publishes `tyr-agent` to npm
with provenance (secret `NPM_TOKEN`) and creates a GitHub release.
