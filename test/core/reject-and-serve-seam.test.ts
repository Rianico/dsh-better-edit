import { describe, expect, it, beforeAll } from "vitest";
import { ServedRejectionError } from "../../src/hashline/served-evidence.js";
import { buildBatchResult, type BatchSection } from "../../src/edit-response.js";
import { applyEdit, lineHashesPure, type HEdit } from "../../src/hashline/index.js";
import { initHasher } from "../../src/hashline/hash-assign.js";

beforeAll(async () => {
  await initHasher();
});

describe("applyEdit — stale range beats would-empty", () => {
  it("rejects E_STALE_RANGE before E_EMPTY_RANGE when both apply", () => {
    const content = "aaa\nbbb\nccc";
    const hashes = lineHashesPure(content);
    const served = [hashes[0]!, "S1", hashes[2]!];
    let error: unknown;
    try {
      applyEdit(
        content,
        {
          hash_bounds: [{ hash: hashes[0]! }, { hash: hashes[2]! }],
          content_lines: [],
        },
        undefined,
        hashes,
        "a.ts",
        served,
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ServedRejectionError);
    expect((error as ServedRejectionError).code).toBe("E_STALE_RANGE");
  });
});
describe("buildBatchResult — serve seam", () => {
  const appliedSection: BatchSection = {
    path: "a.ts",
    originalNormalized: "alpha\nbeta\n",
    result: "alpha\nBETA\n",
    originalHashes: ["AAA", "BBB"],
    resultHashes: ["AAA", "CCC"],
    warnings: ["W1"],
    driftNotice: "drift: 1 line(s) changed outside the range:",
    appliedCount: 1,
    noopCount: 0,
    totalAddedLines: 1,
    totalRemovedLines: 1,
  };

  it("assembles summary, warnings and diff card and returns served rows in details", () => {
    const result = buildBatchResult([appliedSection]);
    const text = result.content[0]!.text;
    expect(text).toContain("Successfully edited 1 file(s)");
    expect(text).toContain("\n\nW1");
    expect(text).not.toContain("drift: 1 line(s) changed outside the range:");
    expect(result.details.driftNotice).toBe("drift: 1 line(s) changed outside the range:");
    expect(result.details.servedRows).toEqual([
      { position: 0, hash: "AAA" },
      { position: 1, hash: "CCC" },
    ]);
  });

  it("omits served rows for an all-noop batch", () => {
    const result = buildBatchResult([
      {
        ...appliedSection,
        result: appliedSection.originalNormalized,
        resultHashes: appliedSection.originalHashes,
        appliedCount: 0,
        noopCount: 1,
        totalAddedLines: 0,
        totalRemovedLines: 0,
      },
    ]);
    expect(result.details.servedRows).toBeUndefined();
    expect(result.content[0]!.text).toContain("Classification: noop");
  });
});

describe("applyEdit — resolved range geometry", () => {
  it("returns startLine, endLine, boundary hashes, and delta as one value", () => {
    const content = "aaa\nbbb\nccc";
    const hashes = lineHashesPure(content);
    const edit: HEdit = {
      hash_bounds: [{ hash: hashes[1]! }, { hash: hashes[1]! }],
      content_lines: ["BBB", "B2"],
    };
    const result = applyEdit(content, edit);
    expect(result.range).toEqual({
      startLine: 2,
      endLine: 2,
      startHash: hashes[1]!,
      endHash: hashes[1]!,
      delta: 1,
    });
  });

  it("reports zero delta for a noop and negative delta for a deletion", () => {
    const content = "aaa\nbbb\nccc";
    const hashes = lineHashesPure(content);
    const noop = applyEdit(content, {
      hash_bounds: [{ hash: hashes[1]! }, { hash: hashes[1]! }],
      content_lines: ["bbb"],
    });
    expect(noop.range.delta).toBe(0);
    const deleted = applyEdit(content, {
      hash_bounds: [{ hash: hashes[1]! }, { hash: hashes[1]! }],
      content_lines: [],
    });
    expect(deleted.range.delta).toBe(-1);
  });
});
