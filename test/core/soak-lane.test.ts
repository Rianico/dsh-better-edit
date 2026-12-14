/**
 * Regression cell for the soak-lane count seam (#363): each file's full count under
 * `DSH_SOAK_FULL=1`, an explicit `DSH_SOAK_ITERS` override, and the fast-lane default
 * otherwise. Asserting the selection keeps the fast lane honest without weakening any
 * soak invariant.
 * @module dsh-better-edit/test-support-soak-lane
 */
import { describe, expect, it } from "vitest";
import { resolveSoakCount, resolveSoakTimeout } from "../support/soak.js";

const FULL = 1_500;
const FAST = 150;

describe("soak count selection", () => {
  it("uses the fast-lane default when neither knob is set", () => {
    expect(resolveSoakCount(FULL, FAST, {})).toBe(FAST);
    expect(resolveSoakTimeout(900_000, 120_000, {})).toBe(120_000);
  });

  it("honors an explicit reduced DSH_SOAK_ITERS count", () => {
    expect(resolveSoakCount(FULL, FAST, { DSH_SOAK_ITERS: "7" })).toBe(7);
  });

  it("caps DSH_SOAK_ITERS at the full count", () => {
    expect(resolveSoakCount(FULL, FAST, { DSH_SOAK_ITERS: "999999" })).toBe(FULL);
  });

  it("selects the full count only under DSH_SOAK_FULL=1", () => {
    expect(resolveSoakCount(FULL, FAST, { DSH_SOAK_FULL: "1" })).toBe(FULL);
    expect(resolveSoakTimeout(900_000, 120_000, { DSH_SOAK_FULL: "1" })).toBe(900_000);
  });

  it("lets the soak lane win over a stale DSH_SOAK_ITERS", () => {
    expect(resolveSoakCount(FULL, FAST, { DSH_SOAK_FULL: "1", DSH_SOAK_ITERS: "7" })).toBe(FULL);
  });

  it("rejects a malformed DSH_SOAK_ITERS", () => {
    expect(() => resolveSoakCount(FULL, FAST, { DSH_SOAK_ITERS: "0" })).toThrow(/positive integer/);
    expect(() => resolveSoakCount(FULL, FAST, { DSH_SOAK_ITERS: "1.5" })).toThrow(
      /positive integer/,
    );
    expect(() => resolveSoakCount(FULL, FAST, { DSH_SOAK_ITERS: "nope" })).toThrow(
      /positive integer/,
    );
  });
});
