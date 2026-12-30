/**
 * Edit tool override — the Edit Guard's single prompt surface.
 *
 * Registered under the built-in name `edit` (extension tools win over
 * built-ins by name). The model calls `edit` exactly as it always has; behind
 * that name it gets the full pipeline: argument repair (prepareArguments),
 * multi-pass fuzzy chain + anchor window + auto-expand (executor), stale-read
 * protection and path preflight (hooks), and loop-breaking (stormbreaker).
 *
 * Native parity kept where the UI/session depends on it:
 *   - schema descriptions verbatim (models are trained on them) + `replaceAll`
 *   - `description` / `promptSnippet` / `promptGuidelines` mirror native + `replaceAll`
 *   - success text "Successfully replaced N block(s) in path."
 *   - `details = { diff, patch, firstChangedLine }` via pi's own diff helpers
 *   - failures THROW (native convention) — with strictly richer content
 *     (closest candidate, near-miss previews, line positions)
 *   - abort checks between stages (native throwIfAborted parity)
 *   - `withFileMutationQueue` on the RESOLVED path (parallel-write safety)
 *   - stale-read registry injected via registerEditTool(pi, { registry }) —
 *     the executor self-refreshes after a successful write so read→edit→edit
 *     never self-blocks (no globalThis bridge).
 *
 * `renderCall`/`renderResult` are omitted on purpose: the built-in edit
 * renderer is inherited per slot.
 */

import { realpathSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  generateDiffString,
  generateUnifiedPatch,
  withFileMutationQueue,
  type EditToolDetails,
} from "@earendil-works/pi-coding-agent";
import type { Static } from "typebox";
import {
  executeFile,
  formatAlternatives,
  formatAmbiguousReason,
} from "../../edit/pipeline/execute.js";
import {
  accessErrorText,
  findExisting,
  localEntry,
  readCandidates,
  resolveToCwd,
  type PathCandidate,
} from "../../shared/paths.js";
import { generateEditDiff } from "../../shared/edit-diff.js";
import { saveUndo } from "../../history/store.js";
import {
  EDIT_SCHEMA,
  prepareEditArguments,
  repairLifecycle,
  type EditInput,
} from "../../repair/entry.js";
import { getConfig } from "../../config/settings.js";
import type { EditDiagnostic } from "../../edit/model.js";
import { getOutsideCwdAdvisory } from "../../guards/workspace/advisory.js";
import { formatRepairNotes } from "../../repair/lifecycle.js";
import { telemetry } from "../../telemetry.js";

/** Native `details` shape (UI/session contract) plus the additive guard block. */
export interface EditGuardToolDetails extends EditToolDetails {
  guard: {
    passNames: string[];
    repaired: string[];
    diagnostics: EditDiagnostic[];
    anchorUsed: boolean;
    durationMs: number;
    coherenceWarnings: string[];
    corruptionWarnings: string[];
    postWriteWarnings: string[];
    /** Semantic-placement advisories (token_overlap matches). */
    semanticWarnings: string[];
    /** Confusable-glyph advisories (lookalike codepoint gaps). */
    confusableWarnings: string[];
    /** Ambiguous-placement advisories (auto-expand guesses from N sites). */
    placementWarnings: string[];
    isPartial?: boolean;
    appliedCount?: number;
    failedCount?: number;
  };
}

// Native validateEditInput parity: the schema allows an empty edits array, so
// the tool rejects it explicitly with the same message native uses.
function validateEditInput(input: EditInput): void {
  if (!Array.isArray(input.edits) || input.edits.length === 0) {
    throw new Error("Edit tool input is invalid. edits must contain at least one replacement.");
  }
}

/**
 * Serialize the mutation across every spelling the path may name, like
 * upstream's withFileMutationQueues. Pi exports only the singular queue; we
 * dedupe by realpath and acquire in sorted order so nested singular locks
 * cannot self-deadlock on aliases and always match the queue key native
 * write/edit use.
 */
async function withCandidateMutationQueues<T>(
  candidates: readonly PathCandidate[],
  fn: () => Promise<T>,
): Promise<T> {
  const keys = new Set<string>();
  for (const candidate of candidates) {
    const absolute = resolvePath(candidate.absolutePath);
    let key = absolute;
    try {
      key = realpathSync(absolute);
    } catch {
      // Not created yet or not accessible: the lexical key is what pi's queue uses.
    }
    keys.add(key);
  }
  const ordered = [...keys].sort();
  const acquire = (index: number): Promise<T> =>
    index >= ordered.length
      ? fn()
      : withFileMutationQueue(ordered[index]!, () => acquire(index + 1));
  return acquire(0);
}

// Compact index list: consecutive runs collapse into edits[a-b], single
// indices stay edits[n]. Keeps multi-edit partial summaries short instead of
// repeating `edits[N],` for every applied block.
function formatEditIndexList(indices: number[]): string {
  const sorted = [...new Set(indices)].sort((a, b) => a - b);
  const parts: string[] = [];
  let i = 0;
  while (i < sorted.length) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j]! + 1) j++;
    parts.push(j > i ? `edits[${sorted[i]}-${sorted[j]}]` : `edits[${sorted[i]}]`);
    i = j + 1;
  }
  return parts.join(", ");
}

export interface EditToolOptions {
  /** Stale-read registry for post-write self-refresh (from the hook). */
  registry?: {
    selfRefresh(path: string, cwd?: string): void;
    getStaleWarning(path: string, oldTexts?: string[], cwd?: string): string | null;
  };
}

export function registerEditTool(pi: ExtensionAPI, options: EditToolOptions = {}): void {
  const cfg = getConfig();

  // Killswitch: when disabled, native edit remains untouched.
  if (!cfg.editOverrideEnabled) return;

  pi.registerTool({
    name: "edit",
    label: "edit",
    description:
      'Edit a single file using exact text replacement. "edits" is always an array of edit objects, even for a single edit. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits. Do not include large unchanged regions just to connect distant changes.',
    promptSnippet:
      "Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
    promptGuidelines: [
      "Use edit for targeted changes. Batch changes to one file in a single call.",
      "Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.",
      "For renames where the same text appears in multiple places, set replaceAll: true to replace every occurrence in the file.",
    ],
    parameters: EDIT_SCHEMA,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    // Native parity: the built-in edit renders its own framing ("self").
    // withBuiltInRenderers backfills renderCall/renderResult but NOT the
    // shell, so omitting this silently downgrades TUI framing to "default".
    renderShell: "self",
    prepareArguments: (args) => prepareEditArguments(args) as Static<typeof EDIT_SCHEMA>,
    async execute(
      toolCallId: string,
      params: EditInput,
      signal: AbortSignal | undefined,
      _onUpdate,
      ctx: ExtensionContext,
    ) {
      // Do not reject from an abort event listener: that would release the
      // mutation queue while an in-flight fs operation may still finish.
      // Checking signal.aborted after each await observes the same aborts
      // while keeping the queue locked (native throwIfAborted parity).
      const throwIfAborted = () => {
        if (signal?.aborted) throw new Error("Operation aborted");
      };
      throwIfAborted();

      validateEditInput(params);

      // Pull repair notes produced by prepareArguments (keyed on the
      // serialized repaired args; a miss just means no notes — never wrong).
      const feedback = repairLifecycle.correlate("edit", params, toolCallId);

      const { path, edits } = params;
      const candidates = readCandidates(path, ctx.cwd);
      let resolvedPath = candidates[0]?.absolutePath ?? resolveToCwd(path, ctx.cwd);
      let shown = path;
      let advisory: string | undefined;
      let preWriteDiff: { diff: string; patch: string; firstChangedLine?: number } | undefined;
      // Start envelope tracking. One envelope per edit CALL (not per edits[]
      // item) — the index field is reserved for future per-item tracking and
      // is currently a constant 0. The token keys this call's context, so an
      // overlapping call can never mis-attribute or clear it.
      const telemetryToken = telemetry.beginEdit(path, 0);

      let envelopeData:
        | {
            passNames: string[];
            editsApplied: number;
            anchorUsed: boolean;
            corruptionWarnings: string[];
            coherenceWarnings: string[];
            postWriteWarnings: string[];
            semanticWarnings?: string[];
            confusableWarnings?: string[];
            closestCandidate?: { similarity: number; lineRange?: { start: number; end: number } };
            isPartial: boolean;
            appliedCount?: number;
            failedCount?: number;
            repairNotes?: string[];
          }
        | undefined;

      try {
        return await withCandidateMutationQueues(candidates, async () => {
          throwIfAborted();

          // Resolve alternate spellings (Unicode-space fallbacks on Linux)
          // inside the mutation queue so a concurrent write cannot swap the
          // file between lookup and execution. Only ENOENT moves on to the
          // next spelling; other lstat failures fail on that spelling.
          const lookup = await findExisting(candidates, localEntry, signal);
          throwIfAborted();
          if (lookup.kind === "failed") {
            throw new Error(
              `Could not edit file: ${lookup.candidate.spelling}. ${accessErrorText(lookup.error)}.`,
            );
          }
          shown = lookup.candidate.spelling;
          resolvedPath = lookup.candidate.absolutePath;

          advisory = await getOutsideCwdAdvisory(ctx, {
            toolName: "edit",
            absolutePath: resolvedPath,
          });

          // Sample staleness BEFORE execution: a successful write refreshes
          // the registry (self-heal), so asking afterwards would miss real
          // drift and only ever see our own write noise (mined 2026-08-18,
          // commit.md advisory-on-clean-edit). Raw path — the same key the
          // tool_call hook recorded. oldTexts gate the surface: a verbatim-
          // applicable splice proceeds silently (formatter drift elsewhere
          // is not this edit's problem); the advisory fires only when drift
          // plausibly affects the search texts. ctx.cwd is threaded per call
          // so resolution never depends on the registry's shared baseDir
          // anchor (concurrent lanes would otherwise mis-key each other).
          const staleWarning = options.registry?.getStaleWarning?.(
            path,
            edits
              .map((e) => (typeof e?.oldText === "string" ? e.oldText : ""))
              .filter((t) => t.length > 0),
            ctx.cwd,
          );

          const result = await executeFile(shown, edits, {
            cwd: ctx.cwd,
            // Arrow wrapper (not a bare method reference): the registry
            // method needs its receiver, and executeFile invokes the
            // callback unbound — a bare reference silently never refreshed.
            selfRefresh: (p: string) => options.registry?.selfRefresh(p, ctx.cwd),
            coherenceCheckEnabled: getConfig().coherenceCheckEnabled,
            // Native parity (1.5.2 #8544): build diff/patch BEFORE writing,
            // so a diff failure can never leave the file already changed.
            beforeWrite: ({ path: displayPath, baseContent, newContent, replacements }) => {
              if (replacements) {
                preWriteDiff = generateEditDiff(displayPath, baseContent, newContent, replacements);
                return;
              }
              const computed = generateDiffString(baseContent, newContent);
              preWriteDiff = {
                diff: computed.diff,
                patch: generateUnifiedPatch(displayPath, baseContent, newContent),
                firstChangedLine: computed.firstChangedLine,
              };
            },
          });

          // Capture envelope data for both success and error paths
          const diag = (result.details as { diagnostics?: EditDiagnostic[] })?.diagnostics ?? [];
          const anchorUsed = diag.some((d) => d.match?.anchorUsed === true);
          envelopeData = {
            passNames: [...new Set((result.details as { passNames?: string[] })?.passNames ?? [])],
            editsApplied:
              (result.details as { appliedCount?: number })?.appliedCount ??
              (result.isError ? 0 : edits.length),
            anchorUsed,
            corruptionWarnings:
              (result.details as { corruptionWarnings?: string[] })?.corruptionWarnings ?? [],
            coherenceWarnings:
              (result.details as { coherenceWarnings?: string[] })?.coherenceWarnings ?? [],
            postWriteWarnings:
              (result.details as { postWriteWarnings?: string[] })?.postWriteWarnings ?? [],
            semanticWarnings:
              (result.details as { semanticWarnings?: string[] })?.semanticWarnings ?? [],
            confusableWarnings:
              (result.details as { confusableWarnings?: string[] })?.confusableWarnings ?? [],
            closestCandidate: (
              result.details as {
                closestCandidate?: {
                  similarity: number;
                  lineRange?: { start: number; end: number };
                };
              }
            ).closestCandidate,
            isPartial: (result.details as { isPartial?: boolean })?.isPartial ?? false,
            appliedCount: (result.details as { appliedCount?: number })?.appliedCount,
            failedCount: (result.details as { failedCount?: number })?.failedCount,
            repairNotes: feedback?.notes ?? [],
          };

          if (result.isError) {
            // Emit envelope for failed edits (captures closest candidates, etc.)
            // Through the recorder: GuardStats counters + ring buffer + the
            // pending batch (written at the next lifecycle checkpoint).
            const envelope = telemetry.endEdit({ token: telemetryToken, ...envelopeData });
            if (envelope) {
              telemetry.record(envelope);
            }

            // Native throw convention — the content already carries the enriched
            // message (closest candidate, near-miss previews, line positions).
            const text = result.content
              .filter((c) => c.type === "text")
              .map((c) => c.text ?? "")
              .join("\n");
            const notes = formatRepairNotes(feedback?.notes ?? []);
            repairLifecycle.take(toolCallId);
            throw new Error([text, notes, advisory].filter(Boolean).join("\n") || "Edit failed.");
          }

          // Consume repair lifecycle state on success so it doesn't leak
          // into subsequent edits or persist until session shutdown.
          repairLifecycle.take(toolCallId);

          const isPartial = (result.details as { isPartial?: boolean }).isPartial === true;

          // Native details shape: diff/patch/firstChangedLine over the
          // LF-normalized pre/post content (same inputs native uses).
          const {
            baseContent,
            newContent,
            bom,
            originalEnding,
            coherenceWarnings,
            corruptionWarnings,
            postWriteWarnings,
            semanticWarnings,
            confusableWarnings,
            placementWarnings,
          } = result.details as {
            baseContent: string;
            newContent: string;
            bom: string;
            originalEnding: "\n" | "\r\n";
            coherenceWarnings: string[];
            corruptionWarnings?: string[];
            postWriteWarnings?: string[];
            semanticWarnings?: string[];
            confusableWarnings?: string[];
            placementWarnings?: string[];
          };

          // Capture undo before returning — only when the edit actually changed
          // something. Noop edits waste undo slots.
          if (getConfig().undoEnabled && baseContent !== newContent) {
            const detailsAny = result.details as Record<string, unknown> | undefined;
            const undo = await saveUndo(
              resolvedPath,
              {
                content: baseContent,
                bom: bom ?? "",
                originalEnding: originalEnding ?? "\n",
                resultContent: newContent,
                rawContent: detailsAny?.rawContent as string | undefined,
                rawResult: detailsAny?.rawResult as string | undefined,
                encoding: detailsAny?.encoding as "utf-8" | "latin1",
                sessionId: ctx.sessionManager.getSessionId(),
                project: ctx.cwd,
              },
              undefined,
              { maxBytes: getConfig().undoMaxBytes },
            );

            if (!undo.persisted) {
              throw new Error(
                `[E_UNDO_UNAVAILABLE] Cannot persist undo history for ${shown}. The edit was applied, but undo is unavailable. Retry, or disable undo if the store cannot be recovered.`,
              );
            }
          }

          throwIfAborted();

          const fallbackDiff = preWriteDiff
            ? undefined
            : {
                ...generateDiffString(baseContent, newContent),
                patch: generateUnifiedPatch(shown, baseContent, newContent),
              };
          const diffData = preWriteDiff ?? fallbackDiff!;
          const diffResult = { diff: diffData.diff, firstChangedLine: diffData.firstChangedLine };
          const patch = diffData.patch;

          // Coherence warnings are computed inside the executor (the final
          // pipeline step). Surfaced in result text, details.guard, and the
          // edit.applied telemetry event below.

          const passNames = [...new Set(result.details?.passNames as string[])];
          const diagnostics = (result.details?.diagnostics as EditDiagnostic[] | undefined) ?? [];

          const detailsAny = result.details as Record<string, unknown> | undefined;
          const partialAppliedCount = (detailsAny?.appliedCount as number | undefined) ?? 0;
          const partialEditsApplied = (detailsAny?.editsApplied as number[] | undefined) ?? [];
          const partialDiagnostics =
            (detailsAny?.diagnostics as EditDiagnostic[] | undefined) ?? [];

          const partialLines: string[] = [
            `[PARTIAL APPLY] Applied ${partialAppliedCount} of ${edits.length} edits in ${shown}.`,
          ];
          const failedDiagnostics = partialDiagnostics.filter((d) => d.status !== "applied");
          if (failedDiagnostics.length > 0) {
            partialLines.push("Failures:");
            for (const diag of failedDiagnostics) {
              const reason = formatAmbiguousReason(diag, shown);
              partialLines.push(`  edits[${diag.index}]: ${reason}`);
              // Surface compact alternatives for ambiguous failures so the
              // model can disambiguate without re-querying.
              if (
                diag.status === "ambiguous" &&
                diag.alternatives &&
                diag.alternatives.length > 0
              ) {
                const formatted = formatAlternatives(diag.alternatives, 2, 4);
                if (formatted) {
                  partialLines.push(formatted.trim());
                }
              }
            }
          }
          if (partialEditsApplied.length > 0) {
            // Index LIST, not a count: bare "Applied edits: 0" collided with
            // the "Applied N of M" header and read as zero-applied (mined
            // pr-stack-session 2026-08-25). edits[N] vocabulary matches the
            // Failures lines so models see one consistent addressing scheme.
            partialLines.push(`Applied edit indices: ${formatEditIndexList(partialEditsApplied)}`);
          }

          const parts: string[] = [
            isPartial
              ? partialLines.join("\n")
              : `Successfully replaced ${edits.length} block(s) in ${shown}.`,
          ];
          const noteBlock = formatRepairNotes(feedback?.notes ?? []);
          if (noteBlock) {
            parts.push(noteBlock);
          }
          if (!isPartial) {
            parts.push(`Applied: ${edits.length} | Failed: 0 | Skipped: 0`);
          }
          const warnings: string[] = [];
          for (const warning of coherenceWarnings) {
            const stripped = warning.replace(/^Warning:\s*/, "");
            const lineMatch = stripped.match(/^Line (\d+) has (.*)\.$/);
            if (lineMatch) {
              warnings.push(`- Line ${lineMatch[1]}: ${lineMatch[2]}`);
            } else {
              warnings.push(`- ${stripped.replace(/\.$/, "")}`);
            }
          }
          for (const warning of corruptionWarnings ?? []) {
            warnings.push(`- ${warning.replace(/\.$/, "")}`);
          }
          for (const warning of postWriteWarnings ?? []) {
            warnings.push(`- ${warning.replace(/\.$/, "")}`);
          }
          for (const warning of semanticWarnings ?? []) {
            warnings.push(`- ${warning.replace(/\.$/, "")}`);
          }
          for (const warning of confusableWarnings ?? []) {
            warnings.push(`- ${warning.replace(/\.$/, "")}`);
          }
          for (const warning of placementWarnings ?? []) {
            warnings.push(`- ${warning.replace(/\.$/, "")}`);
          }
          if (staleWarning) {
            warnings.push(`- ${staleWarning}`);
          }
          if (warnings.length > 0) {
            parts.push("[WARNINGS]");
            parts.push(...warnings);
            if (getConfig().warningsEnabled) {
              try {
                ctx.ui.notify(`Edit warnings for ${shown}:\n${warnings.join("\n")}`, "warning");
              } catch {
                // notify is best-effort; never break tool execution from UI surfacing
              }
            }
          }

          if (advisory) {
            parts.push(advisory);
          }

          // Emit envelope for successful edits (before return)
          const envelope = telemetry.endEdit({ token: telemetryToken, ...envelopeData });
          if (envelope) {
            telemetry.record(envelope);
          }

          return {
            content: [{ type: "text", text: parts.join("\n") }],
            details: {
              diff: diffResult.diff,
              patch,
              firstChangedLine: diffResult.firstChangedLine,
              guard: {
                passNames,
                repaired: feedback?.notes ?? [],
                diagnostics,
                anchorUsed,
                durationMs: (result.details?.durationMs as number | undefined) ?? 0,
                coherenceWarnings,
                corruptionWarnings: corruptionWarnings ?? [],
                postWriteWarnings: postWriteWarnings ?? [],
                semanticWarnings: semanticWarnings ?? [],
                confusableWarnings: confusableWarnings ?? [],
                placementWarnings: placementWarnings ?? [],
                isPartial,
                appliedCount: (result.details as { appliedCount?: number }).appliedCount,
                failedCount: (result.details as { failedCount?: number }).failedCount,
              },
            } satisfies EditGuardToolDetails,
          };
        });
      } finally {
        // Emit the envelope on abort — ensures the audit trail never loses
        // an edit call's telemetry even when stormbreaker breaks the loop.
        if (envelopeData) {
          const envelope = telemetry.endEdit({ token: telemetryToken, ...envelopeData });
          if (envelope) {
            telemetry.record(envelope);
          }
        } else {
          // Aborted before execution produced data (e.g. mid-queue cancel):
          // endEdit never ran, so drop THIS call's context explicitly or
          // it lingers until the session ends (keyed by token — a concurrent
          // call's context is untouched).
          telemetry.clearEditContext(telemetryToken);
        }
      }
    },
  });
}
