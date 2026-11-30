/**
 * Anchor space — the occupancy bitset and the probe walk, over a caller-supplied space.
 *
 * Kept apart from the allocator so the walk's coverage properties are testable on a synthetic
 * space small enough to enumerate. Imports nothing: no alphabet, no width, no hashing.
 */

/** Number of 32-bit words needed to hold `space` occupancy slots. */
export function bitsetWords(space: number): number {
  return Math.ceil(space / 32);
}

export function isSlotUsed(bits: Uint32Array, idx: number): boolean {
  return ((bits[idx >>> 5]! >>> (idx & 31)) & 1) !== 0;
}

export function markSlot(bits: Uint32Array, idx: number): void {
  bits[idx >>> 5]! |= 1 << (idx & 31);
}

/** A fresh occupancy bitset with every `reserved` slot marked used. */
export function occupancyFrom(space: number, reserved: Iterable<number>): Uint32Array {
  const bits = new Uint32Array(bitsetWords(space));
  for (const idx of reserved) markSlot(bits, idx);
  return bits;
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
