/**
 * #433 items 3-4: the `hashToIndex` char-code LUT and pre-sized sparse occupancy.
 *
 * The LUT is held to the retired `ALPH.indexOf` walk as an oracle over the full alphabet, invalid
 * characters, wrong lengths and surrogate/high code units. The sparse occupancy is held to the
 * dense bitset and the default 16-slot constructor across reserved bands, saturation and
 * promotion, with the 262,144-slot cap and the no-dense-bitset ordinary contract pinned.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  ALPH,
  HASH_LEN,
  HASH_RE,
  HASH_SPACE,
  idxToHash,
  initHasher,
  lineHashesAligned,
  lineBaseIndex,
  lineHashesPure,
  mapStableHashes,
} from "../../src/hashline/index.js";
import {
  SPARSE_TABLE_MAX_SLOTS,
  bitsetWords,
  defaultPromoteAt,
  findFreeSlotTracked,
  isOccupied,
  markOccupied,
  newSparseOccupancy,
  occupancyFrom,
  occupancyWithCount,
  presizeSparseOccupancy,
} from "../../src/hashline/anchor-space.js";
import { hashToIndex } from "../../src/hashline/hash-assign.js";

beforeAll(async () => {
  await initHasher();
});

const SPARSE_EMPTY = 0xffff_ffff;
const SPARSE_TABLE_CAP = 262_144;

function referenceHashToIndex(hash: string): number {
  let idx = 0;
  for (let j = 0; j < HASH_LEN; j++) {
    const char = hash[j];
    const charIdx = char === undefined ? -1 : ALPH.indexOf(char);
    if (charIdx < 0) return -1;
    idx = idx * ALPH.length + charIdx;
  }
  return idx;
}

function sampleContent(rowCount: number): string {
  return Array.from({ length: rowCount }, (_, index) => `line ${index} corpus`).join("\n");
}

describe("hashToIndex char-code LUT (#433)", () => {
  it("matches the indexOf oracle across the full alphabet at every position", () => {
    const base = ["A", "b", "0", "Z"];
    for (const char of ALPH) {
      for (let position = 0; position < HASH_LEN; position++) {
        const chars = [...base];
        chars[position] = char;
        const anchor = chars.join("");
        const expected = referenceHashToIndex(anchor);
        expect(hashToIndex(anchor), anchor).toBe(expected);
        expect(hashToIndex(anchor)).toBeGreaterThanOrEqual(0);
        expect(idxToHash(hashToIndex(anchor))).toBe(anchor);
      }
    }
  });

  it("round-trips sampled anchor-space indices against the oracle", () => {
    for (let idx = 0; idx < HASH_SPACE; idx += 9_973) {
      const anchor = idxToHash(idx);
      expect(hashToIndex(anchor), anchor).toBe(idx);
      expect(referenceHashToIndex(anchor)).toBe(idx);
    }
    for (const idx of [0, 1, ALPH.length, HASH_SPACE - 1]) {
      const anchor = idxToHash(idx);
      expect(hashToIndex(anchor)).toBe(idx);
      expect(referenceHashToIndex(anchor)).toBe(idx);
    }
    for (let hi = 0; hi < ALPH.length; hi++) {
      for (let lo = 0; lo < ALPH.length; lo++) {
        const anchor = `${ALPH[hi]!}${ALPH[lo]!}${ALPH[lo]!}${ALPH[hi]!}`;
        expect(hashToIndex(anchor), anchor).toBe(referenceHashToIndex(anchor));
      }
    }
  });

  it("rejects every character outside ALPH at every position", () => {
    const base = ["A", "b", "0", "Z"];
    for (let code = 0; code < 256; code++) {
      const char = String.fromCharCode(code);
      if (ALPH.includes(char)) continue;
      for (let position = 0; position < HASH_LEN; position++) {
        const chars = [...base];
        chars[position] = char;
        const anchor = chars.join("");
        expect(hashToIndex(anchor), `code ${code} at ${position}`).toBe(-1);
        expect(referenceHashToIndex(anchor), `code ${code} at ${position}`).toBe(-1);
      }
    }
    for (const invalid of ["!", "-", " ", "\u0000", "\u007f", "\u00e9", "\u0100", "\u2502"]) {
      expect(hashToIndex(`AB${invalid}C`)).toBe(-1);
      expect(referenceHashToIndex(`AB${invalid}C`)).toBe(-1);
    }
  });

  it("preserves wrong-length and trailing-character behavior", () => {
    const cases = [
      "",
      "A",
      "AB",
      "ABC",
      "ABCD",
      "ABCDE",
      "ABCDEF",
      "ABCD!",
      "0123",
      "01234",
      "ABC\u0000",
      "ABCDXYZ",
    ];
    for (const input of cases) {
      expect(hashToIndex(input), JSON.stringify(input)).toBe(referenceHashToIndex(input));
    }
    expect(hashToIndex("ABC")).toBe(-1);
    expect(hashToIndex("")).toBe(-1);
    expect(hashToIndex("ABCDE")).toBe(hashToIndex("ABCD"));
    expect(hashToIndex("ABCD!")).toBe(hashToIndex("ABCD"));
  });

  it("matches the oracle for surrogate pairs and high code units", () => {
    const cases = [
      "A\uD83D\uDE00B",
      "A\uD800BC",
      "\uD83D\uDE00AB",
      "ABC\uD83D",
      "ABC\uDE00",
      "ABCD\uD83D\uDE00",
      "A\u0100BC",
      "AB\uFF01C",
      "ABC\u2502",
      "\u4E2DABC",
      "A\u00E9BC",
      "ABC\u0000",
    ];
    for (const input of cases) {
      expect(hashToIndex(input), JSON.stringify(input)).toBe(referenceHashToIndex(input));
    }
    expect(hashToIndex("A\uD83D\uDE00B")).toBe(-1);
    expect(hashToIndex("ABCD\uD83D\uDE00")).toBe(hashToIndex("ABCD"));
  });

  it("ignores malformed reserved spellings but still reserves valid anchors", () => {
    const content = "alpha\nbeta\ngamma\ndelta";
    const baseline = lineHashesPure(content);
    const withMalformed = lineHashesPure(
      content,
      new Set(["AB!C", "A", "\uD800ABC", "A\u0100BC", "AB\uD83D\uDE00"]),
    );
    expect(withMalformed).toEqual(baseline);

    const base = lineBaseIndex("alpha");
    const reserved = idxToHash(base);
    const withValid = lineHashesPure(content, new Set([reserved]));
    expect(withValid[0]).not.toBe(reserved);
  });
});

describe("sparse occupancy pre-sizing (#433)", () => {
  it("preserves the exact 16-slot no-hint default and constructor arguments", () => {
    const space = 64;
    const reserved = [3, 7, 17, 42];
    const reservedBits = occupancyFrom(space, reserved);
    const occupancy = newSparseOccupancy(space, reservedBits, reserved.length, 100);

    expect(occupancy.sparse).toBeDefined();
    expect(occupancy.sparse!.table).toHaveLength(16);
    expect(occupancy.sparse!.table.every((value) => value === SPARSE_EMPTY)).toBe(true);
    expect(occupancy.bits).toHaveLength(0);
    expect(occupancy.count).toBe(reserved.length);
    expect(occupancy.reservedBits).toBe(reservedBits);
    expect(occupancy.space).toBe(space);
    expect(occupancy.sparse!.size).toBe(0);
    expect(occupancy.sparse!.promoteAt).toBe(100);

    const defaulted = newSparseOccupancy(space, reservedBits, reserved.length);
    expect(defaulted.sparse!.table).toHaveLength(16);
    expect(defaulted.sparse!.promoteAt).toBe(defaultPromoteAt(space));
  });

  it("sizes hinted tables to the final power of two up to the cap", () => {
    const space = 64;
    const reservedBits = occupancyFrom(space, []);
    const cases: readonly (readonly [number, number])[] = [
      [0, 16],
      [1, 16],
      [8, 16],
      [9, 32],
      [100, 256],
      [1_000, 2_048],
      [30_000, 65_536],
      [65_536, 131_072],
      [100_000, 262_144],
      [131_072, 262_144],
      [131_073, 262_144],
      [1_000_000, 262_144],
    ];
    for (const [hint, expectedSlots] of cases) {
      const occupancy = newSparseOccupancy(space, reservedBits, 0, 100, hint);
      expect(occupancy.sparse!.table, `hint ${hint}`).toHaveLength(expectedSlots);
      expect(occupancy.sparse!.table.length & (occupancy.sparse!.table.length - 1)).toBe(0);
      expect(occupancy.sparse!.table.length).toBeLessThanOrEqual(SPARSE_TABLE_MAX_SLOTS);
      expect(occupancy.bits).toHaveLength(0);
      expect(occupancy.sparse).toBeDefined();
    }
    expect(SPARSE_TABLE_MAX_SLOTS).toBe(SPARSE_TABLE_CAP);
  });

  it("does not grow while the expected entries arrive and keeps sparse mode", () => {
    const space = 100_000;
    const occupancy = newSparseOccupancy(space, occupancyFrom(space, []), 0, 100_000, 500);
    const table = occupancy.sparse!.table;
    expect(table).toHaveLength(1_024);

    for (let i = 0; i < 500; i++) markOccupied(occupancy, (i * 7) % space);

    expect(occupancy.sparse).toBeDefined();
    expect(occupancy.sparse!.table).toBe(table);
    expect(occupancy.sparse!.size).toBe(500);
    expect(occupancy.count).toBe(500);
    expect(occupancy.bits).toHaveLength(0);
    expect(occupancy.count).toBe(
      occupancyWithCount(
        space,
        Array.from({ length: 500 }, (_, i) => (i * 7) % space),
      ).count,
    );
    for (let i = 0; i < 500; i += 37) expect(isOccupied(occupancy, (i * 7) % space)).toBe(true);
  });

  it("caps an oversized hint at 262,144 slots and still works", () => {
    const space = HASH_SPACE;
    const occupancy = newSparseOccupancy(
      space,
      occupancyFrom(space, []),
      0,
      defaultPromoteAt(space),
      10_000_000,
    );
    expect(occupancy.sparse!.table).toHaveLength(SPARSE_TABLE_CAP);
    expect(occupancy.sparse!.table.length).toBeLessThanOrEqual(SPARSE_TABLE_MAX_SLOTS);
    expect(occupancy.bits).toHaveLength(0);

    const marked: number[] = [];
    for (let i = 0; i < 2_048; i++) {
      const idx = ((i + 1) * 104_729) % space;
      markOccupied(occupancy, idx);
      marked.push(idx);
    }
    expect(occupancy.sparse).toBeDefined();
    expect(occupancy.sparse!.table).toHaveLength(SPARSE_TABLE_CAP);
    expect(occupancy.sparse!.size).toBe(marked.length);
    expect(occupancy.count).toBe(marked.length);
    for (const idx of marked) expect(isOccupied(occupancy, idx)).toBe(true);
  });

  it("presize raises the table once, rehashes entries and never shrinks or promotes", () => {
    const space = 4_096;
    const reserved = [1, 2, 3];
    const occupancy = newSparseOccupancy(
      space,
      occupancyFrom(space, reserved),
      reserved.length,
      4_000,
    );
    const initialTable = occupancy.sparse!.table;
    expect(initialTable).toHaveLength(16);

    const seen = [5, 9, 17, 33, 65];
    for (const idx of seen) markOccupied(occupancy, idx);
    presizeSparseOccupancy(occupancy, 1_000);

    expect(occupancy.sparse).toBeDefined();
    expect(occupancy.sparse!.table).toHaveLength(2_048);
    expect(occupancy.sparse!.table).not.toBe(initialTable);
    expect(occupancy.bits).toHaveLength(0);
    expect(occupancy.count).toBe(reserved.length + seen.length);
    for (const idx of [...reserved, ...seen]) expect(isOccupied(occupancy, idx)).toBe(true);
    expect(isOccupied(occupancy, 6)).toBe(false);

    const grown = occupancy.sparse!.table;
    presizeSparseOccupancy(occupancy, 10);
    expect(occupancy.sparse!.table).toBe(grown);

    const promoted = newSparseOccupancy(32, occupancyFrom(32, [1]), 1, 2, 100);
    for (let idx = 10; idx < 13; idx++) markOccupied(promoted, idx);
    expect(promoted.sparse).toBeUndefined();
    const denseBits = promoted.bits;
    presizeSparseOccupancy(promoted, 100_000);
    expect(promoted.bits).toBe(denseBits);
    expect(promoted.sparse).toBeUndefined();
  });

  it("promotion still fires with a hinted table and preserves count, reserved and seen slots", () => {
    const space = 32;
    const reserved = [1, 2, 3, 4, 5];
    const reservedBits = occupancyFrom(space, reserved);
    const occupancy = newSparseOccupancy(space, reservedBits, reserved.length, 4, 10);
    expect(occupancy.sparse!.table).toHaveLength(32);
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

  it("matches the dense and default-sparse oracle across reserved bands and saturation", () => {
    const fixtures = [
      { space: 12, reserved: [0, 3, 7], hint: 8 },
      { space: 32, reserved: [1, 2, 3, 4, 5], hint: 0 },
      { space: 32, reserved: [1, 2, 3, 4, 5], hint: 1_000 },
      { space: 64, reserved: [3, 7, 17, 42], hint: 50 },
    ];
    for (const fixture of fixtures) {
      const reservedBits = occupancyFrom(fixture.space, fixture.reserved);
      const dense = occupancyWithCount(fixture.space, fixture.reserved);
      const plain = newSparseOccupancy(fixture.space, reservedBits, fixture.reserved.length, 1_000);
      const hinted = newSparseOccupancy(
        fixture.space,
        reservedBits,
        fixture.reserved.length,
        1_000,
        fixture.hint,
      );
      for (const idx of fixture.reserved) {
        expect(isOccupied(plain, idx)).toBe(true);
        expect(isOccupied(hinted, idx)).toBe(true);
        expect(isOccupied(dense, idx)).toBe(true);
      }
      expect(hinted.reservedBits).toBe(reservedBits);
      expect(plain.reservedBits).toBe(reservedBits);

      const picks: number[] = [];
      let start = 0;
      for (;;) {
        const denseSlot = findFreeSlotTracked(fixture.space, 5, dense, start);
        const plainSlot = findFreeSlotTracked(fixture.space, 5, plain, start);
        const hintedSlot = findFreeSlotTracked(fixture.space, 5, hinted, start);
        if (denseSlot === undefined || plainSlot === undefined || hintedSlot === undefined) {
          expect(plainSlot).toBeUndefined();
          expect(hintedSlot).toBeUndefined();
          expect(denseSlot).toBeUndefined();
          break;
        }
        expect(plainSlot).toBe(denseSlot);
        expect(hintedSlot).toBe(denseSlot);
        picks.push(hintedSlot);
        markOccupied(dense, denseSlot);
        markOccupied(plain, plainSlot);
        markOccupied(hinted, hintedSlot);
        start = hintedSlot + 1;
      }
      expect(picks).toHaveLength(fixture.space - fixture.reserved.length);
      expect(new Set(picks).size).toBe(picks.length);
      expect(hinted.count).toBe(fixture.space);
      expect(plain.count).toBe(fixture.space);
      expect(dense.count).toBe(fixture.space);
      expect(hinted.sparse).toBeDefined();
      expect(plain.sparse).toBeDefined();
      expect(hinted.bits).toHaveLength(0);
      expect(plain.bits).toHaveLength(0);
      expect(hinted.sparse!.size).toBe(fixture.space - fixture.reserved.length);
      for (let idx = 0; idx < fixture.space; idx++) {
        expect(isOccupied(hinted, idx)).toBe(true);
        expect(isOccupied(plain, idx)).toBe(true);
      }
      expect(findFreeSlotTracked(fixture.space, 5, hinted, 0)).toBeUndefined();
    }
  });

  it("keeps all three allocation paths deterministic and valid while pre-sized", () => {
    const content = sampleContent(100);
    const pure = lineHashesPure(content);
    expect(pure).toHaveLength(100);
    expect(new Set(pure).size).toBe(100);
    for (const hash of pure) {
      expect(hash).toMatch(HASH_RE);
      expect(/^\d+$/.test(hash)).toBe(false);
    }
    expect(lineHashesPure(content)).toEqual(pure);

    const carried = new Map<number, string>([
      [1, "ABCD"],
      [40, "WXYZ"],
    ]);
    const blocked = new Set(["EFGH", "aB3x"]);
    const aligned = lineHashesAligned(content, carried, blocked);
    expect(aligned).toHaveLength(100);
    expect(aligned[0]).toBe("ABCD");
    expect(aligned[39]).toBe("WXYZ");
    expect(new Set(aligned).size).toBe(100);
    for (const hash of aligned) {
      expect(hash).toMatch(HASH_RE);
      expect(blocked.has(hash)).toBe(false);
    }

    const oldContent = sampleContent(80);
    const oldHashes = lineHashesPure(oldContent);
    const newContent = `${oldContent}\nappended line\nanother appended line`;
    const mapped = mapStableHashes(
      oldContent,
      oldHashes,
      newContent,
      new Set(["ABCD", "EFGH"]),
      new Set(["ZZZZ"]),
    );
    expect(mapped).toHaveLength(82);
    expect(mapped.slice(0, 80)).toEqual(oldHashes);
    expect(new Set(mapped).size).toBe(mapped.length);
    for (const hash of mapped) {
      expect(hash).toMatch(HASH_RE);
      expect(/^\d+$/.test(hash)).toBe(false);
    }
    expect(
      mapStableHashes(
        oldContent,
        oldHashes,
        newContent,
        new Set(["ABCD", "EFGH"]),
        new Set(["ZZZZ"]),
      ),
    ).toEqual(mapped);
  });
});
