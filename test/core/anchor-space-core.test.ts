/**
 * The allocator core over a synthetic space: occupancy bits, and the probe walk's coverage.
 *
 * Driven with spaces small enough to enumerate, so "visits every slot once" and "a stride
 * sharing a factor with the space cannot reach the whole space" are observable facts.
 */
import { describe, expect, it } from "vitest";
import {
  bitsetWords,
  findFreeSlot,
  isSlotUsed,
  markSlot,
  occupancyFrom,
} from "../../src/hashline/anchor-space.js";

describe("occupancy bitset", () => {
  it("sizes the word array to cover the whole space", () => {
    expect(bitsetWords(0)).toBe(0);
    expect(bitsetWords(1)).toBe(1);
    expect(bitsetWords(32)).toBe(1);
    expect(bitsetWords(33)).toBe(2);
    expect(bitsetWords(12)).toBe(1);
  });

  it("marks and reads slots independently", () => {
    const bits = new Uint32Array(bitsetWords(12));
    expect(isSlotUsed(bits, 5)).toBe(false);
    markSlot(bits, 5);
    expect(isSlotUsed(bits, 5)).toBe(true);
    expect(isSlotUsed(bits, 4)).toBe(false);
    expect(isSlotUsed(bits, 6)).toBe(false);
  });

  it("pre-marks exactly the reserved set", () => {
    const bits = occupancyFrom(12, [3, 7]);
    for (let idx = 0; idx < 12; idx++) {
      expect(isSlotUsed(bits, idx)).toBe(idx === 3 || idx === 7);
    }
  });
});

describe("findFreeSlot", () => {
  it("takes the start slot when it is free", () => {
    const bits = occupancyFrom(12, []);
    expect(findFreeSlot(12, 5, bits, 0)).toBe(0);
  });

  it("walks by the stride and skips used slots", () => {
    const bits = occupancyFrom(12, [0]);
    expect(findFreeSlot(12, 5, bits, 0)).toBe(5);
    const more = occupancyFrom(12, [0, 5]);
    expect(findFreeSlot(12, 5, more, 0)).toBe(10);
  });

  it("wraps once at the end of the space", () => {
    const bits = occupancyFrom(12, [0, 5, 10]);
    expect(findFreeSlot(12, 5, bits, 0)).toBe(3);
  });

  it("covers every slot in one lap, so the last free slot is still found", () => {
    const allBut7 = Array.from({ length: 12 }, (_, i) => i).filter((idx) => idx !== 7);
    const bits = occupancyFrom(12, allBut7);
    expect(isSlotUsed(bits, 7)).toBe(false);
    expect(findFreeSlot(12, 5, bits, 0)).toBe(7);
  });

  it("returns undefined only when the whole space is used", () => {
    const bits = occupancyFrom(
      12,
      Array.from({ length: 12 }, (_, i) => i),
    );
    expect(findFreeSlot(12, 5, bits, 0)).toBeUndefined();
  });

  it("needs a stride coprime with the space to cover it", () => {
    const unreachable = occupancyFrom(12, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(findFreeSlot(12, 4, unreachable, 0)).toBeUndefined();
    expect(findFreeSlot(12, 5, unreachable, 0)).toBe(10);
  });
});
