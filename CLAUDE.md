# CLAUDE.md

Tyr is a TypeScript/Node CLI (`tyr`, npm package `tyr-agent`). It is a
background reviewer for repos where AI coding agents work. Read
`ARCHITECTURE.md` for the layers and data flow, and `PLANNING.md` for the
checklist of what is done.

## Commands

- `npm run build`: compile to `dist/`
- `npm test`: build tests into `.test-build/` and run all of them (slow, a few minutes)
- `npm run build:test && node --test .test-build/tests/<name>.test.js`: one file
- `npm run check`: typecheck, lint, format check and tests (what CI runs)
- `npx prettier --write <files>` after editing `.ts`, `.json` or `.yml` files

## Rules

- ESM with `NodeNext`: relative imports must end in `.js`.
- Layers import downward only: `commands` → `agents` → `engine` → `core`,
  and `integrations` → `core`. `core/` must not import `engine/` (except
  `core/daemon.ts`), and `engine/` must not import `agents/`.
- Only `cli/ui/` prints. Modules below `commands/` return data and never
  throw for normal conditions. User-facing errors use the typed classes in
  `cli/core/errors.ts`.
- Every command supports `--json` (stdout is only JSON) and `--quiet`.
- Inject side effects (clock, spawn, fetch, Anthropic client, streams) so
  tests can pass fakes. Tests never call the network or the real API.
- Write under `.tyr/` only through the existing helpers: atomic writes,
  `withTyrLock()`, and `state-store.ts` for `state.json`.
- Secret settings (`ai.apiKey`, webhook URLs) must not reach logs, the
  journal, reports, errors or `.tyr/settings.json`. Pass text that leaves
  the machine through `redactSecrets`.
- Code must work on Windows, macOS and Linux. Use `path.join`, don't rely on
  POSIX signals, and put fixtures under `os.tmpdir()`.
- Don't run `tyr init --force` in this repo. It rewrites the committed
  `.tyr/tyr.json`.
- New behavior needs tests in `tests/`. User-facing changes need a matching
  update in `docs/`, and a finished checklist item needs a `PLANNING.md`
  update.
- Markdown and `docs/` are formatted by hand; Prettier ignores them.
