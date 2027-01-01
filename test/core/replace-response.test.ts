import { describe, expect, it } from "vitest";
import { buildBatchResult, type BatchSection } from "../../src/edit-response.js";

function section(overrides: Partial<BatchSection> = {}): BatchSection {
  return {
    path: "test.txt",
    originalNormalized: "alpha\nbeta\n",
    result: "alpha\nBETA\n",
    originalHashes: ["AAA", "BBB"],
    resultHashes: ["AAA", "CCC"],
    warnings: undefined,
    driftNotice: undefined,
    appliedCount: 1,
    noopCount: 0,
    totalAddedLines: 1,
    totalRemovedLines: 1,
    ...overrides,
  };
}

function noopSection(overrides: Partial<BatchSection> = {}): BatchSection {
  return section({
    result: "alpha\nbeta\n",
    resultHashes: ["AAA", "BBB"],
    appliedCount: 0,
    noopCount: 1,
    totalAddedLines: 0,
    totalRemovedLines: 0,
    ...overrides,
  });
}

describe("buildBatchResult — all-noop arm", () => {
  it("returns noop result with classification and metrics", () => {
    const result = buildBatchResult([noopSection()]);
    expect(result.content[0]!.text).toContain(
      "No changes made. All 1 edit(s) in the batch produced identical content.",
    );
    expect(result.content[0]!.text).toContain("Classification: noop");
    expect(result.details.classification).toBe("noop");
    expect(result.details.metrics!.edits_attempted).toBe(1);
    expect(result.details.metrics!.edits_noop).toBe(1);
  });

  it("marks the dry-run noop arm as hypothetical", () => {
    const result = buildBatchResult([noopSection()], true);
    expect(result.content[0]!.text).toContain("[DRY RUN] No changes would be made.");
    expect(result.details.classification).toBe("noop");
    expect(result.details.dryRun).toBe(true);
  });

  it("includes warnings when provided", () => {
    const result = buildBatchResult([noopSection({ warnings: ["Warning 1"] })]);
    expect(result.details.metrics!.warnings).toBe(1);
    expect(result.details.warnings).toEqual(["Warning 1"]);
    expect(result.content[0]!.text).toContain("Warning 1");
  });
});

describe("buildBatchResult — applied arm", () => {
  it("renders the summary and the fenced diff card", () => {
    const result = buildBatchResult([section()]);
    const text = result.content[0]!.text;
    expect(text).toContain("Successfully edited 1 file(s)");
    expect(text).toContain("```diff");
    expect(text).toContain("--- test.txt ---");
    expect(result.details.diff).toContain("--- test.txt ---");
  });

  it("appends a warnings block after the summary", () => {
    const result = buildBatchResult([section({ warnings: ["W1", "W2"] })]);
    expect(result.content[0]!.text).toContain("\n\nW1\nW2");
    expect(result.details.warnings).toEqual(["W1", "W2"]);
  });

  it("keeps the drift notice in details, never in model content", () => {
    const result = buildBatchResult([section({ driftNotice: "drift: ..." })]);
    expect(result.details.driftNotice).toBe("drift: ...");
    expect(result.content[0]!.text).not.toContain("drift: ...");
  });

  it("ignores an empty warnings array", () => {
    const result = buildBatchResult([section({ warnings: [] })]);
    expect("warnings" in result.details).toBe(false);
  });
});
