import { describe, expect, it } from "vitest";
import {
  ANCHOR_LEN,
  HASH_PROBE_STRIDE,
  HASH_SPACE,
  USABLE_HASH_SPACE,
  lineHashesPure,
  lineHashes,
} from "../../src/hashline/index.js";
import { useTestHome } from "../support/fixtures.js";

const home = useTestHome();

function gcd(a: number, b: number): number {
  while (b !== 0) {
    const t = b;
    b = a % b;
    a = t;
  }
  return a;
}

/**
 * The stride is smaller than `62 ** (ANCHOR_LEN - 1)`, so a probe step advances every digit it
 * touches (the low `ANCHOR_LEN - 1`) and never the seed-derived top digit.
 */
function allStrideDigitsDiffer(a: string, b: string): boolean {
  for (let i = 1; i < ANCHOR_LEN; i++) {
    if (a[i] === b[i]) return false;
  }
  return true;
}

describe("hash probe stride", () => {
  it("is coprime with the hash space and the usable space so probing visits every index", () => {
    expect(gcd(HASH_PROBE_STRIDE, HASH_SPACE)).toBe(1);
    expect(gcd(HASH_PROBE_STRIDE, USABLE_HASH_SPACE)).toBe(1);
  });

  it("changes all three characters between consecutive allocations", () => {
    const digit0 = HASH_PROBE_STRIDE % 62;
    const digit1 = Math.floor(HASH_PROBE_STRIDE / 62) % 62;
    const digit2 = Math.floor(HASH_PROBE_STRIDE / 62 ** 2) % 62;
    expect(digit0).not.toBe(0);
    expect(digit1).not.toBe(0);
    expect(digit1).not.toBe(61);
    expect(digit2).not.toBe(0);
    expect(digit2).not.toBe(61);
  });

  it("spreads blank lines so consecutive hashes share no characters", () => {
    const content = Array.from({ length: 20 }, () => "").join("\n");
    const hashes = lineHashesPure(content);
    for (let i = 1; i < hashes.length; i++) {
      expect(allStrideDigitsDiffer(hashes[i - 1]!, hashes[i]!)).toBe(true);
    }
  });

  it("spreads repeated closing braces the same way", () => {
    const content = Array.from({ length: 20 }, () => "}").join("\n");
    const hashes = lineHashesPure(content);
    for (let i = 1; i < hashes.length; i++) {
      expect(allStrideDigitsDiffer(hashes[i - 1]!, hashes[i]!)).toBe(true);
    }
  });

  it("spreads blank lines through the store path", async () => {
    const content = Array.from({ length: 20 }, () => "").join("\n");
    const hashes = await lineHashes(content, home.testPath);
    for (let i = 1; i < hashes.length; i++) {
      expect(allStrideDigitsDiffer(hashes[i - 1]!, hashes[i]!)).toBe(true);
    }
  });

  it("keeps blank-line hashes distinct from neighboring content lines", async () => {
    const content = ["const a = 1;", "", "const b = 2;", "", "const c = 3;"].join("\n");
    const hashes = await lineHashes(content, home.testPath);
    expect(new Set(hashes).size).toBe(hashes.length);
  });

  it("continues the stride sequence for appended identical lines via stable mapping", async () => {
    const oldContent = Array.from({ length: 10 }, () => "").join("\n");
    const oldHashes = await lineHashes(oldContent, home.testPath);
    const newContent = Array.from({ length: 11 }, () => "").join("\n");
    const newHashes = await lineHashes(newContent, home.testPath, {
      content: oldContent,
      hashes: oldHashes,
    });
    for (let i = 1; i < newHashes.length; i++) {
      expect(allStrideDigitsDiffer(newHashes[i - 1]!, newHashes[i]!)).toBe(true);
    }
  });
});
