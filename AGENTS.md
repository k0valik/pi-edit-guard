# Edit Guard

pi extension that overrides the built-in `edit` tool with argument repair, 13-pass fuzzy matching, anchor-scoped search, byte-preserving writes, stale-read protection, path preflight, stormbreaker loop-breaking, telemetry, undo, and write guard. One prompt surface — the model calls `edit` exactly as before.

Shared infrastructure lives in `packages/pi-base/` — use it, don't reimplement it.

This is a git repository:

- No hardcoding of usernames, real directory paths
- Tests should be reproducible on a fresh clone and piped into OS temp dir instead of mutating git state, even for fixtures.

---

## Commands

| Check     | Command          |
| --------- | ---------------- |
| Full gate | `pnpm check`     |
| Typecheck | `pnpm typecheck` |
| Lint      | `pnpm lint`      |
| Format    | `pnpm fmt`       |
| Test      | `pnpm test`      |

After any change: `pnpm typecheck && pnpm lint`.

---

## Rules

1. **No handrolling.** If pi or `@k0valik/pi-base` exports it, use it.
2. **Copy verbatim, never rewrite from memory.** Upstream source is ground truth.
3. **One commit = one testable change.**
4. **No commit ceremony.** Once code is written and green end to end,
   commit the finished files as-is (one commit per fix). Never revert
   working changes to reconstruct red-phase commits, never re-apply the
   same edits twice, never hunk-split files across commits.

---

## What This Extension Registers

### Tools

| Tool   | Description                                                                                                                                                                                                                                                                                                            |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `edit` | Overrides the built-in `edit` tool. Runs argument repair, 12-pass fuzzy matching, anchor-scoped search, auto-expand, byte-preserving atomic writes, stale-read protection, path preflight, and enriched failures. Registered under the built-in name — extension tools win by name. Killswitch: `editOverrideEnabled`. |
| `undo` | Reverts the most recent edit made by the `edit` tool on a file. Uses an append-only JSONL undo dump that survives sessions (last record per file wins), bounded by FIFO eviction at `undoMaxBytes`. Gated by `undoEnabled`.                                                                                            |

### Commands

| Command              | Description                                          |
| -------------------- | ---------------------------------------------------- |
| `/edit-guard`        | Show status: config, stormbreaker stats, audit trail |
| `/edit-guard:config` | Open settings modal (global / project tabs)          |

### Hooks

| Hook                  | Description                                                                                                                                                                                                                                   |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stormbreaker`        | Enhances cryptic tool errors into actionable diagnostics; breaks failure loops via a per-tool sliding window (last 10 failures, threshold default 3).                                                                                         |
| `stale-read-observer` | Tracks file mtime on every `read`; blocks `edit`/`write` if the file changed since the last read. Self-heals after the agent's own successful edit/write.                                                                                     |
| `preflight`           | Normalizes paths in-place (strips quotes/whitespace, resolves relative to cwd); blocks non-existent paths with near-match suggestions. Covers read/edit/write/ls/grep/find.                                                                   |
| `overwrite-guard`     | **Off by default.** When enabled, blocks the first `write` to an existing non-empty file per session with a nudge toward `edit`; the second attempt passes. Useful for small local models that silently drop code by overwriting from memory. |

---

## Packaging

- **Type:** ESM (`"type": "module"`)
- **Main entry:** `dist/index.js` (built by `postinstall`/`prepare`; `pi.extensions` points here)
- **Backward-compat entry:** `extension.ts` (re-exports `src/extension.ts`; not a pi loader fallback)
- **Build:** `tsup` bundles to `dist/` (ESM, tree-shaken, external pi deps)
- **Install requirement:** `tsup` and `typescript` are **production** dependencies. Pi's git install runs `pnpm install --prod`, so a devDependency-only builder is absent and `dist/` would not exist. pnpm 12 `--prod` runs `postinstall` but skips `prepare`, so both hooks call `scripts/prepare.mjs`; it fails closed if `tsup` is missing.
- **Loader truth:** pi treats declared `pi.extensions` entries as authoritative. A missing `dist/index.js` does **not** fall back to `extension.ts`, `src/extension.ts`, or directory auto-discovery.
- **Workspace:** `pnpm-workspace.yaml` allows native builds for `@google/genai`, `esbuild`, `protobufjs`, and `simple-git-hooks`
- **Dependencies:** Runtime dependencies are build-only (`tsup`, `typescript`). pi packages are optional peer dependencies.
- **Published as:** npm package (tag-triggered publish workflow) and installable from git

---

## Tests

- Unit tests live in `tests/` (non-integration) and `tests/integration/` (session replay + fixtures)
- Integration fixtures: `tests/integration/fixtures/` (files, sessions, failures)
- pi-base tests: `packages/pi-base/src/**/*.test.ts` and `packages/pi-base/tests/**/*.test.ts`
- Test runner: vitest (two projects: `pi-extension-template` for `tests/`, `pi-base` for `packages/pi-base/`)
- Timeout: 15s default; integration replay tests may need longer

---
