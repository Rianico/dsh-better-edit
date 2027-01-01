/**
 * Differential suite for #433 item 7: duplicate-set boundary/pin evidence, monotonic insertion
 * reuse in `pairLineage`/`pairSnapshots`, and the complete-pairing skip in `alignToLatestLineage`.
 * Each optimized path is checked against a local pre-optimization reference and red-controls pin
 * the non-monotonic fallback, twin-canon blocking and retired anchors.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  assertMonotonicPairing,
  computeLCSPaths,
  findStablePinBackbone,
  pairLineage,
  pairSnapshots,
  pairingScanBudget,
  type AnchorPin,
  type LineDescriptor,
  type LineageLine,
  type PairingOptions,
} from "../../src/snapshot-store/pairing.js";
import {
  canonDigest,
  HASH_RE,
  initHasher,
  lineHashesAligned,
  rawDigest,
} from "../../src/hashline/hash-assign.js";
import { alignToLatestLineage, type LineageAlignment } from "../../src/hashline/hash.js";
import type { LineageRow } from "../../src/snapshot-store/lineage-store.js";
import { splitLines } from "../../src/utils.js";

beforeAll(async () => {
  await initHasher();
});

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

function descs(tokens: string[]): LineDescriptor[] {
  return tokens.map((token, index) => ({ lineNumber: index + 1, canonHash: token }));
}

function lineageLines(tokens: string[], withRaw: boolean, alternateRaw = false): LineageLine[] {
  return tokens.map((token, index) => ({
    lineNumber: index + 1,
    canonHash: token,
    ...(withRaw
      ? { rawHash: alternateRaw && index % 2 === 1 ? `raw-${token}-odd` : `raw-${token}` }
      : {}),
  }));
}

function asEntries(pairing: Map<number, number>): [number, number][] {
  return [...pairing.entries()];
}

type Counts = {
  prevCounts: Map<string | number, number>;
  currCounts: Map<string | number, number>;
};

function referenceCounts(
  prevLines: readonly LineDescriptor[],
  currLines: readonly LineDescriptor[],
): Counts {
  const prevCounts = new Map<string | number, number>();
  for (const line of prevLines) {
    prevCounts.set(line.canonHash, (prevCounts.get(line.canonHash) ?? 0) + 1);
  }
  const currCounts = new Map<string | number, number>();
  for (const line of currLines) {
    currCounts.set(line.canonHash, (currCounts.get(line.canonHash) ?? 0) + 1);
  }
  return { prevCounts, currCounts };
}

function referenceForcedBoundaryRun(
  prevLines: readonly LineDescriptor[],
  currLines: readonly LineDescriptor[],
  counts: Counts,
): { prefix: number; suffix: number } {
  const limit = Math.min(prevLines.length, currLines.length);
  if (limit === 0) return { prefix: 0, suffix: 0 };
  const { prevCounts, currCounts } = counts;
  const forced = (canonHash: string | number): boolean =>
    prevCounts.get(canonHash) === 1 && currCounts.get(canonHash) === 1;
  let prefix = 0;
  while (prefix < limit) {
    const canonHash = prevLines[prefix]!.canonHash;
    if (canonHash !== currLines[prefix]!.canonHash) break;
    if (!forced(canonHash)) break;
    prefix++;
  }
  let suffix = 0;
  while (suffix < limit - prefix) {
    const canonHash = prevLines[prevLines.length - 1 - suffix]!.canonHash;
    if (canonHash !== currLines[currLines.length - 1 - suffix]!.canonHash) break;
    if (!forced(canonHash)) break;
    suffix++;
  }
  return { prefix, suffix };
}

function referenceFindUniquePins(
  prevLines: readonly LineDescriptor[],
  currLines: readonly LineDescriptor[],
  pStart: number,
  pEnd: number,
  cStart: number,
  cEnd: number,
  precomputed?: Counts,
): AnchorPin[] {
  const prevCounts = precomputed?.prevCounts ?? new Map<string | number, number>();
  if (precomputed === undefined) {
    for (let p = pStart; p <= pEnd; p++) {
      const key = prevLines[p - 1]!.canonHash;
      prevCounts.set(key, (prevCounts.get(key) ?? 0) + 1);
    }
  }
  const currCounts = precomputed?.currCounts ?? new Map<string | number, number>();
  const currPositions = new Map<string | number, number>();
  for (let c = cStart; c <= cEnd; c++) {
    const key = currLines[c - 1]!.canonHash;
    if (precomputed === undefined) currCounts.set(key, (currCounts.get(key) ?? 0) + 1);
    currPositions.set(key, c);
  }
  const pins: AnchorPin[] = [];
  for (let p = pStart; p <= pEnd; p++) {
    const key = prevLines[p - 1]!.canonHash;
    if (prevCounts.get(key) !== 1 || currCounts.get(key) !== 1) continue;
    const currLine = currPositions.get(key);
    if (currLine === undefined) continue;
    pins.push({ prevLine: p, currLine });
  }
  return pins;
}

function referencePairSnapshotsCore(
  prevLines: readonly LineDescriptor[],
  currLines: readonly LineDescriptor[],
  options?: PairingOptions,
): Map<number, number> {
  const pairing = new Map<number, number>();
  const fullCounts = referenceCounts(prevLines, currLines);
  let scanBudget = options?.scanBudget ?? pairingScanBudget(prevLines.length, currLines.length);

  function alignRecursive(
    pStart: number,
    pEnd: number,
    cStart: number,
    cEnd: number,
    reuseCounts?: Counts,
  ): void {
    if (pStart > pEnd || cStart > cEnd) return;
    const intervalLength = pEnd - pStart + 1 + (cEnd - cStart + 1);
    if (scanBudget < intervalLength) return;
    scanBudget -= intervalLength;

    const candidatePins = referenceFindUniquePins(
      prevLines,
      currLines,
      pStart,
      pEnd,
      cStart,
      cEnd,
      reuseCounts,
    );
    if (candidatePins.length > 0) {
      const stablePins = findStablePinBackbone(candidatePins);
      if (stablePins.length > 0) {
        let pCursor = pStart;
        let cCursor = cStart;
        for (const pin of stablePins) {
          alignRecursive(pCursor, pin.prevLine - 1, cCursor, pin.currLine - 1);
          pairing.set(pin.prevLine, pin.currLine);
          pCursor = pin.prevLine + 1;
          cCursor = pin.currLine + 1;
        }
        alignRecursive(pCursor, pEnd, cCursor, cEnd);
        return;
      }
    }

    const pCount = pEnd - pStart + 1;
    const cCount = cEnd - cStart + 1;
    if (pCount === cCount) {
      let identical = true;
      for (let i = 0; i < pCount; i++) {
        if (prevLines[pStart - 1 + i]!.canonHash !== currLines[cStart - 1 + i]!.canonHash) {
          identical = false;
          break;
        }
      }
      if (identical) {
        for (let i = 0; i < pCount; i++) pairing.set(pStart + i, cStart + i);
        return;
      }
    }

    if (pCount > 2000 || cCount > 2000 || pCount * cCount > 4_000_000) return;

    const lcs = computeLCSPaths(prevLines, currLines, pStart, pEnd, cStart, cEnd);
    if (lcs.isUnique) {
      for (const [prevLine, currLine] of lcs.pairs) pairing.set(prevLine, currLine);
    }
  }

  const boundaries =
    options?.trim === false
      ? { prefix: 0, suffix: 0 }
      : referenceForcedBoundaryRun(prevLines, currLines, fullCounts);
  if (boundaries.prefix === 0 && boundaries.suffix === 0) {
    alignRecursive(1, prevLines.length, 1, currLines.length, fullCounts);
  } else {
    const fullLength = prevLines.length + currLines.length;
    if (scanBudget < fullLength) return pairing;
    scanBudget -= fullLength;
    for (let line = 1; line <= boundaries.prefix; line++) pairing.set(line, line);
    const pEnd = prevLines.length - boundaries.suffix;
    const cEnd = currLines.length - boundaries.suffix;
    alignRecursive(boundaries.prefix + 1, pEnd, boundaries.prefix + 1, cEnd);
    for (let offset = 1; offset <= boundaries.suffix; offset++) {
      pairing.set(pEnd + offset, cEnd + offset);
    }
  }
  return pairing;
}

function referenceAssertMonotonic(pairing: Map<number, number>): void {
  const sortedEntries = [...pairing.entries()].sort((a, b) => a[0] - b[0]);
  let lastCurr = 0;
  for (const [prevLine, currLine] of sortedEntries) {
    if (currLine <= lastCurr) {
      throw new Error(`Pairing monotonicity violation: ${prevLine} -> ${currLine} <= ${lastCurr}`);
    }
    lastCurr = currLine;
  }
}

function referencePairSnapshots(
  prevLines: readonly LineDescriptor[],
  currLines: readonly LineDescriptor[],
  options?: PairingOptions,
): Map<number, number> {
  const pairing = referencePairSnapshotsCore(prevLines, currLines, options);
  referenceAssertMonotonic(pairing);
  return pairing;
}

function referenceCarryHomogeneousRuns(
  prev: readonly LineageLine[],
  curr: readonly LineageLine[],
  pairing: Map<number, number>,
  sortedEntries: readonly (readonly [number, number])[],
): void {
  const bounds: AnchorPin[] = [{ prevLine: 0, currLine: 0 }];
  for (const [prevLine, currLine] of sortedEntries) bounds.push({ prevLine, currLine });
  bounds.push({ prevLine: prev.length + 1, currLine: curr.length + 1 });

  let lastPrev = 0;
  let lastCurr = 0;
  for (let i = 1; i < bounds.length; i++) {
    const lower = bounds[i - 1]!;
    const upper = bounds[i]!;
    const pStart = lower.prevLine + 1;
    const pEnd = upper.prevLine - 1;
    const cStart = lower.currLine + 1;
    const cEnd = upper.currLine - 1;
    if (pStart <= pEnd && cStart <= cEnd) {
      const first = curr[cStart - 1]!;
      const runRaw = first.rawHash;
      if (runRaw !== undefined) {
        let currentUniform = true;
        for (let c = cStart + 1; c <= cEnd; c++) {
          if (curr[c - 1]!.rawHash !== runRaw) {
            currentUniform = false;
            break;
          }
        }
        if (currentUniform) {
          let carried = 0;
          let priorUniform = true;
          for (let p = pStart; p <= pEnd; p++) {
            const row = prev[p - 1];
            if (row === undefined || row.canonHash !== first.canonHash || row.rawHash !== runRaw) {
              priorUniform = false;
              break;
            }
            carried++;
          }
          if (priorUniform) {
            const carry = Math.min(carried, cEnd - cStart + 1);
            for (let j = 0; j < carry; j++) {
              const carriedPrev = pStart + j;
              const carriedCurr = cStart + j;
              if (carriedPrev <= lastPrev || carriedCurr <= lastCurr) {
                throw new Error(
                  `Pairing monotonicity violation: ${carriedPrev} -> ${carriedCurr} <= ${lastCurr}`,
                );
              }
              pairing.set(carriedPrev, carriedCurr);
              lastPrev = carriedPrev;
              lastCurr = carriedCurr;
            }
          }
        }
      }
    }
    if (upper.prevLine <= lastPrev || upper.currLine <= lastCurr) {
      throw new Error(
        `Pairing monotonicity violation: ${upper.prevLine} -> ${upper.currLine} <= ${lastCurr}`,
      );
    }
    lastPrev = upper.prevLine;
    lastCurr = upper.currLine;
  }
}

function referencePairLineage(
  prev: readonly LineageLine[],
  curr: readonly LineageLine[],
  options?: PairingOptions,
): Map<number, number> {
  const pairing = referencePairSnapshotsCore(prev, curr, options);
  const sortedEntries = [...pairing.entries()].sort((a, b) => a[0] - b[0]);
  let lastCurr = 0;
  for (const [prevLine, currLine] of sortedEntries) {
    if (currLine <= lastCurr) {
      throw new Error(`Pairing monotonicity violation: ${prevLine} -> ${currLine} <= ${lastCurr}`);
    }
    lastCurr = currLine;
  }
  referenceCarryHomogeneousRuns(prev, curr, pairing, sortedEntries);
  return pairing;
}

function anchorFor(index: number): string {
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  let value = index;
  let out = "";
  for (let i = 0; i < 4; i++) {
    out = letters[value % 26]! + out;
    value = Math.floor(value / 26);
  }
  return out;
}

function lineageRows(
  contentLines: string[],
  anchors?: string[],
  lineNumbers?: number[],
  withRaw = true,
): LineageRow[] {
  return contentLines.map((line, index) => ({
    lineNumber: lineNumbers?.[index] ?? index + 1,
    lineId: index + 1,
    canonHash: canonDigest(line),
    ...(withRaw ? { rawHash: rawDigest(line) } : {}),
    anchor: anchors?.[index] ?? anchorFor(index),
  }));
}

function referenceAlignToLatestLineage(
  content: string,
  latest: readonly LineageRow[],
  reservedHashes: ReadonlySet<string> = new Set(),
  reservedCount?: number,
  servedCount?: number,
  seed?: number,
): LineageAlignment {
  const lines = splitLines(content);
  const contiguous = latest.every((row, index) => row.lineNumber === index + 1);
  const prev: readonly LineageLine[] = latest;
  const curr: LineageLine[] = lines.map((line, index) => ({
    lineNumber: index + 1,
    canonHash: canonDigest(line),
    rawHash: rawDigest(line),
  }));
  const pairing = referencePairLineage(prev, curr);

  const byLineNumber = contiguous ? undefined : new Map(latest.map((row) => [row.lineNumber, row]));
  const pairedFlags = contiguous ? new Uint8Array(latest.length + 1) : undefined;
  const pairedSet = contiguous ? undefined : new Set<number>();
  const markPaired = (lineNumber: number): void => {
    if (pairedFlags !== undefined) pairedFlags[lineNumber] = 1;
    else pairedSet!.add(lineNumber);
  };
  const isPaired = (lineNumber: number): boolean =>
    pairedFlags !== undefined ? pairedFlags[lineNumber] === 1 : pairedSet!.has(lineNumber);
  const carried = new Map<number, string>();
  const lineIds: (number | null)[] = Array.from({ length: lines.length }, () => null);
  for (const [prevLine, currLine] of pairing) {
    const row = contiguous ? latest[prevLine - 1] : byLineNumber!.get(prevLine);
    if (row === undefined) continue;
    lineIds[currLine - 1] = row.lineId;
    if (!HASH_RE.test(row.anchor)) continue;
    carried.set(currLine, row.anchor);
    markPaired(prevLine);
  }

  const seenCanons = new Set<string>();
  const twinCanons = new Set<string>();
  for (const row of latest) {
    if (seenCanons.has(row.canonHash)) twinCanons.add(row.canonHash);
    else seenCanons.add(row.canonHash);
  }
  const blocked = new Set<string>(reservedHashes);
  for (const row of latest) {
    if (!HASH_RE.test(row.anchor)) continue;
    if (isPaired(row.lineNumber) || twinCanons.has(row.canonHash)) blocked.add(row.anchor);
  }

  const liveAnchors = new Set(carried.values());
  const retired = new Set<string>();
  for (const row of latest) {
    if (isPaired(row.lineNumber)) continue;
    if (!HASH_RE.test(row.anchor) || liveAnchors.has(row.anchor)) continue;
    retired.add(row.anchor);
  }

  return {
    hashes: lineHashesAligned(content, carried, blocked, reservedCount, servedCount, seed),
    lineIds,
    retired,
  };
}

function contentFromTokens(tokens: string[]): string {
  return tokens.length === 0 ? "" : tokens.join("\n");
}

describe("pairSnapshots differential vs full-count reference (#433 item 7)", () => {
  it("matches the pre-optimization reference on duplicated, moved and edge-shifted corpora", () => {
    const cases: Array<[string, string[], string[]]> = [
      ["duplicated boundary", ["a", "a", "b", "c", "c"], ["a", "a", "b", "d", "c", "c"]],
      ["moved block", ["a", "b", "c", "d"], ["a", "c", "b", "d"]],
      ["head insertion", ["b", "c", "d"], ["a", "b", "c", "d"]],
      ["tail insertion", ["a", "b", "c"], ["a", "b", "c", "d"]],
      ["head deletion", ["a", "b", "c", "d"], ["b", "c", "d"]],
      ["tail deletion", ["a", "b", "c", "d"], ["a", "b", "c"]],
      ["homogeneous shrink", ["head", "x", "x", "x", "x", "tail"], ["head", "x", "x", "tail"]],
      ["homogeneous growth", ["head", "x", "x", "tail"], ["head", "x", "x", "x", "x", "tail"]],
      ["duplicate-only run", ["x", "x", "x"], ["x", "x", "x", "x"]],
      ["unique suffix after mismatch", ["X", "A", "B"], ["Y", "A", "B"]],
      ["duplicate first with unique suffix", ["A", "A", "X", "C"], ["A", "A", "Y", "C"]],
      ["empty both", [], []],
      ["empty prev", [], ["a"]],
      ["empty curr", ["a"], []],
    ];
    for (const [label, prevTokens, currTokens] of cases) {
      const prev = descs(prevTokens);
      const curr = descs(currTokens);
      expect(asEntries(pairSnapshots(prev, curr)), label).toEqual(
        asEntries(referencePairSnapshots(prev, curr)),
      );
      expect(asEntries(pairSnapshots(prev, curr, { trim: false })), label).toEqual(
        asEntries(referencePairSnapshots(prev, curr, { trim: false })),
      );
      expect(asEntries(pairSnapshots(prev, curr)), label).toEqual(
        asEntries(pairSnapshots(prev, curr, { trim: false })),
      );
    }
  });

  it("matches the full-count reference over seeded randomized corpora with shared boundaries", () => {
    const rng = mulberry32(0x4337);
    const alphabet = ["a", "b", "c", "d"];
    for (let trial = 0; trial < 260; trial++) {
      const draw = (): string[] =>
        Array.from(
          { length: Math.floor(rng() * 11) },
          () => alphabet[Math.floor(rng() * alphabet.length)]!,
        );
      const prevTokens = draw();
      const currTokens = draw();
      const minLength = Math.min(prevTokens.length, currTokens.length);
      const prefixCount = Math.floor(rng() * (minLength + 1));
      for (let i = 0; i < prefixCount; i++) {
        const token = `P${i}`;
        prevTokens[i] = token;
        currTokens[i] = token;
      }
      const remaining = minLength - prefixCount;
      const suffixCount = Math.floor(rng() * (remaining + 1));
      for (let i = 0; i < suffixCount; i++) {
        const token = `S${i}`;
        prevTokens[prevTokens.length - 1 - i] = token;
        currTokens[currTokens.length - 1 - i] = token;
      }
      const prev = descs(prevTokens);
      const curr = descs(currTokens);
      expect(asEntries(pairSnapshots(prev, curr))).toEqual(
        asEntries(referencePairSnapshots(prev, curr)),
      );
      expect(asEntries(pairSnapshots(prev, curr, { trim: false }))).toEqual(
        asEntries(referencePairSnapshots(prev, curr, { trim: false })),
      );
    }
  });
});

describe("pairLineage differential vs full-count reference (#433 item 7)", () => {
  it("matches the pre-optimization reference over homogeneous runs and trim modes", () => {
    const cases: Array<[string, LineageLine[], LineageLine[]]> = [
      [
        "homogeneous shrink",
        lineageLines(["head", "x", "x", "x", "x", "tail"], true),
        lineageLines(["head", "x", "x", "tail"], true),
      ],
      [
        "homogeneous growth",
        lineageLines(["head", "x", "x", "tail"], true),
        lineageLines(["head", "x", "x", "x", "x", "tail"], true),
      ],
      [
        "identical duplicate run",
        lineageLines(["A", "A", "A"], true),
        lineageLines(["A", "A", "A"], true),
      ],
      [
        "indentation change",
        lineageLines(["head", "  }", "    }", "tail"], true),
        lineageLines(["head", "    }", "tail"], true),
      ],
      [
        "legacy rows without raw digests",
        lineageLines(["head", "x", "x", "tail"], false),
        lineageLines(["head", "x", "tail"], true),
      ],
      ["empty sides", lineageLines([], true), lineageLines(["A"], true)],
      [
        "duplicated boundary",
        lineageLines(["a", "a", "b", "c"], true),
        lineageLines(["a", "a", "b", "d"], true),
      ],
    ];
    for (const [label, prev, curr] of cases) {
      expect(asEntries(pairLineage(prev, curr)), label).toEqual(
        asEntries(referencePairLineage(prev, curr)),
      );
      expect(asEntries(pairLineage(prev, curr, { trim: false })), label).toEqual(
        asEntries(referencePairLineage(prev, curr, { trim: false })),
      );
      expect(asEntries(pairLineage(prev, curr)), label).toEqual(
        asEntries(pairLineage(prev, curr, { trim: false })),
      );
    }
  });

  it("matches the reference over seeded randomized raw/legacy corpora and scan budgets", () => {
    const rng = mulberry32(0x4338);
    const alphabet = ["A", "B", "C", "D"];
    for (let trial = 0; trial < 240; trial++) {
      const draw = (): string[] =>
        Array.from(
          { length: Math.floor(rng() * 9) },
          () => alphabet[Math.floor(rng() * alphabet.length)]!,
        );
      const withRaw = trial % 2 === 0;
      const prev = lineageLines(draw(), withRaw, trial % 4 === 0);
      const curr = lineageLines(draw(), withRaw, trial % 6 === 0);
      expect(asEntries(pairLineage(prev, curr))).toEqual(
        asEntries(referencePairLineage(prev, curr)),
      );
      expect(asEntries(pairLineage(prev, curr, { trim: false }))).toEqual(
        asEntries(referencePairLineage(prev, curr, { trim: false })),
      );
      if (trial % 13 === 0) {
        const budgeted: PairingOptions = { scanBudget: 20 };
        expect(asEntries(pairLineage(prev, curr, budgeted))).toEqual(
          asEntries(referencePairLineage(prev, curr, budgeted)),
        );
      }
    }
  });
});

describe("red-controls for monotonic and fallback paths (#433 item 7)", () => {
  it("falls back to sorting when insertion order is not strictly increasing by prev line", () => {
    expect(() =>
      assertMonotonicPairing(
        new Map([
          [2, 3],
          [1, 1],
        ]),
      ),
    ).not.toThrow();
    expect(() =>
      assertMonotonicPairing(
        new Map([
          [2, 3],
          [1, 2],
        ]),
      ),
    ).not.toThrow();
    expect(() =>
      assertMonotonicPairing(
        new Map([
          [3, 6],
          [1, 2],
          [2, 4],
        ]),
      ),
    ).not.toThrow();
  });

  it("throws the established message after sorting a non-monotonic insertion order", () => {
    expect(() =>
      assertMonotonicPairing(
        new Map([
          [2, 1],
          [1, 2],
        ]),
      ),
    ).toThrow("Pairing monotonicity violation: 2 -> 1 <= 2");
  });

  it("keeps the duplicate-boundary fallback and unique-suffix trim identical to the reference", () => {
    const duplicateFirst = [descs(["A", "A", "B", "C"]), descs(["A", "A", "B", "D"])] as const;
    const suffixOnly = [descs(["X", "A", "B"]), descs(["Y", "A", "B"])] as const;
    for (const [prev, curr] of [duplicateFirst, suffixOnly]) {
      expect(asEntries(pairSnapshots(prev, curr))).toEqual(
        asEntries(referencePairSnapshots(prev, curr)),
      );
      expect(asEntries(pairSnapshots(prev, curr, { trim: false }))).toEqual(
        asEntries(referencePairSnapshots(prev, curr, { trim: false })),
      );
    }
  });
});

describe("alignToLatestLineage parity vs local reference (#433 item 7)", () => {
  it("matches the reference on duplicates, moved blocks, reorders and partial pairings", () => {
    const cases: Array<{
      label: string;
      latest: LineageRow[];
      content: string;
      reserved?: Set<string>;
      seed?: number;
    }> = [
      {
        label: "identical complete pairing",
        latest: lineageRows(["a", "b", "c"]),
        content: "a\nb\nc",
      },
      {
        label: "duplicate twin delete",
        latest: lineageRows(["x", "a", "y", "a", "z"]),
        content: "x\ny\na\nz\n",
      },
      {
        label: "duplicate complete pairing",
        latest: lineageRows(["a", "a"]),
        content: "a\na",
      },
      {
        label: "moved block",
        latest: lineageRows(["a", "b", "c", "d", "e"]),
        content: "c\nd\ne\na\nb",
      },
      {
        label: "pure reorder",
        latest: lineageRows(["a", "b", "c"]),
        content: "b\na\nc",
      },
      {
        label: "partial unpaired anchors",
        latest: lineageRows(["a", "b", "c", "d"]),
        content: "a\nx\nc",
      },
      {
        label: "homogeneous shrink",
        latest: lineageRows(["head", "  }", "  }", "  }", "  }", "tail"]),
        content: "head\n  }\n  }\ntail",
      },
      {
        label: "invalid anchor stays fail-closed",
        latest: lineageRows(["a", "b", "c"], ["AAAA", "BAD", "CCCC"]),
        content: "a\nb\nc",
      },
      {
        label: "invalid anchor in partial pairing",
        latest: lineageRows(["a", "b", "c"], ["AAAA", "BAD", "CCCC"]),
        content: "a\nz\nc",
      },
      {
        label: "non-contiguous lineage",
        latest: lineageRows(["x", "a", "y"], undefined, [2, 3, 4]),
        content: "x\na\ny",
      },
      {
        label: "non-contiguous duplicated lineage",
        latest: lineageRows(["a", "a", "b"], undefined, [2, 3, 5]),
        content: "a\na\nb",
      },
      {
        label: "empty lineage and content",
        latest: [],
        content: "",
      },
      {
        label: "empty lineage with content",
        latest: [],
        content: "a\nb",
      },
      {
        label: "content empty with lineage",
        latest: lineageRows(["a", "b"], ["AAAA", "BBBB"]),
        content: "",
      },
      {
        label: "reserved hashes with seed",
        latest: lineageRows(["a", "b", "c"], ["AAAA", "BBBB", "CCCC"]),
        content: "a\nc",
        reserved: new Set(["DDDD"]),
        seed: 0x1f2e3d,
      },
    ];
    for (const testCase of cases) {
      const actual = alignToLatestLineage(
        testCase.content,
        testCase.latest,
        testCase.reserved ?? new Set(),
        0,
        0,
        testCase.seed,
      );
      const expected = referenceAlignToLatestLineage(
        testCase.content,
        testCase.latest,
        testCase.reserved ?? new Set(),
        0,
        0,
        testCase.seed,
      );
      expect(actual, testCase.label).toEqual(expected);
      for (const hash of actual.hashes) expect(HASH_RE.test(hash), testCase.label).toBe(true);
    }
  });

  it("matches the reference over seeded randomized lineage, duplicates and gaps", () => {
    const rng = mulberry32(0x4339);
    const alphabet = ["a", "b", "c", "d"];
    for (let trial = 0; trial < 140; trial++) {
      const prevTokens = Array.from(
        { length: Math.floor(rng() * 7) },
        () => alphabet[Math.floor(rng() * alphabet.length)]!,
      );
      const currTokens = Array.from(
        { length: Math.floor(rng() * 7) },
        () => alphabet[Math.floor(rng() * alphabet.length)]!,
      );
      const content = contentFromTokens(currTokens);
      const anchors = prevTokens.map((_, index) =>
        trial % 11 === 0 && index === 1 ? "!!" : anchorFor(index),
      );
      const lineNumbers =
        trial % 3 === 0
          ? prevTokens.map((_, index) => index + 1 + Math.floor(index / 2))
          : undefined;
      const latest = lineageRows(prevTokens, anchors, lineNumbers);
      const reserved = trial % 5 === 0 ? new Set([anchorFor(19)]) : new Set<string>();
      const seed = trial % 7 === 0 ? 0x433 : undefined;
      const actual = alignToLatestLineage(content, latest, reserved, 0, 0, seed);
      const expected = referenceAlignToLatestLineage(content, latest, reserved, 0, 0, seed);
      expect(actual).toEqual(expected);
      for (const hash of actual.hashes) expect(HASH_RE.test(hash)).toBe(true);
    }
  });

  it("blocks twin canons and retires unpaired anchors on a partial pairing", () => {
    const latest = lineageRows(
      ["a", "a", "a", "b"],
      ["AAAA", "BBBB", "CCCC", "DDDD"],
      undefined,
      false,
    );
    const actual = alignToLatestLineage("a\na\nb\n", latest);
    const expected = referenceAlignToLatestLineage("a\na\nb\n", latest);
    expect(actual).toEqual(expected);
    expect(actual.hashes[2]).toBe("DDDD");
    expect(actual.hashes).not.toContain("AAAA");
    expect(actual.hashes).not.toContain("BBBB");
    expect(actual.hashes).not.toContain("CCCC");
    expect([...actual.retired].sort()).toEqual(["AAAA", "BBBB", "CCCC"]);
  });

  it("keeps a complete duplicate pairing's carried anchors and empty retirement", () => {
    const latest = lineageRows(["a", "a"], ["AAAA", "BBBB"]);
    const actual = alignToLatestLineage("a\na", latest);
    const expected = referenceAlignToLatestLineage("a\na", latest);
    expect(actual).toEqual(expected);
    expect(actual.hashes).toEqual(["AAAA", "BBBB"]);
    expect(actual.lineIds).toEqual([1, 2]);
    expect([...actual.retired]).toEqual([]);
  });
});
