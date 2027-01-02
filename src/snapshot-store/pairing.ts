type LineDigest = string | number;

export interface LineDescriptor {
  lineNumber: number;
  canonHash: LineDigest;
}

/**
 * One line's pairing evidence: `canonHash` for the engine, `rawHash` for the homogeneous-run carry.
 * `rawHash` is absent on a legacy (pre-#188) lineage row, where the canon alone cannot prove the
 * run's one spelling — the carry then fails closed instead of inferring.
 */
export interface LineageLine extends LineDescriptor {
  rawHash?: LineDigest | undefined;
}

export interface AnchorPin {
  prevLine: number;
  currLine: number;
}

export interface PairingOptions {
  scanBudget?: number;
  /**
   * Zip the provably forced unique common prefix/suffix before the engine (default
   * `true`). `false` is the differential reference to the pre-trim full scan.
   */
  trim?: boolean;
}

interface LcsAlignment {
  /** True only when the interval has exactly one maximum pairing, i.e. every optimal pair is forced. */
  isUnique: boolean;
  pairs: [number, number][];
}

const MAX_LEAF_LINES = 2000;
const MAX_LEAF_CELLS = 4_000_000;
const MIN_SCAN_BUDGET = 100_000;
const BUDGET_LINES_FACTOR = 4;
const MAXIMAL_PAIRING_CAP = 2;

/** Dynamic scan budget: `MAX(100000, 4 * (prevLines + currLines))` (spec §5.1/§5.2). */
export function pairingScanBudget(prevCount: number, currCount: number): number {
  return Math.max(MIN_SCAN_BUDGET, BUDGET_LINES_FACTOR * (prevCount + currCount));
}

/**
 * Duplicate-canon evidence: a canon absent from a side's duplicate set occurs at most once there.
 * The unchanged common boundary runs whose pairs are forced have each canon unique in both whole
 * snapshots, and whole-side pins ask the same count==1 question, so duplicate sets answer exactly
 * without full count maps.
 *
 * Ref: docs/adr/0071-pairing-skips-forced-unchanged-boundary.md
 */
type CanonDuplicates = {
  prevDuplicates: Set<LineDigest>;
  currDuplicates: Set<LineDigest>;
};

function duplicateCanonsInRange(
  lines: readonly LineDescriptor[],
  startLine: number,
  endLine: number,
): Set<LineDigest> {
  const seen = new Set<LineDigest>();
  const duplicates = new Set<LineDigest>();
  for (let line = startLine; line <= endLine; line++) {
    const canonHash = lines[line - 1]!.canonHash;
    if (seen.has(canonHash)) duplicates.add(canonHash);
    else seen.add(canonHash);
  }
  return duplicates;
}

function wholeCanonDuplicates(
  prevLines: readonly LineDescriptor[],
  currLines: readonly LineDescriptor[],
): CanonDuplicates {
  return {
    prevDuplicates: duplicateCanonsInRange(prevLines, 1, prevLines.length),
    currDuplicates: duplicateCanonsInRange(currLines, 1, currLines.length),
  };
}

function boundaryCanonsMatch(
  prevLines: readonly LineDescriptor[],
  currLines: readonly LineDescriptor[],
): boolean {
  if (prevLines.length === 0 || currLines.length === 0) return false;
  return (
    prevLines[0]!.canonHash === currLines[0]!.canonHash ||
    prevLines[prevLines.length - 1]!.canonHash === currLines[currLines.length - 1]!.canonHash
  );
}

function forcedBoundaryRun(
  prevLines: readonly LineDescriptor[],
  currLines: readonly LineDescriptor[],
  duplicates: CanonDuplicates,
): { prefix: number; suffix: number } {
  const limit = Math.min(prevLines.length, currLines.length);
  if (limit === 0) return { prefix: 0, suffix: 0 };
  const { prevDuplicates, currDuplicates } = duplicates;
  const forced = (canonHash: LineDigest): boolean =>
    !prevDuplicates.has(canonHash) && !currDuplicates.has(canonHash);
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

/** First index whose value is `>= target` in an ascending array. */
function lowerBound(values: number[], target: number): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (values[mid]! < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

interface WeightedPin {
  prevLine: number;
  currLine: number;
  displacement: number;
}

class RankDisplacementIndex {
  private readonly sorted: number[];
  private readonly tree: Float64Array;

  constructor(values: number[]) {
    this.sorted = [...new Set(values)].sort((a, b) => a - b);
    this.tree = new Float64Array(this.sorted.length + 1);
    this.tree.fill(Infinity);
  }

  queryBelow(value: number): number {
    let idx = lowerBound(this.sorted, value);
    let best = Infinity;
    while (idx > 0) {
      const candidate = this.tree[idx]!;
      if (candidate < best) best = candidate;
      idx -= idx & -idx;
    }
    return best;
  }

  update(value: number, candidate: number): void {
    let idx = lowerBound(this.sorted, value) + 1;
    const size = this.sorted.length;
    while (idx <= size) {
      if (candidate < this.tree[idx]!) this.tree[idx] = candidate;
      idx += idx & -idx;
    }
  }
}

/**
 * Forward pass of the ∩LIS_minΔ DP (spec §3.4.3): for every pin, the length of the longest
 * strictly increasing `currLine` subsequence ending at it and the minimum total `|prevLine -
 * currLine|` displacement among those. Patience sorting fixes the lengths; per-rank Fenwick
 * indexes carry the displacement minima.
 */
function computeLengthAndMinDisplacement(pins: WeightedPin[]): {
  lengths: number[];
  displacements: number[];
} {
  const count = pins.length;
  const lengths: number[] = Array.from({ length: count }, () => 0);
  const displacements: number[] = Array.from({ length: count }, () => 0);
  if (count === 0) return { lengths, displacements };

  const tails: number[] = [];
  for (let i = 0; i < count; i++) {
    const currLine = pins[i]!.currLine;
    const slot = lowerBound(tails, currLine);
    lengths[i] = slot + 1;
    if (slot === tails.length) tails.push(currLine);
    else tails[slot] = currLine;
  }

  const rankValues: number[][] = Array.from({ length: tails.length }, () => []);
  for (let i = 0; i < count; i++) rankValues[lengths[i]! - 1]!.push(pins[i]!.currLine);
  const indexes = rankValues.map((values) => new RankDisplacementIndex(values));

  for (let i = 0; i < count; i++) {
    const pin = pins[i]!;
    const rank = lengths[i]!;
    let shortest = pin.displacement;
    if (rank > 1) {
      const predecessor = indexes[rank - 2]!.queryBelow(pin.currLine);
      if (predecessor !== Infinity) shortest += predecessor;
    }
    displacements[i] = shortest;
    indexes[rank - 1]!.update(pin.currLine, shortest);
  }

  return { lengths, displacements };
}

function pinDisplacement(pin: AnchorPin): number {
  return Math.abs(pin.prevLine - pin.currLine);
}

/**
 * Candidate Anchor Pins: a canon that occurs exactly once in `prev[pStart..pEnd]` and
 * exactly once in `curr[cStart..cEnd]` (spec §3.4.1). Every other line is duplicated or
 * absent on one side, so pairing it would guess.
 */
export function findUniquePins(
  prevLines: readonly LineDescriptor[],
  currLines: readonly LineDescriptor[],
  pStart: number,
  pEnd: number,
  cStart: number,
  cEnd: number,
  precomputed?: CanonDuplicates,
): AnchorPin[] {
  const prevDuplicates =
    precomputed?.prevDuplicates ?? duplicateCanonsInRange(prevLines, pStart, pEnd);
  const currDuplicates =
    precomputed?.currDuplicates ?? duplicateCanonsInRange(currLines, cStart, cEnd);
  const currPositions = new Map<LineDigest, number>();
  for (let c = cStart; c <= cEnd; c++) {
    currPositions.set(currLines[c - 1]!.canonHash, c);
  }
  const pins: AnchorPin[] = [];
  for (let p = pStart; p <= pEnd; p++) {
    const key = prevLines[p - 1]!.canonHash;
    if (prevDuplicates.has(key) || currDuplicates.has(key)) continue;
    const currLine = currPositions.get(key);
    if (currLine === undefined) continue;
    pins.push({ prevLine: p, currLine });
  }
  return pins;
}

/**
 * Unconditional intersection of every maximum-length, minimum-displacement increasing
 * subsequence of `pins` (spec §3.4.3). Pins arrive sorted by ascending `prevLine`; the
 * backward pass mirrors the forward pass over negated `currLine` coordinates.
 *
 * A pin belongs to the intersection iff it lies on a minimal-displacement LIS *and* no
 * other minimal-displacement pin shares its rank — otherwise a competing optimal
 * subsequence could bypass it.
 */
export function findStablePinBackbone(pins: AnchorPin[]): AnchorPin[] {
  const count = pins.length;
  if (count === 0) return [];

  const weighted: WeightedPin[] = pins.map((pin) => ({
    prevLine: pin.prevLine,
    currLine: pin.currLine,
    displacement: pinDisplacement(pin),
  }));
  const forward = computeLengthAndMinDisplacement(weighted);

  const reversed: WeightedPin[] = weighted
    .map((pin) => ({
      prevLine: pin.prevLine,
      currLine: -pin.currLine,
      displacement: pin.displacement,
    }))
    .reverse();
  const backward = computeLengthAndMinDisplacement(reversed);

  const lengths = forward.lengths;
  const displacements = forward.displacements;
  const suffixLengths: number[] = Array.from({ length: count }, () => 0);
  const suffixDisplacements: number[] = Array.from({ length: count }, () => 0);
  for (let i = 0; i < count; i++) {
    const j = count - 1 - i;
    suffixLengths[i] = backward.lengths[j]!;
    suffixDisplacements[i] = backward.displacements[j]!;
  }

  let bestLength = 0;
  for (let i = 0; i < count; i++) if (lengths[i]! > bestLength) bestLength = lengths[i]!;

  let bestDisplacement = Infinity;
  for (let i = 0; i < count; i++) {
    if (lengths[i]! + suffixLengths[i]! - 1 !== bestLength) continue;
    const total = displacements[i]! + suffixDisplacements[i]! - weighted[i]!.displacement;
    if (total < bestDisplacement) bestDisplacement = total;
  }

  const optimalAtRank = new Map<number, number>();
  const optimal: boolean[] = Array.from({ length: count }, () => false);
  for (let i = 0; i < count; i++) {
    if (lengths[i]! + suffixLengths[i]! - 1 !== bestLength) continue;
    const total = displacements[i]! + suffixDisplacements[i]! - weighted[i]!.displacement;
    if (total !== bestDisplacement) continue;
    optimal[i] = true;
    const rank = lengths[i]!;
    optimalAtRank.set(rank, (optimalAtRank.get(rank) ?? 0) + 1);
  }

  const stable: AnchorPin[] = [];
  for (let i = 0; i < count; i++) {
    if (!optimal[i]) continue;
    if (optimalAtRank.get(lengths[i]!) !== 1) continue;
    stable.push(pins[i]!);
  }
  return stable;
}

/**
 * Bounded leaf alignment (spec §3.4.4). Uniqueness is **embedding-level**: a pairing survives
 * only when it lies on every maximal traceback path, and an interval with more than one maximum
 * pairing pairs nothing (its lines stay UNPAIRED / RETIRED).
 *
 * `pairingCount` is the exact number of maximum pairings (embeddings) of the optimal LCS in the
 * sub-interval, capped at 2 so the decision stays polynomial. It deliberately counts neither
 * distinct canon strings nor DP orderings:
 * - A repeated canon that can be matched in two places counts twice, although the LCS string is
 *   the same: `[A, A, A]` vs `[A, A]` counts 3, not 1.
 */
export function computeLCSPaths(
  prevLines: readonly LineDescriptor[],
  currLines: readonly LineDescriptor[],
  pStart: number,
  pEnd: number,
  cStart: number,
  cEnd: number,
): LcsAlignment {
  const pCount = pEnd - pStart + 1;
  const cCount = cEnd - cStart + 1;
  const stride = cCount + 1;
  const suffix = new Int32Array((pCount + 1) * stride);
  const pairingCount = new Int32Array((pCount + 1) * stride);

  for (let i = pCount - 1; i >= 0; i--) {
    const pKey = prevLines[pStart - 1 + i]!.canonHash;
    const row = i * stride;
    const nextRow = row + stride;
    for (let j = cCount - 1; j >= 0; j--) {
      const cKey = currLines[cStart - 1 + j]!.canonHash;
      const diagonal = suffix[nextRow + j + 1]!;
      suffix[row + j] =
        pKey === cKey ? diagonal + 1 : Math.max(suffix[nextRow + j]!, suffix[row + j + 1]!);
    }
  }

  for (let i = pCount; i >= 0; i--) {
    for (let j = cCount; j >= 0; j--) {
      const index = i * stride + j;
      if (i === pCount || j === cCount) {
        pairingCount[index] = 1;
        continue;
      }
      const target = suffix[index]!;
      if (target === 0) {
        pairingCount[index] = 1;
        continue;
      }
      const diagonal = suffix[(i + 1) * stride + (j + 1)]!;
      const down = suffix[(i + 1) * stride + j]!;
      const right = suffix[i * stride + (j + 1)]!;
      const diagonalCount = pairingCount[(i + 1) * stride + (j + 1)]!;
      let total = 0;
      if (down === target) total += pairingCount[(i + 1) * stride + j]!;
      if (right === target) total += pairingCount[i * stride + (j + 1)]!;
      if (diagonal === target) total -= diagonalCount;
      const pKey = prevLines[pStart - 1 + i]!.canonHash;
      const cKey = currLines[cStart - 1 + j]!.canonHash;
      if (pKey === cKey && diagonal + 1 === target) total += diagonalCount;
      pairingCount[index] = total > MAXIMAL_PAIRING_CAP ? MAXIMAL_PAIRING_CAP : total;
    }
  }

  const isUnique = pairingCount[0] === 1;
  const pairs: [number, number][] = [];
  if (isUnique) {
    let i = 0;
    let j = 0;
    while (i < pCount && j < cCount) {
      const target = suffix[i * stride + j]!;
      if (target === 0) break;
      const diagonal = suffix[(i + 1) * stride + (j + 1)]!;
      const pKey = prevLines[pStart - 1 + i]!.canonHash;
      const cKey = currLines[cStart - 1 + j]!.canonHash;
      if (pKey === cKey && diagonal + 1 === target) {
        pairs.push([pStart + i, cStart + j]);
        i++;
        j++;
        continue;
      }
      if (diagonal === target) {
        i++;
        j++;
        continue;
      }
      if (suffix[(i + 1) * stride + j] === target) {
        i++;
        continue;
      }
      j++;
    }
  }

  return { isUnique, pairs };
}

/**
 * Fail-closed monotonicity assertion (spec §3.8): paired coordinates must be strictly
 * increasing in both snapshots, so a later previous line can never map to an earlier
 * current line.
 */
function assertMonotonicEntries(entries: Iterable<readonly [number, number]>): void {
  let lastCurr = 0;
  for (const [prev, curr] of entries) {
    if (curr <= lastCurr) {
      throw new Error(`Pairing monotonicity violation: ${prev} -> ${curr} <= ${lastCurr}`);
    }
    lastCurr = curr;
  }
}

function hasIncreasingPrevKeys(pairing: Map<number, number>): boolean {
  let lastPrev = Number.NEGATIVE_INFINITY;
  for (const prevLine of pairing.keys()) {
    if (prevLine <= lastPrev) return false;
    lastPrev = prevLine;
  }
  return true;
}

export function assertMonotonicPairing(pairing: Map<number, number>): void {
  if (hasIncreasingPrevKeys(pairing)) {
    assertMonotonicEntries(pairing);
    return;
  }
  assertMonotonicEntries([...pairing.entries()].sort((a, b) => a[0] - b[0]));
}

/**
 * Pair previous snapshot lines to current snapshot lines (spec §5.2), returning
 * `prevLineNumber -> currLineNumber`. Unpaired lines are omitted, which retires their
 * `line_id`s fail-closed downstream.
 */
function pairSnapshotsCore(
  prevLines: readonly LineDescriptor[],
  currLines: readonly LineDescriptor[],
  options?: PairingOptions,
): Map<number, number> {
  const pairing = new Map<number, number>();
  let duplicateEvidence: CanonDuplicates | undefined;
  const canonDuplicates = (): CanonDuplicates =>
    (duplicateEvidence ??= wholeCanonDuplicates(prevLines, currLines));
  let scanBudget = options?.scanBudget ?? pairingScanBudget(prevLines.length, currLines.length);

  function alignRecursive(
    pStart: number,
    pEnd: number,
    cStart: number,
    cEnd: number,
    reuseEvidence?: CanonDuplicates,
  ): void {
    if (pStart > pEnd || cStart > cEnd) return;

    const intervalLength = pEnd - pStart + 1 + (cEnd - cStart + 1);
    if (scanBudget < intervalLength) return;
    scanBudget -= intervalLength;

    const candidatePins = findUniquePins(
      prevLines,
      currLines,
      pStart,
      pEnd,
      cStart,
      cEnd,
      reuseEvidence,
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

    if (pCount > MAX_LEAF_LINES || cCount > MAX_LEAF_LINES || pCount * cCount > MAX_LEAF_CELLS) {
      return;
    }

    const lcs = computeLCSPaths(prevLines, currLines, pStart, pEnd, cStart, cEnd);
    if (lcs.isUnique) {
      for (const [prevLine, currLine] of lcs.pairs) pairing.set(prevLine, currLine);
    }
  }

  const boundaries =
    options?.trim !== false && boundaryCanonsMatch(prevLines, currLines)
      ? forcedBoundaryRun(prevLines, currLines, canonDuplicates())
      : { prefix: 0, suffix: 0 };
  if (boundaries.prefix === 0 && boundaries.suffix === 0) {
    alignRecursive(1, prevLines.length, 1, currLines.length, duplicateEvidence);
  } else {
    // Ref: docs/adr/0071-pairing-skips-forced-unchanged-boundary.md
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

export function pairSnapshots(
  prevLines: readonly LineDescriptor[],
  currLines: readonly LineDescriptor[],
  options?: PairingOptions,
): Map<number, number> {
  const pairing = pairSnapshotsCore(prevLines, currLines, options);
  assertMonotonicPairing(pairing);
  return pairing;
}
/**
 * Fill the gaps `pairSnapshots` leaves UNPAIRED when each side is one contiguous raw-uniform run.
 * No unique pin exists inside such a run, so the ordinal is the only reading left: the k-th copy
 * answers the k-th copy, a current tail allocates fresh, and prior overflow retires.
 *
 * Fail-closed gates: the CURRENT gap is raw-uniform by digest, and every PRIOR row of the gap
 * carries the run's canon AND its raw digest. The canon folds the edge whitespace class, so only
 * the raw digest separates `"    }"` from `"  }"`; an absent digest (a legacy row) is no evidence,
 * so the gap is skipped. Pairs are appended in order, so monotonicity still holds.
 */
function carryHomogeneousRuns(
  prev: readonly LineageLine[],
  curr: readonly LineageLine[],
  pairing: Map<number, number>,
  sortedEntries: Iterable<readonly [number, number]>,
): void {
  let lastPrev = 0;
  let lastCurr = 0;
  let lowerPrev = 0;
  let lowerCurr = 0;
  let remaining = pairing.size;
  const carryGap = (upperPrev: number, upperCurr: number): void => {
    const pStart = lowerPrev + 1;
    const pEnd = upperPrev - 1;
    const cStart = lowerCurr + 1;
    const cEnd = upperCurr - 1;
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
    if (upperPrev <= lastPrev || upperCurr <= lastCurr) {
      throw new Error(
        `Pairing monotonicity violation: ${upperPrev} -> ${upperCurr} <= ${lastCurr}`,
      );
    }
    lastPrev = upperPrev;
    lastCurr = upperCurr;
    lowerPrev = upperPrev;
    lowerCurr = upperCurr;
  };
  for (const [prevLine, currLine] of sortedEntries) {
    if (remaining-- <= 0) break;
    carryGap(prevLine, currLine);
  }
  carryGap(prev.length + 1, curr.length + 1);
}

/**
 * Pair a prior lineage against freshly-read lines: the pin-bounded engine first, then the
 * homogeneous-run ordinal carry for the gaps it leaves UNPAIRED. A pair the engine proved is never
 * overridden — the carry only fills gaps — and an ambiguous, mixed-spelling, or legacy-NULL gap
 * stays unpaired, so those anchors retire fail-closed.
 */
export function pairLineage(
  prev: readonly LineageLine[],
  curr: readonly LineageLine[],
  options?: PairingOptions,
): Map<number, number> {
  const pairing = pairSnapshotsCore(prev, curr, options);
  const carry = pairing.size !== prev.length;
  if (hasIncreasingPrevKeys(pairing)) {
    assertMonotonicEntries(pairing);
    if (carry) carryHomogeneousRuns(prev, curr, pairing, pairing);
    return pairing;
  }
  const sortedEntries = [...pairing.entries()].sort((a, b) => a[0] - b[0]);
  assertMonotonicEntries(sortedEntries);
  if (carry) carryHomogeneousRuns(prev, curr, pairing, sortedEntries);
  return pairing;
}
