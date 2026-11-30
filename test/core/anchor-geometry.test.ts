/**
 * The anchor geometry facts: one owner, one width, one space, one probe stride.
 *
 * Width 4 with the all-digit spellings reserved narrows the allocatable set to
 * `62^4 - 10^4`; the line cap and the served admission bound are two different facts.
 */
import { describe, expect, it } from "vitest";
import {
  ALPH,
  ANCHOR_LEN,
  DIGIT_RESERVED_INDICES,
  HASH_LEN,
  HASH_PROBE_STRIDE,
  HASH_SPACE,
  MAX_HASH_LINES,
  SERVED_MAX_LINES,
  USABLE_HASH_SPACE,
  idxToHash,
} from "../../src/hashline/index.js";

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (Number.isFinite(y) && y !== 0) {
    const next = x % y;
    x = y;
    y = next;
  }
  return x;
}

describe("anchor geometry", () => {
  it("pins the width and the base-62 space", () => {
    expect(ALPH.length).toBe(62);
    expect(HASH_LEN).toBe(4);
    expect(ANCHOR_LEN).toBe(HASH_LEN);
    expect(HASH_SPACE).toBe(62 ** 4);
  });

  it("reserves every all-digit spelling", () => {
    expect(DIGIT_RESERVED_INDICES).toHaveLength(10_000);
    expect(new Set(DIGIT_RESERVED_INDICES).size).toBe(10_000);
    for (const idx of DIGIT_RESERVED_INDICES) {
      expect(idx).toBeGreaterThanOrEqual(0);
      expect(idx).toBeLessThan(HASH_SPACE);
      expect(idxToHash(idx)).toMatch(/^\d{4}$/);
    }
  });

  it("subtracts exactly the reserved spellings from the line cap", () => {
    expect(USABLE_HASH_SPACE).toBe(62 ** 4 - 10 ** 4);
    expect(MAX_HASH_LINES).toBe(USABLE_HASH_SPACE);
    expect(MAX_HASH_LINES).toBeLessThan(HASH_SPACE);
  });

  it("keeps the served admission bound separate from the allocator ceiling", () => {
    expect(SERVED_MAX_LINES).toBe(200_000);
    expect(SERVED_MAX_LINES).toBeLessThan(MAX_HASH_LINES);
  });

  it("uses a probe stride coprime with both the full and the usable space", () => {
    expect(gcd(HASH_PROBE_STRIDE, HASH_SPACE)).toBe(1);
    expect(gcd(HASH_PROBE_STRIDE, USABLE_HASH_SPACE)).toBe(1);
  });
});
