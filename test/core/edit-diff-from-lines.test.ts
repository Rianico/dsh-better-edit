import { beforeAll, describe, expect, it } from "vitest";
import { genDiff, genDiffFromLines, type GenDiffFromLinesInput } from "../../src/edit-diff.js";
import { lineHashesPure, initHasher } from "../../src/hashline/index.js";
import { visLines } from "../../src/utils.js";

beforeAll(async () => {
  await initHasher();
});

function fromLines(
  oldContent: string,
  newContent: string,
  contextLines: number,
  newHashes?: string[],
  oldHashes?: string[],
  served?: readonly (string | null)[],
  dryRun?: boolean,
) {
  const input: GenDiffFromLinesInput = {
    oldContent,
    newContent,
    oldLines: visLines(oldContent),
    newLines: visLines(newContent),
    contextLines,
    ...(newHashes === undefined ? {} : { newContentHashes: newHashes }),
    ...(oldHashes === undefined ? {} : { oldContentHashes: oldHashes }),
    ...(served === undefined ? {} : { served }),
    ...(dryRun === undefined ? {} : { dryRun }),
  };
  return genDiffFromLines(input);
}

describe("genDiffFromLines parity (#463c)", () => {
  it("matches genDiff across edits, contexts, anchors, served mirrors and dry runs", () => {
    const cases: Array<[string, string, number]> = [
      ["", "", 2],
      ["", "a\n", 2],
      ["a\n", "", 2],
      ["a\nb\nc\n", "a\nX\nc\n", 1],
      ["a\nb\nc\n", "a\nb\nc\nd\n", 2],
      ["a\nb\nc\nd\n", "a\nd\n", 0],
      ["a\nb\nc\nd\n", "a\nd\n", 4],
      ["a\nb\nc\nd\ne\nf\n", "a\nb\nX\ne\nf\n", 1],
      ["dup\ndup\nx\n", "x\ndup\ndup\n", 2],
      ["a\nb\n", "a\nb\n", 2],
    ];
    for (const [oldContent, newContent, context] of cases) {
      const oldHashes = oldContent === "" ? [] : lineHashesPure(oldContent);
      const newHashes = newContent === "" ? [] : lineHashesPure(newContent);
      const served: Array<string | null> = oldHashes.map((_, index) =>
        index === 0 ? null : oldHashes[index]!,
      );
      for (const [hashes, servedMirror, dryRun] of [
        [undefined, undefined, undefined],
        [[newHashes, oldHashes], undefined, undefined],
        [[newHashes, oldHashes], served, undefined],
        [[newHashes, oldHashes], served, true],
      ] as const) {
        const expectedDiff = genDiff(
          oldContent,
          newContent,
          context,
          hashes?.[0],
          hashes?.[1],
          servedMirror,
          dryRun,
        );
        const actual = fromLines(
          oldContent,
          newContent,
          context,
          hashes?.[0],
          hashes?.[1],
          servedMirror,
          dryRun,
        );
        expect(actual, JSON.stringify({ oldContent, newContent, context })).toEqual(expectedDiff);
      }
    }
  });

  it("preserves the removed-diff cap and rows projection on a large removal", () => {
    const oldContent = `${Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n")}\n`;
    const newContent = "kept\n";
    const oldHashes = lineHashesPure(oldContent);
    const newHashes = lineHashesPure(newContent);
    const result = fromLines(oldContent, newContent, 1, newHashes, oldHashes);
    expect(result).toEqual(genDiff(oldContent, newContent, 1, newHashes, oldHashes));
    expect(result.diff).toContain("lines deleted");
    expect(result.rows).toEqual(genDiff(oldContent, newContent, 1, newHashes, oldHashes).rows);
    expect(result.removedLineCount).toBe(20);
  });

  it("falls back to the content split when supplied lines do not cover the content", () => {
    const oldContent = "a\nb\n";
    const newContent = "a\nX\n";
    const expected = genDiff(oldContent, newContent, 1);
    const actual = genDiffFromLines({
      oldContent,
      newContent,
      oldLines: ["wrong"],
      newLines: [],
      contextLines: 1,
    });
    expect(actual).toEqual(expected);
  });
});
