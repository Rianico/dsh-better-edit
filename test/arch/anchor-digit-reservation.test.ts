import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import {
  ANCHOR_LEN,
  DIGIT_RESERVED_INDICES,
  HASH_LEN,
  HASH_SPACE,
  MAX_HASH_LINES,
  idxToHash,
  initHasher,
  lineHashesAligned,
  lineHashesPure,
  mapStableHashes,
} from "../../src/hashline/index.js";

/**
 * The all-digit reservation is the reason a bare anchor can never be read as a line number.
 * Three facts hold it: one occupancy initializer seeds every allocation path with the reserved
 * bitset, the reserved set is exactly the digit spellings, and no derivation path hands one out.
 *
 * The structural half pins the SOURCE (three `newOccupancy` sites, one bitset allocator), so a
 * fourth allocator cannot quietly start from an empty bitset. The behavioural half samples all
 * three derivations over three seeds, and a control proves the digit predicate is refutable.
 */

const HASHLINE_DIR = join(import.meta.dirname, "..", "..", "src", "hashline");
const SAMPLE_ROWS = 20_000;
const SAMPLE_SEEDS = [0x5eed_0001, 0x5eed_0002, 0x5eed_0003];
const DIGIT_SPELLING_COUNT = 10 ** HASH_LEN;

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function hashSource(name: string): string {
  return readFileSync(join(HASHLINE_DIR, name), "utf-8");
}

function sampleContent(seed: number): string {
  return Array.from({ length: SAMPLE_ROWS }, (_, index) => `sample row ${index} seed ${seed}`).join(
    "\n",
  );
}

function expectNoDigitAnchor(hashes: readonly string[], label: string): void {
  expect(hashes, label).toHaveLength(SAMPLE_ROWS);
  const offenders = hashes.filter((hash) => hash.length !== ANCHOR_LEN || /^\d+$/.test(hash));
  expect(offenders, label).toEqual([]);
}

beforeAll(async () => {
  await initHasher();
});

describe("anchor digit reservation", () => {
  it("every allocation path starts from the one reserved occupancy", () => {
    const assign = hashSource("hash-assign.ts");
    expect(occurrences(assign, "const used = newOccupancy();")).toBe(3);
    expect(occurrences(assign, "new Uint32Array")).toBe(0);

    const bitsetOwners = readdirSync(HASHLINE_DIR)
      .filter((name) => name.endsWith(".ts"))
      .filter((name) => hashSource(name).includes("new Uint32Array"));
    expect(bitsetOwners).toEqual(["anchor-space.ts"]);
    expect(occurrences(hashSource("anchor-space.ts"), "new Uint32Array")).toBe(1);
  });

  it("the structural counter counts what it claims", () => {
    const seededSites = "const used = newOccupancy();\nconst used = newOccupancy();\n";
    expect(occurrences(seededSites, "const used = newOccupancy();")).toBe(2);
    expect(occurrences("const bits = new Uint32Array(4);", "new Uint32Array")).toBe(1);
    expect(occurrences("const bits = new Uint8Array(4);", "new Uint32Array")).toBe(0);
  });

  it("the reserved set is exactly the all-digit spellings", () => {
    expect(DIGIT_RESERVED_INDICES.length).toBe(DIGIT_SPELLING_COUNT);
    expect(new Set(DIGIT_RESERVED_INDICES).size).toBe(DIGIT_SPELLING_COUNT);
    const spellings = DIGIT_RESERVED_INDICES.map((idx) => idxToHash(idx));
    expect(spellings.filter((hash) => !/^\d+$/.test(hash))).toEqual([]);
    expect(spellings.filter((hash) => hash.length !== ANCHOR_LEN)).toEqual([]);
    expect(new Set(spellings).size).toBe(DIGIT_SPELLING_COUNT);
    expect(MAX_HASH_LINES).toBe(HASH_SPACE - DIGIT_SPELLING_COUNT);
  });

  it("no allocated anchor is all-digit across fresh, aligned and stable derivation", () => {
    for (const seed of SAMPLE_SEEDS) {
      const content = sampleContent(seed);
      const carried = new Map([
        [1, "A9bZ"],
        [SAMPLE_ROWS, "zZ9A"],
      ]);

      expectNoDigitAnchor(lineHashesPure(content, new Set(), 0, 0, seed), `fresh seed ${seed}`);

      expectNoDigitAnchor(
        lineHashesAligned(content, carried, new Set(), 0, 0, seed),
        `aligned seed ${seed}`,
      );

      const oldLines = content.split("\n").slice(0, SAMPLE_ROWS / 2);
      const oldContent = oldLines.join("\n");
      const oldHashes = lineHashesPure(oldContent, new Set(), 0, 0, seed);
      expectNoDigitAnchor(
        mapStableHashes(oldContent, oldHashes, content, undefined, undefined, 0, 0, seed),
        `stable seed ${seed}`,
      );
    }
  }, 300_000);

  it("the digit predicate is refutable", () => {
    const reserved = DIGIT_RESERVED_INDICES;
    expect(/^\d+$/.test(idxToHash(reserved[0]!))).toBe(true);
    expect(/^\d+$/.test(idxToHash(reserved[reserved.length - 1]!))).toBe(true);

    let mixed: number | undefined;
    for (let idx = 0; idx < HASH_SPACE && mixed === undefined; idx++) {
      if (!/^\d+$/.test(idxToHash(idx))) mixed = idx;
    }
    expect(mixed).toBeDefined();
    expect(/^\d+$/.test(idxToHash(mixed!))).toBe(false);
  });
});
