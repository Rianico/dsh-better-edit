import { describe, expect, it } from "vitest";
import { pairSnapshots, type LineDescriptor } from "../../src/snapshot-store/pairing.js";

function descs(tokens: string[]): LineDescriptor[] {
  return tokens.map((token, index) => ({ lineNumber: index + 1, canonHash: token }));
}

function asPairs(pairing: Map<number, number>): [number, number][] {
  return [...pairing.entries()].sort((a, b) => a[0] - b[0]);
}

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

describe("pairSnapshots — unchanged boundary trim (ADR-0071)", () => {
  it("maps an unchanged prefix and suffix positionally and leaves the changed middle unpaired", () => {
    const prev = descs(["a", "b", "c", "X", "d", "e"]);
    const curr = descs(["a", "b", "c", "Y", "d", "e"]);

    expect(asPairs(pairSnapshots(prev, curr))).toEqual([
      [1, 1],
      [2, 2],
      [3, 3],
      [5, 5],
      [6, 6],
    ]);
    expect(asPairs(pairSnapshots(prev, curr))).toEqual(
      asPairs(pairSnapshots(prev, curr, { trim: false })),
    );
  });

  it("returns the untrimmed engine's pairing on randomized corpora with forced shared boundaries", () => {
    const rng = mulberry32(0x71);
    const alphabet = ["a", "b", "c", "d", "e"];
    for (let trial = 0; trial < 300; trial++) {
      const draw = (): string[] =>
        Array.from({ length: Math.floor(rng() * 13) }, () => alphabet[Math.floor(rng() * 5)]!);
      const prev = descs(draw());
      const curr = descs(draw());
      const shared = Math.floor(rng() * Math.min(prev.length, curr.length));
      for (let i = 0; i < shared; i++) {
        const token = `s${i}`;
        prev[i] = { lineNumber: i + 1, canonHash: token };
        curr[i] = { lineNumber: i + 1, canonHash: token };
      }

      expect(asPairs(pairSnapshots(prev, curr))).toEqual(
        asPairs(pairSnapshots(prev, curr, { trim: false })),
      );
    }
  });

  it("falls back when a boundary canon is duplicated", () => {
    const prev = descs(["A", "A", "B", "C"]);
    const curr = descs(["A", "A", "B", "D"]);

    const pairing = pairSnapshots(prev, curr);

    expect(asPairs(pairing)).toEqual([
      [1, 1],
      [2, 2],
      [3, 3],
    ]);
    expect(asPairs(pairing)).toEqual(asPairs(pairSnapshots(prev, curr, { trim: false })));
  });

  it("falls back on a fully changed file", () => {
    const prev = descs(["a", "b", "c"]);
    const curr = descs(["x", "y", "z"]);

    expect(pairSnapshots(prev, curr).size).toBe(0);
    expect(asPairs(pairSnapshots(prev, curr))).toEqual(
      asPairs(pairSnapshots(prev, curr, { trim: false })),
    );
  });

  it("covers edge insertions/deletions, moved blocks and duplicates like the untrimmed engine", () => {
    const cases: Array<[string, string[], string[]]> = [
      ["insertion at the head", ["b", "c", "d"], ["a", "b", "c", "d"]],
      ["insertion at the tail", ["a", "b", "c"], ["a", "b", "c", "d"]],
      ["deletion at the head", ["a", "b", "c", "d"], ["b", "c", "d"]],
      ["deletion at the tail", ["a", "b", "c", "d"], ["a", "b", "c"]],
      ["moved block", ["a", "b", "c", "d"], ["a", "c", "b", "d"]],
      ["duplicated middle", ["a", "b", "b", "c"], ["a", "b", "b", "d"]],
      ["duplicated boundary", ["a", "a", "b", "c", "c"], ["a", "a", "b", "d", "c", "c"]],
      ["whole file duplicated", ["x", "x", "x"], ["x", "x", "x", "x"]],
    ];
    for (const [label, prevTokens, currTokens] of cases) {
      const prev = descs(prevTokens);
      const curr = descs(currTokens);
      expect(asPairs(pairSnapshots(prev, curr)), label).toEqual(
        asPairs(pairSnapshots(prev, curr, { trim: false })),
      );
    }
  });

  it("keeps the pre-trim meaning of an injected tiny scan budget", () => {
    const prev = descs(["H", "A", "B", "T"]);
    const curr = descs(["H", "B", "A", "T"]);

    expect(pairSnapshots(prev, curr, { scanBudget: 1 }).size).toBe(0);
    expect(pairSnapshots(prev, curr, { scanBudget: 1, trim: false }).size).toBe(0);
  });

  it("skips the unchanged prefix/suffix before the engine runs", () => {
    const lines = Array.from({ length: 20_000 }, (_, i) => `u${i}`);
    const changed = [...lines.slice(0, 10_000), "changed", ...lines.slice(10_001)];
    const prev = descs(lines);
    const curr = descs(changed);
    pairSnapshots(descs(["a", "b"]), descs(["a", "b"]));

    const quickest = (run: () => Map<number, number>): number => {
      let best = Infinity;
      for (let attempt = 0; attempt < 3; attempt++) {
        const started = performance.now();
        run();
        best = Math.min(best, performance.now() - started);
      }
      return best;
    };
    const full = quickest(() => pairSnapshots(prev, curr, { trim: false }));
    const trimmed = quickest(() => pairSnapshots(prev, curr));

    expect(trimmed).toBeLessThan(full / 2);
    expect(asPairs(pairSnapshots(prev, curr))).toEqual(
      asPairs(pairSnapshots(prev, curr, { trim: false })),
    );
  });
});
