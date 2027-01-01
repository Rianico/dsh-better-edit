/**
 * Anchor space — the occupancy set and the probe walk, over a caller-supplied space.
 *
 * Kept apart from the allocator so the walk's coverage properties are testable on a synthetic
 * space small enough to enumerate. Imports nothing: no alphabet, no width, no hashing.
 *
 * Two occupancy shapes share one interface: a sparse open-addressed index set for ordinary edit
 * paths (no 1.85 MB bitset per allocation) and the dense bitset for cold-start/count-only uses and
 * as the promotion fallback near saturation (#453). Ref: docs/absorption-plan.md 2026-12-30 Phase 2.
 */

/** Number of 32-bit words needed to hold `space` occupancy slots. */
export function bitsetWords(space: number): number {
  return Math.ceil(space / 32);
}

/** One allocation helper so the bitset owner is a single source in this module. */
function allocateWords(length: number): Uint32Array {
  return new Uint32Array(length);
}

export function isSlotUsed(bits: Uint32Array, idx: number): boolean {
  return ((bits[idx >>> 5]! >>> (idx & 31)) & 1) !== 0;
}

export function markSlot(bits: Uint32Array, idx: number): void {
  bits[idx >>> 5]! |= 1 << (idx & 31);
}

/** A fresh occupancy bitset with every `reserved` slot marked used. */
export function occupancyFrom(space: number, reserved: Iterable<number>): Uint32Array {
  const bits = allocateWords(bitsetWords(space));
  for (const idx of reserved) markSlot(bits, idx);
  return bits;
}

const SPARSE_INDEX_EMPTY = 0xffff_ffff;

export interface SparseUsedIndexSet {
  table: Uint32Array;
  size: number;
  promoteAt: number;
}

/**
 * The allocation occupancy and its set-bit count travel together so a full space answers in
 * constant time instead of sweeping every slot. `markOccupied` is the only counter writer and
 * is idempotent-guarded, so the count cannot drift from the slots it counts.
 */
export interface Occupancy {
  bits: Uint32Array;
  count: number;
  /** Sparse mode: non-reserved occupied slots; `undefined` once promoted to the dense bitset. */
  sparse?: SparseUsedIndexSet | undefined;
  /** Immutable reserved band checked by predicate while sparse; present in both modes. */
  reservedBits?: Uint32Array | undefined;
  /** The synthetic space size; required for promotion in sparse mode. */
  space?: number | undefined;
}

function sparseSlot(table: Uint32Array, idx: number): number {
  return (Math.imul(idx, 2654435761) >>> 0) & (table.length - 1);
}

function sparseHas(set: SparseUsedIndexSet, idx: number): boolean {
  const { table } = set;
  const mask = table.length - 1;
  let slot = sparseSlot(table, idx);
  for (;;) {
    const value = table[slot]!;
    if (value === SPARSE_INDEX_EMPTY) return false;
    if (value === idx) return true;
    slot = (slot + 1) & mask;
  }
}

function sparseInsertRaw(table: Uint32Array, idx: number): void {
  const mask = table.length - 1;
  let slot = sparseSlot(table, idx);
  while (table[slot] !== SPARSE_INDEX_EMPTY) slot = (slot + 1) & mask;
  table[slot] = idx;
}

function sparseGrow(set: SparseUsedIndexSet): void {
  const grown = allocateWords(set.table.length * 2).fill(SPARSE_INDEX_EMPTY);
  for (const idx of set.table) {
    if (idx !== SPARSE_INDEX_EMPTY) sparseInsertRaw(grown, idx);
  }
  set.table = grown;
}

/** Cross-over where the sparse table meets the dense bitset (empty slots up to 131k entries). */
export function defaultPromoteAt(space: number): number {
  const words = bitsetWords(space);
  return words <= 1 ? 1 : 2 ** Math.floor(Math.log2(words)) / 2;
}

/**
 * Largest sparse index table a construction hint may allocate: 2× the production promotion
 * threshold, the table length 131,072 entries need at 50% load.
 */
export const SPARSE_TABLE_MAX_SLOTS = 262_144;
const SPARSE_TABLE_MIN_SLOTS = 16;

/**
 * Power-of-two sparse table size for `expectedCount` entries: at least twice the hint so the
 * table does not grow while those entries arrive (50% load), floored at the 16-slot default and
 * capped at `SPARSE_TABLE_MAX_SLOTS`.
 */
function sparseTableSlots(expectedCount: number): number {
  const wanted = Math.max(1, expectedCount) * 2;
  let slots = SPARSE_TABLE_MIN_SLOTS;
  while (slots < wanted && slots < SPARSE_TABLE_MAX_SLOTS) slots *= 2;
  return slots;
}

/**
 * A sparse occupancy seeded with an immutable reserved band. The reserved bitset is shared, never
 * cloned; sparse insertions are tracked in the open-addressed table until `promoteAt`, then the
 * dense bitset is allocated once (near-saturation fallback). An `expectedCount` hint pre-sizes
 * the table to its final power of two so the expected entries never trigger growth; no hint keeps
 * the exact 16-slot default.
 */
export function newSparseOccupancy(
  space: number,
  reservedBits: Uint32Array,
  reservedCount: number,
  promoteAt: number = defaultPromoteAt(space),
  expectedCount?: number,
): Occupancy {
  const slots =
    expectedCount === undefined ? SPARSE_TABLE_MIN_SLOTS : sparseTableSlots(expectedCount);
  return {
    bits: allocateWords(0),
    count: reservedCount,
    sparse: {
      table: allocateWords(slots).fill(SPARSE_INDEX_EMPTY),
      size: 0,
      promoteAt,
    },
    reservedBits,
    space,
  };
}

/**
 * Raise a still-sparse occupancy's table to the final power of two for `expectedCount` entries,
 * rehashing any entries already present. Never shrinks, never allocates the dense bitset, and is
 * a no-op once the occupancy has promoted.
 */
export function presizeSparseOccupancy(occupancy: Occupancy, expectedCount: number): void {
  const sparse = occupancy.sparse;
  if (sparse === undefined) return;
  const slots = sparseTableSlots(expectedCount);
  if (slots <= sparse.table.length) return;
  const grown = allocateWords(slots).fill(SPARSE_INDEX_EMPTY);
  for (const idx of sparse.table) {
    if (idx !== SPARSE_INDEX_EMPTY) sparseInsertRaw(grown, idx);
  }
  sparse.table = grown;
}

function promoteOccupancy(occupancy: Occupancy): void {
  const dense = allocateWords(bitsetWords(occupancy.space ?? 0));
  if (occupancy.reservedBits !== undefined) dense.set(occupancy.reservedBits);
  for (const idx of occupancy.sparse!.table) {
    if (idx !== SPARSE_INDEX_EMPTY) markSlot(dense, idx);
  }
  occupancy.bits = dense;
  occupancy.sparse = undefined;
}

export function isOccupied(occupancy: Occupancy, idx: number): boolean {
  if (occupancy.sparse !== undefined) {
    if (occupancy.reservedBits !== undefined && isSlotUsed(occupancy.reservedBits, idx)) {
      return true;
    }
    return sparseHas(occupancy.sparse, idx);
  }
  return isSlotUsed(occupancy.bits, idx);
}

export function markOccupied(occupancy: Occupancy, idx: number): void {
  if (occupancy.sparse !== undefined) {
    if (occupancy.reservedBits !== undefined && isSlotUsed(occupancy.reservedBits, idx)) return;
    const sparse = occupancy.sparse;
    if (sparseHas(sparse, idx)) return;
    if (sparse.size + 1 > sparse.promoteAt) {
      promoteOccupancy(occupancy);
    } else {
      if ((sparse.size + 1) * 2 > sparse.table.length) sparseGrow(sparse);
      sparseInsertRaw(sparse.table, idx);
      sparse.size++;
      occupancy.count++;
      return;
    }
  }
  const word = idx >>> 5;
  const mask = 1 << (idx & 31);
  if ((occupancy.bits[word]! & mask) !== 0) return;
  occupancy.bits[word]! |= mask;
  occupancy.count++;
}

/** A fresh occupancy with every `reserved` slot marked and counted once. */
export function occupancyWithCount(space: number, reserved: Iterable<number>): Occupancy {
  const bits = occupancyFrom(space, reserved);
  let count = 0;
  for (let word = 0; word < bits.length; word++) {
    let value = bits[word]!;
    while (value !== 0) {
      value &= value - 1;
      count++;
    }
  }
  return { bits, count };
}

/**
 * First unused slot at or after `start`, walking by `stride` and wrapping once.
 * `undefined` when every slot is used. A full occupancy returns immediately without touching
 * the set; the sweep stays as a fallback for a hypothetical counter desync.
 */
export function findFreeSlotTracked(
  space: number,
  stride: number,
  occupancy: Occupancy,
  start: number,
): number | undefined {
  if (occupancy.count >= space) return undefined;
  let idx = start % space;
  for (let i = 0; i < space; i++) {
    if (!isOccupied(occupancy, idx)) return idx;
    idx += stride;
    if (idx >= space) idx -= space;
  }
  return undefined;
}

/**
 * First unused slot at or after `start`, walking by `stride` and wrapping once.
 * `undefined` when every slot is used. Requires `gcd(stride, space) === 1` for full coverage
 * and `stride < space` so one subtraction closes the wrap.
 */
export function findFreeSlot(
  space: number,
  stride: number,
  bits: Uint32Array,
  start: number,
): number | undefined {
  let idx = start % space;
  for (let i = 0; i < space; i++) {
    if (!isSlotUsed(bits, idx)) return idx;
    idx += stride;
    if (idx >= space) idx -= space;
  }
  return undefined;
}
