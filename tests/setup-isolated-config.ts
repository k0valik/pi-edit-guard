// Isolate every test run from the real user's pi agent directory.
//
// Pi exports PI_CODING_AGENT_DIR (usually ~/.pi/agent) to child processes, so
// a `pnpm test` launched from a Pi session inherits the real path. Tests must
// never read, write, or delete that directory: always pin a fresh throwaway
// path strictly inside the OS temp dir instead. Nothing is created there, so
// there is nothing to clean up or delete.
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PI_CODING_AGENT_DIR = join(
  tmpdir(),
  `pi-edit-guard-vitest-${process.pid}-${randomUUID()}`,
);
