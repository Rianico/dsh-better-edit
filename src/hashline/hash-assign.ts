/**
 * HashAssign — deep module owning hash assignment.
 *
 * Owns the allocation invariant: every line gets a unique `HASH_LEN`-character anchor derived
 * from its RAW bytes via xxHash + probe-stride (#138), seeded by the file's canonical absolute
 * path, with the all-digit spellings reserved so a bare anchor never looks like a line number.
 * `canon` is the alignment/verification digest, never the identity function.
 *
 * The raw geometry (`HASH_LEN`, `ALPH`, `HASH_SPACE`, the caps) lives in the leaf
 * `./geometry.js`, which this module re-exports so every consumer keeps one import path.
 * `./anchor-space.js` owns the occupancy bitset and the probe walk.
 */
import xxhash from "xxhash-wasm";
import { splitLines } from "../utils.js";
import { DomainError } from "../domain-errors.js";
import {
  findFreeSlotTracked,
  newSparseOccupancy,
  isOccupied,
  markOccupied,
  occupancyFrom,
  type Occupancy,
} from "./anchor-space.js";
import {
  ALPH,
  ANCHOR_LEN,
  DIGIT_ALPHABET_BASE,
  DIGIT_SPELLING_COUNT,
  HASH_LEN,
  HASH_PROBE_STRIDE,
  HASH_SEP,
  HASH_SPACE,
  MAX_HASH_LINES,
  SERVED_MAX_LINES,
  USABLE_HASH_SPACE,
} from "./geometry.js";

export {
  ALPH,
  ANCHOR_LEN,
  DIGIT_ALPHABET_BASE,
  DIGIT_SPELLING_COUNT,
  HASH_LEN,
  HASH_PROBE_STRIDE,
  HASH_SEP,
  HASH_SPACE,
  MAX_HASH_LINES,
  SERVED_MAX_LINES,
  USABLE_HASH_SPACE,
};
export type Hasher = {
  h32(input: string, seed?: number): number;
  h64ToString(input: string, seed?: bigint): string;
};
let hasher: Hasher | null = null;
export function getH(): Hasher {
  if (hasher) return hasher;
  throw new Error(
    "xxhash-wasm hasher not initialized; await initHasher() before calling hashline APIs.",
  );
}
const hasherP: Promise<Hasher> = xxhash()
  .then((h) => {
    // SAFETY: `xxhash()` resolves the package's own hasher object, whose declaration types the
    hasher = h as unknown as Hasher;
    return hasher;
  })
  .catch((err: unknown) => {
    console.error("xxhash-wasm initialization failed:", err);
    throw err;
  });
export function initHasher(): Promise<Hasher> {
  return hasherP;
}
const XXH32_P1 = 2654435761;
const XXH32_P2 = 2246822519;
const XXH32_P3 = 3266489917;
const XXH32_P4 = 668265263;
const XXH32_P5 = 374761393;

function rotl32(x: number, r: number): number {
  return (x << r) | (x >>> (32 - r)) | 0;
}

/**
 * Pure-JS XXH32 over ASCII only, bit-exact with xxhash-wasm `h32` (unsigned). Returns -1 when
 * any UTF-16 code unit exceeds 0x7f so the caller falls back to wasm; lane and tail reads check
 * the loaded code units directly.
 */
export function xxh32Ascii(input: string, seed = 0): number {
  const len = input.length;
  const s = seed >>> 0;
  let p = 0;
  let h: number;
  if (len >= 16) {
    let v1 = (s + XXH32_P1 + XXH32_P2) | 0;
    let v2 = (s + XXH32_P2) | 0;
    let v3 = s | 0;
    let v4 = (s - XXH32_P1) | 0;
    const limit = len - 16;
    do {
      let a = input.charCodeAt(p);
      let b = input.charCodeAt(p + 1);
      let c = input.charCodeAt(p + 2);
      let d = input.charCodeAt(p + 3);
      if ((a | b | c | d) > 0x7f) return -1;
      v1 = Math.imul(
        rotl32((v1 + Math.imul(a | (b << 8) | (c << 16) | (d << 24), XXH32_P2)) | 0, 13),
        XXH32_P1,
      );
      p += 4;
      a = input.charCodeAt(p);
      b = input.charCodeAt(p + 1);
      c = input.charCodeAt(p + 2);
      d = input.charCodeAt(p + 3);
      if ((a | b | c | d) > 0x7f) return -1;
      v2 = Math.imul(
        rotl32((v2 + Math.imul(a | (b << 8) | (c << 16) | (d << 24), XXH32_P2)) | 0, 13),
        XXH32_P1,
      );
      p += 4;
      a = input.charCodeAt(p);
      b = input.charCodeAt(p + 1);
      c = input.charCodeAt(p + 2);
      d = input.charCodeAt(p + 3);
      if ((a | b | c | d) > 0x7f) return -1;
      v3 = Math.imul(
        rotl32((v3 + Math.imul(a | (b << 8) | (c << 16) | (d << 24), XXH32_P2)) | 0, 13),
        XXH32_P1,
      );
      p += 4;
      a = input.charCodeAt(p);
      b = input.charCodeAt(p + 1);
      c = input.charCodeAt(p + 2);
      d = input.charCodeAt(p + 3);
      if ((a | b | c | d) > 0x7f) return -1;
      v4 = Math.imul(
        rotl32((v4 + Math.imul(a | (b << 8) | (c << 16) | (d << 24), XXH32_P2)) | 0, 13),
        XXH32_P1,
      );
      p += 4;
    } while (p <= limit);
    h = (rotl32(v1, 1) + rotl32(v2, 7) + rotl32(v3, 12) + rotl32(v4, 18)) | 0;
  } else {
    h = (s + XXH32_P5) | 0;
  }
  h = (h + len) | 0;
  while (p + 4 <= len) {
    const a = input.charCodeAt(p);
    const b = input.charCodeAt(p + 1);
    const c = input.charCodeAt(p + 2);
    const d = input.charCodeAt(p + 3);
    if ((a | b | c | d) > 0x7f) return -1;
    h = Math.imul(
      rotl32((h + Math.imul(a | (b << 8) | (c << 16) | (d << 24), XXH32_P3)) | 0, 17),
      XXH32_P4,
    );
    p += 4;
  }
  while (p < len) {
    const c = input.charCodeAt(p);
    if (c > 0x7f) return -1;
    h = Math.imul(rotl32((h + Math.imul(c, XXH32_P5)) | 0, 11), XXH32_P1);
    p++;
  }
  h ^= h >>> 15;
  h = Math.imul(h, XXH32_P2);
  h ^= h >>> 13;
  h = Math.imul(h, XXH32_P3);
  h ^= h >>> 16;
  return h >>> 0;
}

export function xxh32(input: string, seed = 0): number {
  const hasher = getH();
  const ascii = xxh32Ascii(input, seed);
  if (ascii >= 0) return ascii;
  return hasher.h32(input, seed) >>> 0;
}
export function contentChecksum(content: string): string {
  return getH().h64ToString(content);
}

const ALPH_SAFE = ALPH.replace(/-/g, "\\-");
export const ALPH_RE = new RegExp(`^[${ALPH_SAFE}]+$`);
export const HASH_CLASS = `[${ALPH_SAFE}]{${HASH_LEN}}`;
export const HASH_RE = new RegExp(`^${HASH_CLASS}$`);

/**
 * The documented content-only fallback base index — no file seed, so callers that name no path
 * (direct unit use, a pathless caller) keep the low-band truncation that generation 1 had.
 * A path-bound caller goes through `lineBaseIndex(line, seed)`.
 */
export function lineBaseIndex(line: string, seed?: number): number {
  const mixed = seed === undefined ? xxh32(line) >>> 14 : xxh32(line, seed) >>> 0;
  return mixed % HASH_SPACE;
}

/** The seed for one file: `xxh32` of its canonical absolute path. */
export function anchorSeedForPath(canonicalAbsolutePath: string): number {
  return xxh32(canonicalAbsolutePath) >>> 0;
}

/**
 * Every index whose base-62 spelling is all digits (`0`..`9`): reserved, never served. Derived
 * from the alphabet's digit tail and the live width, so the set is right for any geometry.
 */
export const DIGIT_RESERVED_INDICES: readonly number[] = buildDigitReservedIndices();

const DIGIT_RESERVED_BITS = occupancyFrom(HASH_SPACE, DIGIT_RESERVED_INDICES);
const DIGIT_RESERVED_COUNT = DIGIT_RESERVED_INDICES.length;

/** The ONE occupancy initializer every allocation path uses: sparse with the shared reserved band. */
function newOccupancy(expectedCount?: number): Occupancy {
  return newSparseOccupancy(
    HASH_SPACE,
    DIGIT_RESERVED_BITS,
    DIGIT_RESERVED_COUNT,
    undefined,
    expectedCount,
  );
}

function buildDigitReservedIndices(): number[] {
  const digitCount = ALPH.length - DIGIT_ALPHABET_BASE;
  const total = digitCount ** HASH_LEN;
  const out: number[] = [];
  out.length = total;
  for (let n = 0; n < total; n++) {
    let idx = 0;
    let rest = n;
    for (let j = 0; j < HASH_LEN; j++) {
      idx += (DIGIT_ALPHABET_BASE + (rest % digitCount)) * ALPH.length ** j;
      rest = Math.floor(rest / digitCount);
    }
    out[n] = idx;
  }
  return out;
}

export class AnchorSpaceExhaustedError extends DomainError<"E_LARGE_FILE"> {
  readonly retiredCount: number;
  readonly servedCount: number;
  constructor(retiredCount: number, servedCount: number) {
    super("E_LARGE_FILE", { limitKind: "hash-space", limit: MAX_HASH_LINES });
    this.name = "AnchorSpaceExhaustedError";
    this.retiredCount = retiredCount;
    this.servedCount = servedCount;
  }
}

/**
 * The ONE anchor-space-exhaustion test, owned by the error's own module: "is this
 * exhaustion?" (a typing question).
 *
 * WHY single: the classification lives beside the error it classifies, and no site keeps a private
 * copy — the two translate blocks below ask exactly this question, and the promotion sites ask its
 * strict subset (`isPromotableAnchorSpaceExhaustion`). Each of the five sites used to carry its own
 * copy (or an inline variant) of the test; a rewording of the allocator's probe message in one copy
 * would silently change a decision at the others, and the failure mode is a raw `Error` reaching
 * the model instead of the typed refusal.
 */
export function isAnchorSpaceExhaustion(e: unknown): boolean {
  if (e instanceof AnchorSpaceExhaustedError) return true;
  return (
    e instanceof Error &&
    (e.message.includes("probing failed over") || e.message.includes("Cannot allocate"))
  );
}

/**
 * Promotion's narrower question: is this an exhaustion that clearing retired anchors and
 * retrying could actually cure?
 *
 * WHY a second predicate, not the one above: `isAnchorSpaceExhaustion` answers "is this
 * exhaustion" — a typing question, asked by the two translate blocks that must turn any
 * allocator wording into the typed `E_LARGE_FILE`. Promotion asks a different question, and the
 * two answers differ on every refusal whose subject is the file's line count rather than the
 * anchor space: exhaustion and the line cap are the same diagnosis (a file too long to hash),
 * but promotion cannot out-grow the line cap, because the retry re-reads the same oversized file
 * and throws the identical error — with this `(session, path)`'s retired anchors now cleared, so
 */
export function isPromotableAnchorSpaceExhaustion(e: unknown): boolean {
  if (e instanceof AnchorSpaceExhaustedError) return true;
  return e instanceof Error && e.message.includes("probing failed over");
}

if (HASH_LEN !== 4) {
  throw new Error(`Anchor materialization hardcodes four digits; HASH_LEN is ${HASH_LEN}.`);
}
const ALPH_CODES = Uint8Array.from(ALPH, (char, index) => {
  const code = char.charCodeAt(0);
  if (code > 0xff) {
    throw new Error(
      `Anchor materialization packs char codes into a Uint8Array; ALPH[${index}] is above U+00FF.`,
    );
  }
  return code;
});

export function idxToHash(idx: number): string {
  const base = ALPH.length;
  const d0 = ALPH_CODES[idx % base]!;
  idx = (idx / base) | 0;
  const d1 = ALPH_CODES[idx % base]!;
  idx = (idx / base) | 0;
  const d2 = ALPH_CODES[idx % base]!;
  idx = (idx / base) | 0;
  const d3 = ALPH_CODES[idx % base]!;
  return String.fromCharCode(d3, d2, d1, d0);
}

/** Direct materialization; the former spelling memo is retired with the char-code table (#384). */
export function hashAt(idx: number): string {
  return idxToHash(idx);
}

export const HL_PREFIX_PLUS_RE = new RegExp(`^\\+${HASH_CLASS}│`);
export const HL_PREFIX_MINUS_RE = new RegExp(`^-(?:${HASH_CLASS}│| {${ANCHOR_LEN}}│)`);
export const HL_BARE_PREFIX_RE = new RegExp(`^\\s*(${HASH_CLASS})│`);

/**
 * CANON_VERSION 4 (issue #135): the canon is trim-only. It strips ONE leading and ONE trailing run of
 * the frozen 28-code-point whitespace class below and never an interior run, so intra-line whitespace
 * is significant: a foreign writer that rewrites whitespace inside a line — inside a string literal
 * too, `"a b"` -> `"ab"` — changes the canon, `canonDigest` no longer reproduces the digest the lease
 * recorded, pairing breaks and the edit rejects fail-closed.
 * Prior versions: v2 stripped every ASCII whitespace run anywhere in the line (docs/adr/0002), which
 * folded `"a b"` into `"ab"` and let a stale anchor overwrite the other writer's bytes.
 */
export const CANON_VERSION = 4;

/**
 * ANCHOR_GENERATION 3 — the anchor-derivation generation. It covers exactly the pieces that
 * decide WHICH spelling a raw line derives:
 *  1. the base index: the line's RAW bytes, seeded by the file's canonical absolute path
 *     (`anchorSeedForPath` -> `lineBaseIndex`). Generation 2 was content-only, so identical
 *     bytes in two files shared spellings;
 *  2. the width and space (`HASH_LEN`, `ALPH`, `HASH_SPACE`) together with the reserved
 *     all-digit spellings. Generation 2 served narrower, unreserved anchors over a smaller space;
 *  3. the probe stride (`HASH_PROBE_STRIDE`).
 * Bump it whenever any of those change. Generation 1 seeded identity on the canonicalised line.
 */
export const ANCHOR_GENERATION = 3;

/** The frozen 28-code-point whitespace class (ADR-0002, extended by ADR-0040). */
const CANON_CODE_POINTS = [
  0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x0020, 0x0085, 0x00a0, 0x1680, 0x2000, 0x2001, 0x2002,
  0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f,
  0x3000, 0x200e, 0x200f, 0xfeff,
] as const;
const CANON_CLASS = CANON_CODE_POINTS.map((cp) => `\\u${cp.toString(16).padStart(4, "0")}`).join(
  "",
);
/**
 * Anchored and trim-only (issue #135): each class matches one run at an EDGE, never an interior one.
 * The old unanchored global class stripped interior runs, folding `"a b"` into `"ab"`.
 */
const CANON_LEAD_RE = new RegExp(`^[${CANON_CLASS}]+`);
const CANON_TRAIL_RE = new RegExp(`[${CANON_CLASS}]+$`);

export function canon(line: string): string {
  return line.replace(CANON_LEAD_RE, "").replace(CANON_TRAIL_RE, "");
}
/**
 * Single definition of `served_leases.canon_hash` / `line_lineage.canon_hash` (CP2): the
 * ALIGNMENT and VERIFICATION digest — "is this the same line after a reformat?" — and never anchor
 * identity. `lineHashesPure`/`mapStableHashes` seed on raw bytes (#138), so a canon-equal rewrite
 * keeps pairing while the anchor rotates with the bytes.
 */
export function canonDigestU32(line: string): number {
  return xxh32(canon(line));
}

export function canonDigest(line: string): string {
  return String(canonDigestU32(line));
}

/**
 * SAFETY: the raw-line digest — the exact value packed `raw_hash` persists (#188). The trim-only
 * canon folds the edge whitespace class, so `"    }"` and `"  }"` share one canon digest while
 * remaining byte-distinct lines with distinct anchors; the ordinal carry compares raw digests so
 * it can prove a prior run holds ONE spelling. Missing raw evidence fails closed.
 */
export function rawDigestU32(line: string): number {
  return xxh32(line);
}

export function rawDigest(line: string): string {
  return String(rawDigestU32(line));
}

/** Fused canon+raw digests, bit-exact with the separate functions; unmodified lines hash once. */
export function lineDigestsU32(line: string): { canonHash: number; rawHash: number } {
  const rawHash = xxh32(line);
  const canonical = canon(line);
  return { canonHash: canonical === line ? rawHash : xxh32(canonical), rawHash };
}

export function fillLineDigests(
  lines: readonly string[],
  canonOut: Uint32Array,
  rawOut: Uint32Array,
): void {
  if (canonOut.length !== lines.length || rawOut.length !== lines.length) {
    throw new Error(
      `fillLineDigests requires one canon and raw slot per line, got ` +
        `${canonOut.length} canon, ${rawOut.length} raw, ${lines.length} lines.`,
    );
  }
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const { canonHash, rawHash } = lineDigestsU32(line);
    canonOut[index] = canonHash;
    rawOut[index] = rawHash;
  }
}

function getCanon(cache: Map<string, string>, line: string): string {
  let v = cache.get(line);
  if (v !== undefined) return v;
  v = canon(line);
  cache.set(line, v);
  return v;
}
/**
 * `probeCursors` remembers, per base index, where that base's own stride walk stopped, so a
 * repeated base skips the chain it already filled instead of rescanning it from the base.
 *
 * WHY per base and not one cursor per run: a shared cursor starts at zero, so the first collision
 * of a run used to probe from index 0 and serve `AAAA` — a spelling unrelated to the line's bytes,
 * and under the stride's periodicity a `max(cursor, base)` clamp rescans a base's chain once the
 * cursor wraps, which is quadratic (#327). Keyed by base, the walk starts at that base's own chain
 * position and stays O(1) amortized.
 */
function assignHash(used: Occupancy, baseIdx: number, probeCursors: Map<number, number>): string {
  if (!isOccupied(used, baseIdx)) {
    markOccupied(used, baseIdx);
    return hashAt(baseIdx);
  }
  const start = probeCursors.get(baseIdx) ?? baseIdx;
  const nextIdx = findFreeSlotTracked(HASH_SPACE, HASH_PROBE_STRIDE, used, start);
  if (nextIdx === undefined) {
    throw new Error(
      `Anchor space exhausted — probing failed over ${MAX_HASH_LINES} slots (reserved full).`,
    );
  }
  markOccupied(used, nextIdx);
  probeCursors.set(baseIdx, nextIdx + HASH_PROBE_STRIDE);
  return hashAt(nextIdx);
}
export function lineHashesPure(
  content: string,
  reservedHashes: ReadonlySet<string> = new Set(),
  retiredCount?: number,
  servedCount?: number,
  seed?: number,
): string[] {
  const lines = splitLines(content);
  const hashes: string[] = [];
  hashes.length = lines.length;
  const used = newOccupancy(lines.length + reservedHashes.size);
  for (const hash of reservedHashes) markHashUsed(used, hash);
  const probeCursors = new Map<number, number>();
  try {
    for (let i = 0; i < lines.length; i++) {
      const baseIdx = lineBaseIndex(lines[i]!, seed);
      const h = assignHash(used, baseIdx, probeCursors);
      hashes[i] = h;
    }
  } catch (e: unknown) {
    if (e instanceof AnchorSpaceExhaustedError) throw e;
    if (isAnchorSpaceExhaustion(e)) {
      const rc = retiredCount ?? reservedHashes.size;
      const sc = servedCount ?? 0;
      throw new AnchorSpaceExhaustedError(rc, sc);
    }
    throw e;
  }
  return hashes;
}

/**
 * Fresh allocation for a line set whose paired lines already own an anchor: every entry of
 * `carried` (1-based line number -> anchor) is served as-is, and every other line takes the same
 * raw-byte-derived anchor `lineHashesPure` would give it, probing around the used slots.
 *
 * `blocked` is the caller's reservation: session-retired anchors, and the prior anchors alignment
 * retired as duplicates, so a fresh line can never reclaim a spelling a lease still names. Every
 * carried anchor joins that reservation too, so a caller cannot hand out a duplicate.
 *
 * `seed` binds fresh allocation to the file; a path-bound caller must pass it. Optional only so
 * pathless unit use keeps the content-only fallback (required cannot follow optional params).
 */
export function lineHashesAligned(
  content: string,
  carried: ReadonlyMap<number, string>,
  blocked: ReadonlySet<string> = new Set(),
  reservedCount?: number,
  servedCount?: number,
  seed?: number,
): string[] {
  const lines = splitLines(content);
  const hashes: string[] = [];
  hashes.length = lines.length;
  const used = newOccupancy(lines.length + blocked.size + carried.size);
  for (const hash of blocked) markHashUsed(used, hash);
  for (const anchor of carried.values()) markHashUsed(used, anchor);
  const probeCursors = new Map<number, number>();
  try {
    for (let i = 0; i < lines.length; i++) {
      const carriedHash = carried.get(i + 1);
      if (carriedHash !== undefined) {
        hashes[i] = carriedHash;
        continue;
      }
      const baseIdx = lineBaseIndex(lines[i]!, seed);
      hashes[i] = assignHash(used, baseIdx, probeCursors);
    }
  } catch (e: unknown) {
    if (e instanceof AnchorSpaceExhaustedError) throw e;
    if (isAnchorSpaceExhaustion(e)) {
      const rc = reservedCount ?? blocked.size;
      const sc = servedCount ?? 0;
      throw new AnchorSpaceExhaustedError(rc, sc);
    }
    throw e;
  }
  return hashes;
}
const ALPHA_INDEX = new Int16Array(256).fill(-1);
for (let alphaIndex = 0; alphaIndex < ALPH.length; alphaIndex++) {
  ALPHA_INDEX[ALPH.charCodeAt(alphaIndex)] = alphaIndex;
}

/** Inverse of `idxToHash`: the anchor-space index, or -1 when any of the four characters is not in `ALPH`. */
export function hashToIndex(hash: string): number {
  let idx = 0;
  for (let j = 0; j < HASH_LEN; j++) {
    const code = hash.charCodeAt(j);
    const charIdx = code < 256 ? ALPHA_INDEX[code]! : -1;
    if (charIdx < 0) return -1;
    idx = idx * ALPH.length + charIdx;
  }
  return idx;
}
function nearestNew(candidates: number[], target: number): number {
  let lo = 0;
  let hi = candidates.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (candidates[mid]! < target) lo = mid + 1;
    else hi = mid;
  }
  const left = lo - 1;
  const right = lo;
  if (
    left >= 0 &&
    (right >= candidates.length || target - candidates[left]! <= candidates[right]! - target)
  ) {
    return left;
  }
  return right < candidates.length ? right : -1;
}
/**
 * Stable mapping: survivors keep their anchor, new lines allocate around them.
 *
 * `seed` has the same contract as `lineHashesAligned`'s — path-bound callers must pass the file's
 * seed, and omission is the documented pathless fallback only.
 */
export function mapStableHashes(
  oldContent: string,
  oldHashes: string[],
  newContent: string,
  removedHashes?: Set<string>,
  reservedHashes: ReadonlySet<string> = new Set(),
  retiredCount?: number,
  servedCount?: number,
  seed?: number,
): string[] {
  const oldLines = splitLines(oldContent);
  const newLines = splitLines(newContent);
  const newHashes: string[] = [];
  newHashes.length = newLines.length;
  const used = newOccupancy(
    newLines.length + oldHashes.length + (removedHashes?.size ?? 0) + reservedHashes.size,
  );
  const probeCursors = new Map<number, number>();
  const canonCache = new Map<string, string>();
  const removed = removedHashes ?? new Set<string>();
  const blocked = new Set(reservedHashes);
  for (const hash of removed) blocked.add(hash);
  const oldHashIndex = new Map<string, number>();
  for (let i = 0; i < oldHashes.length; i++) {
    const hash = oldHashes[i]!;
    oldHashIndex.set(hash, i);
    const idx = hashToIndex(hash);
    if (idx >= 0) markOccupied(used, idx);
  }
  const removedIndexes = new Set<number>();
  for (const hash of removed) {
    const idx = oldHashIndex.get(hash);
    if (idx !== undefined) removedIndexes.add(idx);
  }
  for (const hash of blocked) markHashUsed(used, hash);
  let spanStart = oldLines.length;
  let spanEnd = -1;
  for (const idx of removedIndexes) {
    if (idx < spanStart) spanStart = idx;
    if (idx > spanEnd) spanEnd = idx;
  }
  const spanLen = spanEnd >= spanStart ? spanEnd - spanStart + 1 : 0;
  const replacementLen = newLines.length - oldLines.length + spanLen;
  const shiftAfterSpan = spanEnd >= spanStart ? replacementLen - spanLen : 0;
  const survivors: { index: number; hash: string }[] = [];
  for (let i = 0; i < oldLines.length; i++) {
    const entry = { index: i, hash: oldHashes[i]! };
    if (!removedIndexes.has(i)) survivors.push(entry);
  }
  const newByContent = new Map<string, number[]>();
  for (let i = 0; i < newLines.length; i++) {
    const key = getCanon(canonCache, newLines[i]!);
    const list = newByContent.get(key);
    if (list) list.push(i);
    else newByContent.set(key, [i]);
  }
  for (const entry of survivors) {
    const candidates = newByContent.get(getCanon(canonCache, oldLines[entry.index]!));
    if (!candidates || candidates.length === 0) continue;
    const target = entry.index > spanEnd ? entry.index + shiftAfterSpan : entry.index;
    const pos = nearestNew(candidates, target);
    if (pos < 0) continue;
    const newIdx = candidates.splice(pos, 1)[0]!;
    newHashes[newIdx] = entry.hash;
    markHashUsed(used, entry.hash);
  }
  try {
    for (let i = 0; i < newLines.length; i++) {
      if (newHashes[i]) continue;
      const baseIdx = lineBaseIndex(newLines[i]!, seed);
      const h = assignHash(used, baseIdx, probeCursors);
      newHashes[i] = h;
    }
  } catch (e: unknown) {
    if (e instanceof AnchorSpaceExhaustedError) throw e;
    if (isAnchorSpaceExhaustion(e)) {
      const rc = retiredCount ?? reservedHashes.size;
      const sc = servedCount ?? 0;
      throw new AnchorSpaceExhaustedError(rc, sc);
    }
    throw e;
  }
  return newHashes;
}

function markHashUsed(used: Occupancy, hash: string): void {
  const idx = hashToIndex(hash);
  if (idx >= 0) markOccupied(used, idx);
}
