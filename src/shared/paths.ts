// Path resolution — single source of truth for resolveToCwd and read/edit
// path lookup, ported from @earendil-works/pi-coding-agent 1.12.0
// (dist/utils/paths.js + dist/core/tools/path-utils.js). Not re-exported from
// the package root and blocked by the exports map, so upstream source is
// ground truth. Linux/POSIX-first: the macOS filename variants are omitted,
// while Unicode-space handling, `@` preservation, `~`, `file://`, and
// lstat-based candidate lookup match upstream.

import { lstatSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve as nodeResolvePath } from "node:path";
import { fileURLToPath } from "node:url";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** Convert Git Bash, MSYS, Cygwin, and WSL drive paths to a form native Windows APIs accept. */
function normalizeWindowsShellPath(filePath: string): string {
  if (!filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\")) {
    return filePath;
  }
  const match = filePath.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
  if (!match) return filePath;
  const suffix = match[2]?.replaceAll("/", "\\");
  return `${match[1]!.toUpperCase()}:\\${suffix ?? ""}`;
}

function normalizePath(
  input: string,
  options: {
    trim?: boolean;
    expandTilde?: boolean;
    homeDir?: string;
  } = {},
): string {
  let normalized = options.trim ? input.trim() : input;
  if (process.platform === "win32") {
    normalized = normalizeWindowsShellPath(normalized);
  }
  if (options.expandTilde ?? true) {
    const home = options.homeDir ?? homedir();
    if (normalized === "~") return home;
    if (
      normalized.startsWith("~/") ||
      (process.platform === "win32" && normalized.startsWith("~\\"))
    ) {
      return join(home, normalized.slice(2));
    }
  }
  if (normalized.startsWith("file://")) {
    return fileURLToPath(normalized);
  }
  return normalized;
}

function resolvePath(input: string, baseDir = process.cwd()): string {
  const normalized = normalizePath(input);
  const normalizedBaseDir = normalizePath(baseDir);
  return isAbsolute(normalized)
    ? nodeResolvePath(normalized)
    : nodeResolvePath(normalizedBaseDir, normalized);
}

/** Resolve a path relative to the given cwd, as written: what `write` creates. */
export function resolveToCwd(filePath: string, cwd: string): string {
  return resolvePath(filePath, cwd);
}

/** One spelling of a path a tool was given, and where it places. */
export interface PathCandidate {
  /** The spelling, relative or absolute as given (the path as written, or one varied from it). */
  readonly spelling: string;
  readonly absolutePath: string;
}

/**
 * Where a path given to a tool that needs an existing entry may name one, in
 * the order tried: the path as written, then its Unicode spaces as plain ones.
 * Only the given spelling is varied, never the cwd or home folder it is placed
 * in; a `file://` URL's decoded path is varied, each spelling written back as
 * a URL. Deduplicated by place; the first is the path as written.
 */
export function readCandidates(filePath: string, cwd: string): PathCandidate[] {
  const candidates = new Map<string, PathCandidate>();
  for (const spelling of spellings(filePath)) {
    const absolutePath = resolveToCwd(spelling, cwd);
    if (!candidates.has(absolutePath)) candidates.set(absolutePath, { spelling, absolutePath });
  }
  return [...candidates.values()];
}

/** `filePath`'s spellings in the order tried, the path as written first; a file URL as given, then its forms. */
function spellings(filePath: string): string[] {
  return filePath.startsWith("file://") ? [filePath, ...urlForms(filePath)] : forms(filePath);
}

/**
 * The changed spellings of file URL `href`: the forms of its decoded path, name
 * by name, each name written back percent-encoded, so its `%`, `\`, `?`, `#`,
 * tab or an encoded `/` stays part of it, and the host and a drive (`C:`) stay
 * as they are. None for a malformed URL.
 */
function urlForms(href: string): string[] {
  let url: URL;
  let names: string[][];
  try {
    url = new URL(href);
    names = url.pathname.split("/").map((name) => forms(decodeURIComponent(name)));
  } catch {
    return [];
  }
  const changed = new Set<string>();
  const nameCount = names[0]?.length ?? 0;
  for (let form = 1; form < nameCount; form++) {
    if (names.every((name) => name[form] === name[0])) continue;
    const varied = new URL(url);
    varied.pathname = names
      .map((name) => encodeURIComponent(name[form] ?? "").replace(/%3A/gi, ":"))
      .join("/");
    changed.add(varied.href);
  }
  return [...changed];
}

/**
 * `path`'s variants, then the same with its Unicode spaces as plain ones.
 * Callers drop the repeats. Linux filenames may legitimately contain Unicode
 * spaces; keeping the written spelling first means a real U+3000/U+00A0 name
 * still resolves, while a model that typed a Unicode space can reach a plain
 * space name.
 */
function forms(path: string): string[] {
  return [...new Set([path, path.replace(UNICODE_SPACES, " ")])];
}

/**
 * Asks whether a place names an entry: its answer if so (any value but
 * `undefined`); `undefined` or a rejection with code `ENOENT` if it names
 * nothing. Any other rejection (`ENOTDIR`, denied, offline) ends the lookup.
 */
export type PathProbe<T> = (absolutePath: string) => Promise<T | undefined> | T | undefined;

/**
 * What `findExisting` found: `unchecked` for a path with one spelling, which
 * nothing was asked about (the tool's own check answers); `found` with the
 * probe's answer; `missing` when no spelling names an entry, with the path as
 * written and the first absence the probe rejected with, if it did; `failed`
 * with the spelling whose probe failed otherwise.
 */
export type PathLookup<T> =
  | { readonly kind: "unchecked"; readonly candidate: PathCandidate }
  | { readonly kind: "found"; readonly candidate: PathCandidate; readonly answer: T }
  | { readonly kind: "missing"; readonly candidate: PathCandidate; readonly absence?: unknown }
  | { readonly kind: "failed"; readonly candidate: PathCandidate; readonly error: unknown };

/**
 * The first of `candidates` (from `readCandidates`) that `probe` says names an
 * entry, asked one at a time in order. Rejects with "Operation aborted" once
 * `signal` aborts, before and after every probe.
 */
export async function findExisting<T>(
  candidates: readonly PathCandidate[],
  probe: PathProbe<T>,
  signal?: AbortSignal,
): Promise<PathLookup<T>> {
  const [written] = candidates;
  if (!written) throw new Error("readCandidates returned no candidates");
  if (candidates.length === 1) return { kind: "unchecked", candidate: written };
  let absence: unknown;
  for (const candidate of candidates) {
    throwIfAborted(signal);
    let answer: T | undefined;
    try {
      answer = await probe(candidate.absolutePath);
    } catch (error) {
      throwIfAborted(signal);
      if (!isAbsence(error)) return { kind: "failed", candidate, error };
      absence ??= error;
    }
    throwIfAborted(signal);
    if (answer !== undefined) return { kind: "found", candidate, answer };
  }
  return { kind: "missing", candidate: written, ...(absence === undefined ? {} : { absence }) };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error("Operation aborted");
}

/** A rejection saying a path names nothing: code `ENOENT`; `ENOTDIR` is an entry/failure, not absence. */
export function isAbsence(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

/**
 * A probe of the local file system: whether an entry is there by `lstat`, so a
 * folder or a dangling link named as written wins over another spelling and
 * the tool then reports why it can't use it.
 */
export async function localEntry(absolutePath: string): Promise<"entry"> {
  await lstat(absolutePath);
  return "entry";
}

/** Synchronous local lstat lookup for the preflight hook. */
export function findLocalEntrySync(candidates: readonly PathCandidate[]): {
  candidate: PathCandidate;
  missing: boolean;
} {
  for (const candidate of candidates) {
    try {
      lstatSync(candidate.absolutePath);
      return { candidate, missing: false };
    } catch (error) {
      if (!isAbsence(error)) return { candidate, missing: false };
    }
  }
  return { candidate: candidates[0]!, missing: true };
}

/** An access failure as `edit` and its preview report it: its code when it has one. */
export function accessErrorText(error: unknown): string {
  return error instanceof Error && "code" in error ? `Error code: ${error.code}` : String(error);
}
