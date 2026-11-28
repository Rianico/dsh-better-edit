import { describe, expect, it } from "vitest";

import { ERROR_REGISTRY } from "../../src/domain-errors.js";
import { applyEdit, resEdit } from "../../src/hashline/anchor-pipeline.js";
import { lineHashesPure } from "../../src/hashline/hash-assign.js";

import { type LeaseSpanSource, verifyServedRange } from "../../src/hashline/index.js";

/** Count non-overlapping matches of `needle` — e.g. how often one anchor is named. */
function countMatches(haystack: string, needle: RegExp): number {
  return [...haystack.matchAll(new RegExp(needle.source, "g"))].length;
}

/**
 * Numeric-anchor diagnosis (B, upstream 33ccb0d): an all-digit anchor is
 * shape evidence that steers away from line numbers.
 *
 * T4 (CP1-r3) deleted the declaration-only `E_UNKNOWN_ANCHOR`; FU-4 re-introduced it
 * WITH its producer (the never-served anchor refusals in `served-evidence.ts`), exactly
 * as this file's own rule demanded ("a future absorb that ports its upstream producer
 * must reintroduce it WITH the producer"). The `E_STALE_ANCHOR` not_found headline still
 * carries the note, pinned end-to-end below.
 */
describe("numeric-anchor diagnosis", () => {
  it("the numeric note survives E_UNKNOWN_ANCHOR's FU-4 re-introduction with its producer", () => {
    expect("E_UNKNOWN_ANCHOR" in ERROR_REGISTRY).toBe(true);

    const content = "alpha\nbeta\n";
    const hashes = lineHashesPure(content);
    const edit = resEdit({ anchor_from: "8333", anchor_to: "8333", replace_with: "x" });
    let message = "";
    try {
      applyEdit(content, edit, undefined, hashes, "a.py", [], undefined, undefined, undefined);
    } catch (error) {
      message = String((error as Error).message);
    }
    expect(message).toMatch(/\[TO MODEL\] \[E_STALE_ANCHOR\]/);
    expect(message).toBe(
      `[TO MODEL] [E_STALE_ANCHOR] 1 stale anchor in a.py: "8333". Re-read for fresh anchors. ` +
        `Note: anchor "8333" consists only of digits and resembles a line number. ` +
        `Edit anchors are 4-character alphanumeric content hashes (e.g. "aB3c") served by the read tool, not line numbers.`,
    );
    expect(message).toContain('4-character alphanumeric content hashes (e.g. "aB3c")');
  });

  it("a non-numeric anchor used as both bounds is one stale anchor, named once", () => {
    const content = "alpha\nbeta\n";
    const hashes = lineHashesPure(content);
    const edit = resEdit({ anchor_from: "ZZZZ", anchor_to: "ZZZZ", replace_with: "x" });
    let message = "";
    try {
      applyEdit(content, edit, undefined, hashes, "a.py", [], undefined, undefined, undefined);
    } catch (error) {
      message = String((error as Error).message);
    }
    expect(message).toBe(
      '[TO MODEL] [E_STALE_ANCHOR] 1 stale anchor in a.py: "ZZZZ". Re-read for fresh anchors.',
    );
    expect(countMatches(message, /"ZZZZ"/)).toBe(1);
    expect(message).not.toContain("2 stale anchors");
  });

  it("the lease path names a duplicate bound once (E_UNKNOWN_ANCHOR)", () => {
    const content = "alpha\nbeta\n";
    const hashes = lineHashesPure(content);
    const bound = hashes[0]!;
    const unleased: LeaseSpanSource = {
      leaseFor: () => undefined,
      rebasedLineOf: () => undefined,
      anchorHomes: () => [],
    };
    let message = "";
    try {
      verifyServedRange({
        served: [hashes[0]!, hashes[1]!],
        startHash: bound,
        endHash: bound,
        startLine: 1,
        endLine: 1,
        fileHashes: [...hashes],
        fileLines: ["alpha", "beta"],
        filePath: "a.py",
        leaseSource: unleased,
      });
    } catch (error) {
      message = String((error as Error).message);
    }
    expect(message).toBe(
      `[TO MODEL] [E_UNKNOWN_ANCHOR] a.py has not served the anchor "${bound}"; nothing was written.`,
    );
    expect(countMatches(message, new RegExp(`"${bound}"`))).toBe(1);
  });

  it("a single numeric anchor among non-numeric ones keeps the singular wording", () => {
    const content = "alpha\nbeta\n";
    const hashes = lineHashesPure(content);
    const edit = resEdit({ anchor_from: "8333", anchor_to: "ZZZZ", replace_with: "x" });
    let message = "";
    try {
      applyEdit(content, edit, undefined, hashes, "a.py", [], undefined, undefined, undefined);
    } catch (error) {
      message = String((error as Error).message);
    }
    expect(message).toContain(
      '2 stale anchors in a.py: "8333", "ZZZZ". Re-read for fresh anchors.',
    );
    expect(message).toContain('Note: anchor "8333" consists only of digits');
    expect(message).toContain("resembles a line number");
    expect(message).not.toContain('"ZZZZ" consists');
  });

  it("E_STALE_ANCHOR without numeric anchors renders no note", () => {
    const content = "alpha\nbeta\n";
    const hashes = lineHashesPure(content);
    const edit = resEdit({ anchor_from: "ZZZZ", anchor_to: "ZZZZ", replace_with: "x" });
    let message = "";
    try {
      applyEdit(content, edit, undefined, hashes, "a.py", [], undefined, undefined, undefined);
    } catch (error) {
      message = String((error as Error).message);
    }
    expect(message).toMatch(/\[TO MODEL\] \[E_STALE_ANCHOR\]/);
    expect(message).not.toContain("Note:");
  });
});
