import { describe, expect, it } from "vitest";
import { pairLineage, type LineageLine } from "../../src/snapshot-store/pairing.js";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function asPairs(pairing: Map<number, number>): [number, number][] {
  return [...pairing.entries()].sort((a, b) => a[0] - b[0]);
}

function descs(tokens: string[], withRaw: boolean): LineageLine[] {
  return tokens.map((token, index) => ({
    lineNumber: index + 1,
    canonHash: token,
    ...(withRaw ? { rawHash: `raw-${token}` } : {}),
  }));
}

describe("pairLineage single-sort differential (#463b)", () => {
  it("matches the untrimmed reference over seeded randomized corpora with raw carries", () => {
    const rng = mulberry32(0x463);
    const alphabet = ["a", "b", "c", "d", "e"];
    for (let trial = 0; trial < 250; trial++) {
      const draw = (): string[] =>
        Array.from({ length: Math.floor(rng() * 18) }, () => alphabet[Math.floor(rng() * 5)]!);
      const withRaw = trial % 2 === 0;
      const prev = descs(draw(), withRaw);
      const curr = descs(draw(), withRaw);
      if (withRaw && prev.length > 0 && curr.length > 0) {
        const shared = Math.floor(rng() * Math.min(prev.length, curr.length));
        for (let i = 0; i < shared; i++) {
          prev[i]!.canonHash = "same";
          curr[i]!.canonHash = "same";
          prev[i]!.rawHash = "same-raw";
          curr[i]!.rawHash = "same-raw";
        }
      }
      expect(asPairs(pairLineage(prev, curr))).toEqual(
        asPairs(pairLineage(prev, curr, { trim: false })),
      );
    }
  });

  it("keeps homogeneous-run carry and engine pairs monotonic and ordered", () => {
    const prev = descs(["A", "A", "A", "B", "B", "C"], true);
    const curr = descs(["A", "A", "B", "B", "C"], true);
    const pairing = pairLineage(prev, curr);
    expect(asPairs(pairing)).toEqual(asPairs(pairLineage(prev, curr, { trim: false })));
    let last = 0;
    for (const [p, c] of asPairs(pairing)) {
      expect(p).toBeGreaterThan(0);
      expect(c).toBeGreaterThan(last);
      last = c;
    }
  });
});
