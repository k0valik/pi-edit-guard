import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  files?: string[];
  peerDependencies?: Record<string, string>;
  pi?: { extensions?: string[] };
  scripts?: Record<string, string>;
}

const manifest: Manifest = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf-8"),
);

/**
 * Pi's git install runs `pnpm install --prod`, which omits devDependencies.
 * If the builder is dev-only, `prepare` cannot build `dist/index.js`; pi then
 * loads nothing because declared `pi.extensions` entries are authoritative and
 * do not fall back to `extension.ts` or source discovery.
 */
describe("package manifest — installable build", () => {
  it("declares bundle-time dependencies as production dependencies", () => {
    expect(manifest.dependencies?.tsup).toBeDefined();
    expect(manifest.dependencies?.typescript).toBeDefined();
    expect(manifest.dependencies?.diff).toBeDefined();
    expect(manifest.devDependencies?.tsup).toBeUndefined();
    expect(manifest.devDependencies?.typescript).toBeUndefined();
    expect(manifest.devDependencies?.diff).toBeUndefined();
  });

  it("points pi.extensions at the bundle built by the install hooks", () => {
    expect(manifest.pi?.extensions).toEqual(["./dist/index.js"]);
    // pnpm 12 --prod runs postinstall but skips prepare.
    expect(manifest.scripts?.postinstall).toBe("node scripts/prepare.mjs");
    expect(manifest.scripts?.prepare).toBe("node scripts/prepare.mjs");
  });

  it("ships the build hook and its config in the package tarball", () => {
    const files = manifest.files ?? [];
    expect(files).toContain("scripts/prepare.mjs");
    expect(files).toContain("tsup.config.ts");
    expect(files).toContain("tsconfig.json");
  });

  it("keeps host-provided pi modules out of runtime dependencies", () => {
    const hostProvided = [
      "@earendil-works/pi-agent-core",
      "@earendil-works/pi-ai",
      "@earendil-works/pi-coding-agent",
      "@earendil-works/pi-tui",
      "typebox",
    ];
    for (const name of hostProvided) {
      expect(manifest.dependencies?.[name]).toBeUndefined();
      expect(manifest.peerDependencies?.[name]).toBe("*");
    }
  });

  it("fails the install hook when the builder is unavailable", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "edit-guard-prepare-"));
    try {
      const tempScripts = join(tempRoot, "scripts");
      mkdirSync(tempScripts, { recursive: true });
      const script = join(tempScripts, "prepare.mjs");
      copyFileSync(new URL("../scripts/prepare.mjs", import.meta.url), script);

      const result = spawnSync(process.execPath, [script], {
        cwd: tempRoot,
        encoding: "utf-8",
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("tsup not found");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("skips rebuilding a shipped bundle on postinstall", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "edit-guard-postinstall-"));
    try {
      const tempScripts = join(tempRoot, "scripts");
      mkdirSync(tempScripts, { recursive: true });
      mkdirSync(join(tempRoot, "dist"));
      writeFileSync(join(tempRoot, "dist/index.js"), "// shipped bundle\n");
      const script = join(tempScripts, "prepare.mjs");
      copyFileSync(new URL("../scripts/prepare.mjs", import.meta.url), script);

      const result = spawnSync(process.execPath, [script], {
        cwd: tempRoot,
        encoding: "utf-8",
        env: { ...process.env, npm_lifecycle_event: "postinstall" },
      });

      expect(result.status).toBe(0);
      expect(result.stdout).toContain("skipping build");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
