/**
 * Reservation: an allocated anchor is never an all-digit spelling.
 *
 * All three allocation paths are held to it — fresh (`lineHashesPure`), carried-plus-fresh
 * (`lineHashesAligned`) and survivor-mapped (`mapStableHashes`) — over samples large enough
 * that an unreserved space would have served thousands of numeric spellings.
 */
import { describe, expect, it } from "vitest";
import {
  ANCHOR_LEN,
  HASH_RE,
  lineHashesAligned,
  lineHashesPure,
  mapStableHashes,
} from "../../src/hashline/index.js";
import { soakCount } from "../support/soak.js";

/** No anchor may ever spell only digits — numeric spellings are reserved at every width. */
const NUMERIC = /^\d+$/;
const SEEDS = [0x0000_0001, 0x5eed_1234, 0xffff_fffe];
const SAMPLE = soakCount(25_000, 5_000);
const ROWS = soakCount(200_000, 40_000);
function sample(lines: number): string {
  return Array.from({ length: lines }, (_, i) => `line ${i} of the sample`).join("\n");
}

function expectNoReserved(hashes: readonly string[], label: string): void {
  for (const hash of hashes) {
    expect(hash, `${label}: ${hash}`).toHaveLength(ANCHOR_LEN);
    expect(HASH_RE.test(hash), `${label}: ${hash}`).toBe(true);
    expect(NUMERIC.test(hash), `${label}: ${hash} is a reserved numeric spelling`).toBe(false);
  }
}

describe("all-digit spellings are never allocated", () => {
  it("holds for fresh allocation across several file seeds", () => {
    const content = sample(SAMPLE);
    for (const seed of SEEDS) {
      expectNoReserved(lineHashesPure(content, new Set(), 0, 0, seed), `pure seed ${seed}`);
    }
  }, 120_000);

  it(`holds for a ${ROWS / 1000}k-row file of one identical line`, () => {
    const content = Array.from({ length: ROWS }, () => "same line").join("\n");
    const hashes = lineHashesPure(content, new Set(), 0, 0, SEEDS[0]);
    expectNoReserved(hashes, "pure identical");
    expect(new Set(hashes).size).toBe(hashes.length);
  }, 120_000);

  it("holds on the aligned path (carried anchors plus fresh ones)", () => {
    const content = sample(SAMPLE);
    const carried = new Map<number, string>([
      [1, "ABCD"],
      [7, "EFGH"],
    ]);
    for (const seed of SEEDS) {
      expectNoReserved(
        lineHashesAligned(content, carried, new Set(), 0, 0, seed),
        `aligned ${seed}`,
      );
    }
  }, 120_000);

  it("holds on the stable-mapping path", () => {
    const oldContent = sample(SAMPLE);
    const oldHashes = lineHashesPure(oldContent, new Set(), 0, 0, SEEDS[0]);
    const newContent = oldContent + "\nappended line\nanother appended line";
    const mapped = mapStableHashes(
      oldContent,
      oldHashes,
      newContent,
      new Set(),
      new Set(),
      0,
      0,
      SEEDS[0],
    );
    expectNoReserved(mapped, "stable");
  }, 120_000);
});
