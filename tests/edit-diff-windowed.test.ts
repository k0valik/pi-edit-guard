import { describe, it, expect } from "vitest";
import { applyPatch } from "diff";
import { generateEditDiff } from "../src/shared/edit-diff.js";

describe("generateEditDiff — windowed edit diff (upstream 1.12 parity)", () => {
  it("keeps large-file diffs small and round-trips the patch", () => {
    const lines = Array.from({ length: 600 }, (_, i) => `line ${i + 1}`);
    const baseContent = `${lines.join("\n")}\n`;
    const oldText = "line 300";
    const matchIndex = baseContent.indexOf(oldText);
    const replacement = {
      matchIndex,
      matchLength: oldText.length,
      newText: "CHANGED 300",
    };
    const newContent =
      baseContent.slice(0, replacement.matchIndex) +
      replacement.newText +
      baseContent.slice(replacement.matchIndex + replacement.matchLength);

    const result = generateEditDiff("large.txt", baseContent, newContent, [replacement]);

    expect(result.diff).toContain("CHANGED 300");
    expect(result.diff).toContain("...");
    expect(result.firstChangedLine).toBe(300);
    expect(result.diff.split("\n").length).toBeLessThan(100);
    expect(applyPatch(baseContent, result.patch)).toBe(newContent);
  });
});
