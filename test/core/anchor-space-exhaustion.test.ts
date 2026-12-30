import { describe, expect, it } from "vitest";
import {
  findFreeSlotTracked,
  isOccupied,
  markOccupied,
  occupancyWithCount,
  type Occupancy,
} from "../../src/hashline/anchor-space.js";
import { HASH_PROBE_STRIDE, HASH_SPACE } from "../../src/hashline/geometry.js";

describe("tracked occupancy (#389)", () => {
  it("counts set bits once, walks every slot, and reports a full space", () => {
    const occupancy = occupancyWithCount(12, [3, 7]);
    expect(occupancy.count).toBe(2);
    expect(isOccupied(occupancy, 3)).toBe(true);
    expect(isOccupied(occupancy, 4)).toBe(false);

    markOccupied(occupancy, 3);
    expect(occupancy.count).toBe(2);

    const picked: number[] = [];
    let slot = findFreeSlotTracked(12, 5, occupancy, 0);
    while (slot !== undefined) {
      markOccupied(occupancy, slot);
      picked.push(slot);
      slot = findFreeSlotTracked(12, 5, occupancy, slot + 1);
    }
    expect(picked).toHaveLength(10);
    expect(new Set(picked).size).toBe(10);
    expect(occupancy.count).toBe(12);
    expect(isOccupied(occupancy, 0)).toBe(true);
    expect(isOccupied(occupancy, 11)).toBe(true);
    expect(findFreeSlotTracked(12, 5, occupancy, 0)).toBeUndefined();
  });

  it("answers a full space without probing a single bit", () => {
    let reads = 0;
    const bits = new Proxy({} as Record<number, number>, {
      get() {
        reads++;
        return 0;
      },
    });
    const occupancy: Occupancy = {
      bits: bits as unknown as Uint32Array,
      count: HASH_SPACE,
    };
    expect(findFreeSlotTracked(HASH_SPACE, HASH_PROBE_STRIDE, occupancy, 0)).toBeUndefined();
    expect(reads).toBe(0);
  });
});
