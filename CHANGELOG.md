# Changelog

## 0.3.0 — 2026-12-30

### Changed

- **Model-facing anchor removed.** The `anchor` field is gone from the edit
  schema, description, prompt guidelines, no-op hints, stormbreaker guidance,
  and config descriptions. Legacy anchor windows remain accepted internally so
  historical session/live fixtures still replay; new model calls cannot set an
  anchor.
- **Upstream pi 1.12 edit parity.** Ported the current built-in edit behavior:
  paths keep a leading `@` and real Unicode spaces, try Unicode-space
  candidates and `file://`/`~` forms, resolve files by `lstat` inside the
  mutation queue with upstream access/failure spelling, and expose the latest
  prompt metadata plus `constrainedSampling` (`json_schema`, `strict: "prefer"`).
  Edit diff/patch details are now windowed and computed **before** writing, so
  a diff failure cannot leave an already-written file, and raw splices keep
  upstream CR-seam and unterminated-last-line line-ending behavior. Linux-first:
  macOS/Windows-specific path variants are intentionally omitted.

### Fixed

- **Partial-apply output** now renders one compact summary: deduplicated
  `[PARTIAL APPLY]`/`[WARNINGS]` blocks, missing edits include their existing
  closest-match diagnostics (`missing — closest match (N% similar) at line L`),
  applied/failed counts derive from the same diagnostics as the failure list,
  and applied indices compress to ranges (`edits[0-2], edits[4]`).
- **Ambiguous alternatives** show the nearest distinct `before:`/`after:`
  neighbor lines instead of repeating the identical matched text at every
  occurrence.

### Tooling

- Tests are isolated from the real `~/.pi/agent` directory: vitest pins
  `PI_CODING_AGENT_DIR` to a fresh temp path for both projects and pi-base
  blocks vitest config writes/deletes outside temp paths even when an explicit
  `configDir` is passed. Config deletion/removal tests were removed.
- Updated `@earendil-works/pi-*` dev dependencies to `1.12.0` and adapted
  pi-base's settings modal to the newer readonly `Component.render()` return.

## 0.2.1 — 2026-12-05

### Fixed

- **Git installs now actually load the extension.** Pi's git install runs
  `pnpm install --prod`, so `tsup` (previously a devDependency) was absent.
  `prepare` silently skipped the build, `dist/index.js` did not exist, and pi
  loaded nothing: declared `pi.extensions` entries are authoritative and do
  not fall back to `extension.ts` or source discovery. `tsup` and `typescript`
  are now production dependencies, and the build hook exits non-zero when the
  builder is unavailable. It runs from `postinstall` (pnpm 12 `--prod` runs
  `postinstall` but skips `prepare`) and from `prepare` for pack/publish. A
  clean runtime clone now builds `dist/index.js` during install; registry
  tarballs skip the rebuild because they already ship `dist/`.
- Added a package-manifest regression test covering the production builder
  dependencies, the declared bundle entry, the tarball build inputs, the
  fail-closed path, and the shipped-bundle skip.

## 0.2.0 — 2026-11-21

### Changed

- **Pi 1.x is supported.** All host packages (`@earendil-works/pi-agent-core`,
  `pi-ai`, `pi-coding-agent`, `pi-tui`, plus `typebox`) are declared as optional
  host-provided peers with `"*"` ranges per Pi's extension package contract —
  the host pi supplies them at load time, so a fresh install resolves without
  the peers present. The dev toolchain pins move to `1.5.2` and `packageManager`
  to pnpm `12.10.0`.
- `edit`: safe-save persistence contract for the write path
  (`edit/pipeline/execute.ts`). Ordinary single-link regular files persist
  via sibling-temp + rename (atomic pathname replacement, mode restored,
  best-effort ownership restored chown-before-chmod); files with `nlink > 1`
  persist via in-place overwrite plus a `[NON-ATOMIC WRITE]` warning to
  preserve hard-link identity; non-regular files (FIFO, socket, device) are
  refused before reading; read-only targets are refused at commit time
  rather than bypassed via directory rename permission. Partial- and
  full-apply share one `persistEditedFile()` helper. Deliberately no
  `fsync`: the guarantee is crash-consistency against interrupted
  process-level writes, not power-loss durability. The `W_OK` probe is
  POSIX-oriented and advisory on Windows.

### Fixed

- `edit`: stringified `edits` payloads whose JSON is missing the OPENING quote on a key
  (`[{"newText":"AAA",oldText":"BBB"}]` — observed live, glm-5.3, 7 calls in one session;
  native answered `edits.0: must be object`) now repair deterministically via a new
  `repairMissingKeyQuotes` lenient parse attempt. It runs before the under-escape repair,
  which for this corruption produced a wrong-but-valid parse (oldText's content glued into
  the newText value) surfacing as a misleading `must have required properties oldText`
  schema error that drove byte-identical retries.
- `edit`: a classified target that vanishes between stat and commit now
  fails with `file-not-found` instead of silently resurrecting a deleted
  pathname via tmp+rename or the hardlink direct write; an unstattable temp
  file warns `[OWNERSHIP]` instead of silently skipping ownership restore.
- undo store: FIFO compaction now stages a full rewrite to a per-pid tmp file and
  renames it atomically into place, retrying transient Windows rename locks
  (EPERM/EACCES/EBUSY) through the shared backoff (`shared/atomic-write.ts`,
  50/100/200/400 ms). Fixes compaction failures when another process holds the
  store open without `FILE_SHARE_DELETE`; atomic rename (and therefore the
  store's crash-safety) is preserved. Eviction-failure warnings are deduped per
  store path, and the integration replay test now sandboxes the undo store so it
  no longer writes to the real pi agent data dir.
- `edit`: refuse matches that graft onto externally drifted lines instead of
  silently overwriting the drift (pi-edit-benchmark `b10-duplicate-drift`,
  `b9-boundary-changed`, `insert-race-stale-boundary`):
  - `trimmed_boundary` / `context_aware` boundary anchors now require
    trimmed-line equality instead of substring containment.
  - Multi-line verbatim matches (`simple`, `trimmed_boundary`, `escape_normalized`)
    must now cover whole lines (line-alignment law). Single-line substring
    semantics are unchanged (`sub-line-token`, `replace-all` depend on them);
    single-token grafts remain the stale-read hook's job.
- `edit`: allow empty `oldText` to seed a genuinely empty file
  (benchmark `empty-file`). Non-empty files keep the validation error.
- stale-read guard: whitespace-only drift (formatter reindent/respace)
  downgrades the first-contact block to proceed-with-advisory when every
  `oldText` still resolves through a whitespace-only-tolerant match
  (Tier 1-3). Content drift keeps the hard block.
- `edit`: single-line whole-line matches widen to the line tail, so
  full-line replaces strip trailing whitespace (benchmark
  `whitespace-only`). Mid-line tokens keep substring semantics; leading
  indentation is never absorbed.
- `edit`: splice hygiene — one trailing line break in `newText` that
  duplicates the file's own separator is dropped (benchmark
  `b6-change-then-revert` blank line, `crlf-bom` LF-query corruption);
  interior bare-LF breaks conform to a CRLF span. EOL-aware `newText`
  stays verbatim.
- `edit`: refuse pure-repeat surplus matches where the query holds more
  content lines than the span but adds no novel content (benchmark
  `duplicate-import` hallucinated 4-line query no longer duplicates).
- stale-read guard: single-line safety is whole-line, not substring —
  `bbb` inside drifted `bbb-external` no longer downgrades to advisory
  (benchmark `stale-line`/`b9`/`error-guidance` grafts now block on first
  contact; re-read recovery still proceeds). Collapse/trim tolerance for
  genuine respace is unchanged.
- `token_overlap` rescue pass: fail-closed LCS-DP cell budget (100 M,
  best-dice-first) — repetitive file × large query shapes burned minutes
  (pool #832: 218 s); now refuses in ~0.3 s with a diagnosable miss.
- scripts: `pnpm score` imports repaired (stale `src/core` paths);
  `score-chain.mjs` gains `--out` so pool and live-fixtures runs coexist
  (`pnpm score:fixtures`); `snapshot-baseline.mjs` captures both score
  summaries and prints the correct session-replay count.
