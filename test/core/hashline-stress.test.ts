import { describe, expect, it } from "vitest";
import { lineHashes, lineHashesPure, HASH_SPACE } from "../../src/hashline/index.js";
import { useTestHome } from "../support/fixtures.js";
import { soakCount } from "../support/soak.js";

const home = useTestHome();

const BIG = soakCount(10_000, 2_000);
const UNIQUE = soakCount(50_000, 10_000);
const PURE_100K = soakCount(100_000, 20_000);
const BRACES = soakCount(20_000, 4_000);
const STORE_DUP = soakCount(1_000, 200);
const PREFIX = soakCount(1_000, 200);
const HALF = soakCount(5_000, 1_000);
const REINSERT = soakCount(3_000, 600);
const COLLISION = soakCount(200_000, 40_000);

describe("large file stress tests — store path", () => {
  it(`handles ${BIG} identical lines via store with unique hashes`, async () => {
    const line = "}";
    const content = Array.from({ length: BIG }, () => line).join("\n");
    const start = performance.now();
    const hashes = await lineHashes(content, home.testPath);
    const elapsed = performance.now() - start;

    expect(hashes).toHaveLength(BIG);
    const unique = new Set(hashes);
    expect(unique.size).toBe(BIG);
    expect(elapsed).toBeLessThan(60_000);
  }, 120_000);

  it(`handles ${UNIQUE} unique lines via store without timeout`, async () => {
    const content = Array.from({ length: UNIQUE }, (_, i) => `line${i}`).join("\n");
    const start = performance.now();
    const hashes = await lineHashes(content, home.testPath);
    const elapsed = performance.now() - start;

    expect(hashes).toHaveLength(UNIQUE);
    const unique = new Set(hashes);
    expect(unique.size).toBe(UNIQUE);
    expect(elapsed).toBeLessThan(60_000);
  }, 120_000);

  it("cache hit returns identical hashes for repeated content", async () => {
    const content = Array.from({ length: BIG }, (_, i) => `line${i}`).join("\n");
    const first = await lineHashes(content, home.testPath);
    const second = await lineHashes(content, home.testPath);
    expect(second).toEqual(first);
  }, 60_000);

  it(`preserves hashes for unchanged lines in a ${BIG}-line file after small edit`, async () => {
    const oldContent = Array.from({ length: BIG }, (_, i) => `line${i}`).join("\n");
    const oldHashes = await lineHashes(oldContent, home.testPath);

    const lines = oldContent.split("\n");
    const mid = Math.floor(BIG / 2);
    lines[mid] = "MODIFIED";
    const newContent = lines.join("\n");

    const result = await lineHashes(newContent, home.testPath, {
      content: oldContent,
      hashes: oldHashes,
    });

    expect(result).toHaveLength(BIG);
    expect(result[0]).toBe(oldHashes[0]);
    expect(result[mid - 1]).toBe(oldHashes[mid - 1]);
    expect(result[mid + 1]).toBe(oldHashes[mid + 1]);
    expect(result[mid]).not.toBe(oldHashes[mid]);
  }, 120_000);

  it(`preserves hashes when prepending ${PREFIX} lines to a ${BIG}-line file`, async () => {
    const oldContent = Array.from({ length: BIG }, (_, i) => `line${i}`).join("\n");
    const oldHashes = await lineHashes(oldContent, home.testPath);

    const prefix = Array.from({ length: PREFIX }, (_, i) => `new${i}`).join("\n");
    const newContent = prefix + "\n" + oldContent;

    const result = await lineHashes(newContent, home.testPath, {
      content: oldContent,
      hashes: oldHashes,
    });

    expect(result).toHaveLength(BIG + PREFIX);
    for (let i = 0; i < BIG; i++) {
      expect(result[i + PREFIX]).toBe(oldHashes[i]);
    }
  }, 120_000);

  it(`preserves hashes when appending ${PREFIX} lines to a ${BIG}-line file`, async () => {
    const oldContent = Array.from({ length: BIG }, (_, i) => `line${i}`).join("\n");
    const oldHashes = await lineHashes(oldContent, home.testPath);

    const suffix = Array.from({ length: PREFIX }, (_, i) => `new${i}`).join("\n");
    const newContent = oldContent + "\n" + suffix;

    const result = await lineHashes(newContent, home.testPath, {
      content: oldContent,
      hashes: oldHashes,
    });

    expect(result).toHaveLength(BIG + PREFIX);
    for (let i = 0; i < BIG; i++) {
      expect(result[i]).toBe(oldHashes[i]);
    }
  }, 120_000);
});

describe("large file stress tests — pure path (no store)", () => {
  it(`handles ${PURE_100K} unique lines without timeout`, () => {
    const content = Array.from({ length: PURE_100K }, (_, i) => `line${i}`).join("\n");
    const start = performance.now();
    const hashes = lineHashesPure(content);
    const elapsed = performance.now() - start;

    expect(hashes).toHaveLength(PURE_100K);
    const unique = new Set(hashes);
    expect(unique.size).toBe(PURE_100K);
    expect(elapsed).toBeLessThan(60_000);
  }, 120_000);

  it(`handles ${BRACES} identical closing braces`, () => {
    const content = Array.from({ length: BRACES }, () => "}").join("\n");
    const start = performance.now();
    const hashes = lineHashesPure(content);
    const elapsed = performance.now() - start;

    expect(hashes).toHaveLength(BRACES);
    const unique = new Set(hashes);
    expect(unique.size).toBe(BRACES);
    expect(elapsed).toBeLessThan(60_000);
  }, 120_000);
});

describe("hash collision stress tests", () => {
  it(`assigns unique hashes to ${STORE_DUP} identical lines via store`, async () => {
    const content = Array.from({ length: STORE_DUP }, () => "same").join("\n");
    const hashes = await lineHashes(content, home.testPath);
    const unique = new Set(hashes);
    expect(unique.size).toBe(STORE_DUP);
  }, 60_000);

  it(`assigns unique hashes to ${BIG} identical lines (pure)`, () => {
    const content = Array.from({ length: BIG }, () => "same").join("\n");
    const hashes = lineHashesPure(content);
    const unique = new Set(hashes);
    expect(unique.size).toBe(BIG);
  }, 60_000);

  it(`correctly maps hashes for ${BIG} identical lines with selective removal`, async () => {
    const oldContent = Array.from({ length: BIG }, () => "same").join("\n");
    const oldHashes = lineHashesPure(oldContent);

    const newContent = Array.from({ length: HALF }, () => "same").join("\n");
    const removedHashes = new Set(oldHashes.filter((_, i) => i % 2 === 0));

    const result = await lineHashes(newContent, home.testPath, {
      content: oldContent,
      hashes: oldHashes,
      removedHashes,
    });

    expect(result).toHaveLength(HALF);
    for (const hash of result) {
      expect(removedHashes.has(hash)).toBe(false);
    }
  }, 120_000);

  it("handles 100 identical lines with mixed content types via store", async () => {
    const lines = [
      ...Array.from({ length: 25 }, () => "import { foo } from 'bar';"),
      ...Array.from({ length: 25 }, () => "const x = 1;"),
      ...Array.from({ length: 25 }, () => "}"),
      ...Array.from({ length: 25 }, () => "  return result;"),
    ];
    const content = lines.join("\n");
    const hashes = await lineHashes(content, home.testPath);
    const unique = new Set(hashes);
    expect(unique.size).toBe(100);
  }, 60_000);

  it(`near-capacity collision: ${COLLISION} identical lines (pure)`, () => {
    const content = Array.from({ length: COLLISION }, () => "x").join("\n");
    const start = performance.now();
    const hashes = lineHashesPure(content);
    const elapsed = performance.now() - start;

    expect(hashes).toHaveLength(COLLISION);
    const unique = new Set(hashes);
    expect(unique.size).toBe(COLLISION);
    expect(elapsed).toBeLessThan(120_000);
  }, 300_000);

  it("throws a clear error when hash space is exhausted", () => {
    const line = "x";
    const content = Array.from({ length: HASH_SPACE + 1 }, () => line).join("\n");
    expect(() => lineHashesPure(content)).toThrow(
      "[TO MODEL] [E_LARGE_FILE] Cannot allocate a unique hash anchor",
    );
  }, 300_000);
});

describe("mapStableHashes — large file stress", () => {
  it(`handles ${BIG} identical lines with interleaved insert/delete/modify`, async () => {
    const oldContent = Array.from({ length: BIG }, () => "same").join("\n");
    const oldHashes = lineHashesPure(oldContent);

    const newLines: string[] = [];
    for (let i = 0; i < BIG; i++) {
      if (i % 5 === 0) {
        newLines.push("INSERTED");
      } else if (i % 5 === 1) {
        continue;
      } else if (i % 5 === 2) {
        newLines.push("MODIFIED");
      } else {
        newLines.push("same");
      }
    }
    const newContent = newLines.join("\n");

    const result = await lineHashes(newContent, home.testPath, {
      content: oldContent,
      hashes: oldHashes,
    });

    expect(result).toHaveLength(newLines.length);
    const unique = new Set(result);
    expect(unique.size).toBe(result.length);
  }, 120_000);

  it(`handles ${HALF} identical lines with removedHashes covering half the space`, async () => {
    const oldContent = Array.from({ length: HALF }, () => "dup").join("\n");
    const oldHashes = lineHashesPure(oldContent);

    const removedHashes = new Set(oldHashes.filter((_, i) => i < Math.floor(HALF / 2)));
    const newContent = Array.from({ length: REINSERT }, () => "dup").join("\n");

    const result = await lineHashes(newContent, home.testPath, {
      content: oldContent,
      hashes: oldHashes,
      removedHashes,
    });

    expect(result).toHaveLength(REINSERT);
    const survivors = result.filter((hash) => !removedHashes.has(hash));
    const reinserted = result.filter((hash) => removedHashes.has(hash));
    expect(survivors).toHaveLength(REINSERT);
    expect(reinserted).toHaveLength(0);
    expect(new Set(result).size).toBe(REINSERT);
  }, 120_000);

  it("does not degrade when every candidate is removed (regression)", async () => {
    const oldContent = Array.from({ length: PURE_100K }, () => "dup").join("\n");
    const oldHashes = lineHashesPure(oldContent);
    const removedHashes = new Set(oldHashes);
    const newContent = Array.from({ length: PURE_100K }, () => "dup").join("\n");
    const start = performance.now();
    const result = await lineHashes(newContent, home.testPath, {
      content: oldContent,
      hashes: oldHashes,
      removedHashes,
    });
    const elapsed = performance.now() - start;
    expect(result).toHaveLength(oldHashes.length);
    expect(new Set(result).size).toBe(result.length);
    expect(result.some((hash) => removedHashes.has(hash))).toBe(false);
    expect(elapsed).toBeLessThan(60_000);
  }, 120_000);
});
