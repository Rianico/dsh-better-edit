/**
 * Sparse anchor occupancy (#460): the open-addressed used set over a singleton/reserved space
 * allocates exactly like the dense bitset, promotes near saturation while preserving count and
 * seen slots, answers a full space in O(1), and keeps `markOccupied` idempotent.
 */
import { describe, expect, it } from "vitest";
import {
  bitsetWords,
  defaultPromoteAt,
  findFreeSlotTracked,
  isOccupied,
  markOccupied,
  newSparseOccupancy,
  occupancyFrom,
  occupancyWithCount,
  type Occupancy,
} from "../../src/hashline/anchor-space.js";
import { HASH_SPACE } from "../../src/hashline/geometry.js";

describe("sparse occupancy (#460)", () => {
  it("allocation matches the dense occupancy over a reserved band", () => {
    const space = 64;
    const reserved = [3, 7, 17, 42];
    const reservedBits = occupancyFrom(space, reserved);
    const dense = occupancyWithCount(space, reserved);
    const sparse = newSparseOccupancy(space, reservedBits, reserved.length, 100);

    expect(sparse.sparse).toBeDefined();
    expect(sparse.bits).toHaveLength(0);
    expect(sparse.reservedBits).toBe(reservedBits);
    expect(sparse.space).toBe(space);
    expect(sparse.count).toBe(reserved.length);

    for (const idx of reserved) {
      expect(isOccupied(sparse, idx)).toBe(true);
      expect(isOccupied(dense, idx)).toBe(true);
    }
    expect(isOccupied(sparse, 0)).toBe(false);

    const densePicks: number[] = [];
    const sparsePicks: number[] = [];
    let start = 0;
    for (;;) {
      const denseSlot = findFreeSlotTracked(space, 5, dense, start);
      const sparseSlot = findFreeSlotTracked(space, 5, sparse, start);
      if (denseSlot === undefined || sparseSlot === undefined) {
        expect(denseSlot).toBeUndefined();
        expect(sparseSlot).toBeUndefined();
        break;
      }
      expect(sparseSlot).toBe(denseSlot);
      densePicks.push(denseSlot);
      sparsePicks.push(sparseSlot);
      markOccupied(dense, denseSlot);
      markOccupied(sparse, sparseSlot);
      start = sparseSlot + 1;
    }

    expect(densePicks).toEqual(sparsePicks);
    expect(densePicks).toHaveLength(space - reserved.length);
    expect(new Set(densePicks).size).toBe(space - reserved.length);
    expect(dense.count).toBe(space);
    expect(sparse.count).toBe(space);
    expect(sparse.sparse).toBeDefined();
    expect(sparse.sparse!.size).toBe(space - reserved.length);
    for (let idx = 0; idx < space; idx++) {
      expect(isOccupied(sparse, idx)).toBe(true);
      expect(isOccupied(dense, idx)).toBe(true);
    }
    expect(findFreeSlotTracked(space, 5, sparse, 0)).toBeUndefined();
    expect(findFreeSlotTracked(space, 5, dense, 0)).toBeUndefined();
  });

  it("markOccupied is idempotent for reserved and duplicate slots", () => {
    const space = 32;
    const reserved = [1, 2, 3, 4, 5];
    const sparse = newSparseOccupancy(space, occupancyFrom(space, reserved), reserved.length, 100);
    const dense = occupancyWithCount(space, reserved);

    for (const idx of [...reserved, ...reserved]) {
      markOccupied(sparse, idx);
      markOccupied(dense, idx);
    }
    expect(sparse.count).toBe(reserved.length);
    expect(dense.count).toBe(reserved.length);
    expect(sparse.sparse!.size).toBe(0);

    for (let pass = 0; pass < 3; pass++) {
      markOccupied(sparse, 9);
      markOccupied(dense, 9);
    }
    expect(sparse.count).toBe(reserved.length + 1);
    expect(dense.count).toBe(reserved.length + 1);
    expect(sparse.sparse!.size).toBe(1);
    expect(isOccupied(sparse, 9)).toBe(true);
    expect(isOccupied(sparse, 10)).toBe(false);
  });

  it("grows the sparse table without losing entries", () => {
    const space = 256;
    const occupancy = newSparseOccupancy(space, occupancyFrom(space, []), 0, 1_000);
    const marked: number[] = [];
    for (let index = 0; index < 40; index++) {
      const idx = (index * 37) % space;
      markOccupied(occupancy, idx);
      marked.push(idx);
    }
    expect(occupancy.sparse).toBeDefined();
    expect(occupancy.sparse!.table.length).toBeGreaterThan(16);
    expect(occupancy.sparse!.size).toBe(marked.length);
    expect(occupancy.count).toBe(marked.length);
    for (const idx of marked) expect(isOccupied(occupancy, idx)).toBe(true);
  });

  it("promotes to the dense bitset near saturation and preserves count, reserved and seen slots", () => {
    const space = 32;
    const reserved = [1, 2, 3, 4, 5];
    const reservedBits = occupancyFrom(space, reserved);
    const occupancy = newSparseOccupancy(space, reservedBits, reserved.length, 4);
    const seen: number[] = [];

    for (let idx = 10; idx < 14; idx++) {
      markOccupied(occupancy, idx);
      seen.push(idx);
      expect(occupancy.sparse).toBeDefined();
      expect(occupancy.count).toBe(reserved.length + seen.length);
    }
    expect(occupancy.sparse!.size).toBe(4);

    markOccupied(occupancy, 20);
    seen.push(20);
    expect(occupancy.sparse).toBeUndefined();
    expect(occupancy.bits).toHaveLength(bitsetWords(space));
    expect(occupancy.count).toBe(reserved.length + seen.length);
    expect(occupancy.reservedBits).toBe(reservedBits);

    const dense = occupancyWithCount(space, [...reserved, ...seen]);
    expect(Array.from(occupancy.bits)).toEqual(Array.from(dense.bits));
    expect(occupancy.count).toBe(dense.count);
    for (const idx of [...reserved, ...seen]) {
      expect(isOccupied(occupancy, idx)).toBe(true);
      expect(isOccupied(dense, idx)).toBe(true);
    }
    expect(isOccupied(occupancy, 0)).toBe(false);

    for (const idx of [...reserved, ...seen]) {
      markOccupied(occupancy, idx);
      expect(occupancy.count).toBe(reserved.length + seen.length);
    }
  });

  it("keeps the production space promotion threshold at the sparse/bitset crossover", () => {
    expect(defaultPromoteAt(0)).toBe(1);
    expect(defaultPromoteAt(1)).toBe(1);
    expect(defaultPromoteAt(32)).toBe(1);
    expect(defaultPromoteAt(33)).toBe(1);
    expect(defaultPromoteAt(128)).toBe(2);
    expect(defaultPromoteAt(1024)).toBe(16);
    expect(defaultPromoteAt(HASH_SPACE)).toBe(131_072);
  });

  it("exhausts a full space and returns undefined without probing any slot", () => {
    const space = 12;
    const reserved = Array.from({ length: 11 }, (_, idx) => idx);
    const occupancy = newSparseOccupancy(
      space,
      occupancyFrom(space, reserved),
      reserved.length,
      100,
    );
    expect(findFreeSlotTracked(space, 5, occupancy, 0)).toBe(11);
    markOccupied(occupancy, 11);
    expect(occupancy.count).toBe(12);
    expect(findFreeSlotTracked(space, 5, occupancy, 0)).toBeUndefined();
    expect(findFreeSlotTracked(space, 5, occupancy, 7)).toBeUndefined();
    markOccupied(occupancy, 11);
    expect(occupancy.count).toBe(12);

    let reads = 0;
    const table = new Proxy(new Uint32Array(16), {
      get(target, prop, receiver) {
        reads += 1;
        return Reflect.get(target, prop, receiver);
      },
    });
    const full: Occupancy = {
      bits: new Uint32Array(0),
      count: space,
      sparse: { table, size: 0, promoteAt: 100 },
    };
    expect(findFreeSlotTracked(space, 5, full, 0)).toBeUndefined();
    expect(reads).toBe(0);
  });
});
