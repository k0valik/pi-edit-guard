// Required build hook. Runs via `postinstall` on install (dev clones, git deps)
// and via `prepare` on pack/publish. pnpm 12 with `--prod` (pi's git install)
// runs `postinstall` but skips `prepare`, so both hooks point here.
//
// `pi.extensions` points at dist/index.js. Pi treats declared manifest entries
// as authoritative: if the declared bundle is missing, it does NOT fall back
// to src/extension.ts or directory auto-discovery. A silent skip here leaves
// pi with no extension at all, which looks like a successful install.
//
// tsup and typescript are production dependencies (not devDependencies) so a
// clean `pnpm install --prod` in pi's runtime clone can build the bundle.
// Fail loudly when the builder is unavailable; a broken install must not look
// successful.
//
// Installer-agnostic: plain node, no pnpm/npm/bun requirement. Local CLIs are
// resolved from package metadata and invoked with process.execPath so paths
// containing spaces and Windows shims do not need shell interpolation.
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const root = join(import.meta.dirname, "..");
const require = createRequire(import.meta.url);

/** Resolve an installed package's CLI entry from its package.json bin field. */
function localCli(packageName, binName) {
  try {
    const packageJsonPath = require.resolve(`${packageName}/package.json`);
    const manifest = JSON.parse(readFileSync(packageJsonPath, "utf-8"));
    const bin =
      typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.[binName];
    return bin ? join(dirname(packageJsonPath), bin) : null;
  } catch {
    return null;
  }
}

function runNodeCli(script, cwd) {
  return spawnSync(process.execPath, [script], { cwd, stdio: "inherit" });
}

// Registry tarballs already ship dist/. Rebuilding it on every consumer
// postinstall would be wasted work and would require shipping the full source
// toolchain. Git installs clean dist/ (it is gitignored), so they take the
// build path. `prepare` still always builds before pack/publish.
const distEntry = join(root, "dist/index.js");
if (process.env.npm_lifecycle_event === "postinstall" && existsSync(distEntry)) {
  console.log("[postinstall] dist/index.js present; skipping build");
  process.exit(0);
}

// 1. Build dist. This is required, not best-effort.
const tsup = localCli("tsup", "tsup");
if (!tsup) {
  console.error("[prepare] tsup not found; cannot build dist/index.js");
  process.exit(1);
}

let result = runNodeCli(tsup, root);
if (result.status !== 0) {
  console.error("[prepare] tsup build failed (tsup.config.ts)");
  process.exit(result.status ?? 1);
}

const piBaseDir = join(root, "packages/pi-base");
if (existsSync(join(piBaseDir, "tsup.config.ts"))) {
  result = runNodeCli(tsup, piBaseDir);
  if (result.status !== 0) {
    console.warn(`[prepare] pi-base build skipped: exit ${result.status}`);
  }
}

// 2. Git hooks, best-effort (only meaningful in a dev checkout). This is a
// devDependency, so production installs skip it by design.
const simpleGitHooks = localCli("simple-git-hooks", "simple-git-hooks");
if (simpleGitHooks) {
  result = runNodeCli(simpleGitHooks, root);
  if (result.status !== 0) {
    console.warn(
      `[prepare] simple-git-hooks skipped (non-fatal): exit ${result.status}`,
    );
  }
}
