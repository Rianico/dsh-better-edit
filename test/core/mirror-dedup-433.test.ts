/**
 * Differential tests for the served-anchor dedup fast path (#433 item 1): the packed Latin-1 table
 * must match the Map reference exactly, stay bounded at 262144 slots, and keep the Map fallback for
 * every ineligible input.
 */
import { describe, expect, it } from "vitest";
import {
  DEDUP_ANCHOR_TABLE_MAX_SLOTS,
  dedupAnchorTableSlots,
  dedupServedAnchors,
} from "../../src/served-mirror-codec.js";

const ALPH = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

function referenceDedup(anchors: readonly string[]): (string | null)[] {
  const out: (string | null)[] = Array.from({ length: anchors.length }, () => null);
  const lastPositionByAnchor = new Map<string, number>();
  for (let i = 0; i < anchors.length; i++) {
    const anchor = anchors[i]!;
    const previous = lastPositionByAnchor.get(anchor);
    if (previous !== undefined) out[previous] = null;
    lastPositionByAnchor.set(anchor, i);
    out[i] = anchor;
  }
  return out;
}

function anchorAt(index: number): string {
  let value = index;
  let anchor = "";
  for (let position = 0; position < 4; position++) {
    anchor += ALPH[value % ALPH.length]!;
    value = Math.floor(value / ALPH.length);
  }
  return anchor;
}

function uniqueAnchors(count: number): string[] {
  return Array.from({ length: count }, (_, index) => anchorAt(index));
}

function latin1AnchorAt(index: number): string {
  return String.fromCharCode(
    index & 0xff,
    (index >>> 8) & 0xff,
    (index >>> 16) & 0xff,
    (index >>> 24) & 0xff,
  );
}

function nonLatin1AnchorAt(index: number): string {
  const base = 0x4e00;
  return String.fromCharCode(
    base + (index & 0xf),
    base + ((index >> 4) & 0xf),
    base + ((index >> 8) & 0xf),
    base + 0x41,
  );
}

function expectParity(anchors: readonly string[]): (string | null)[] {
  const got = dedupServedAnchors(anchors);
  expect(got).toEqual(referenceDedup(anchors));
  return got;
}

describe("served-anchor dedup fast path (#433 item 1)", () => {
  it("matches the Map reference for empty, tiny, duplicate, and length-boundary inputs", () => {
    const cases: string[][] = [
      [],
      ["AAAA"],
      ["AAAA", "AAAA"],
      ["AAAA", "BBBB", "AAAA"],
      ["AAAA", "BBBB", "AAAA", "CCCC"],
      ["AAAA", "BBBB", "CCCC", "AAAA", "BBBB", "AAAA", "DDDD"],
      uniqueAnchors(63),
      uniqueAnchors(64),
      uniqueAnchors(65),
    ];
    for (const anchors of cases) {
      expectParity(anchors);
    }
    expect(dedupAnchorTableSlots(63)).toBeUndefined();
    expect(dedupAnchorTableSlots(64)).toBe(128);
    expect(dedupAnchorTableSlots(65)).toBe(256);
  });

  it("matches the Map reference for unique 30k and 100k anchor lists", () => {
    for (const count of [30_000, 100_000]) {
      const anchors = uniqueAnchors(count);
      const got = expectParity(anchors);
      expect(got.filter((entry) => entry !== null)).toHaveLength(count);
      expect(got).toEqual(anchors);
    }
  });

  it("matches the Map reference for duplicates and earlier-duplicate nulling on the fast path", () => {
    const explicit = uniqueAnchors(100);
    explicit.push(explicit[0]!, explicit[50]!, explicit[0]!);
    const explicitResult = expectParity(explicit);
    expect(explicitResult[0]).toBeNull();
    expect(explicitResult[50]).toBeNull();
    expect(explicitResult[100]).toBeNull();
    expect(explicitResult[101]).toBe(explicit[50]);
    expect(explicitResult[102]).toBe(explicit[0]);

    const pool = uniqueAnchors(500);
    const cycled: string[] = [];
    for (let round = 0; round < 40; round++) cycled.push(...pool);
    const cycledResult = expectParity(cycled);
    expect(cycledResult.filter((entry) => entry !== null)).toHaveLength(pool.length);
  });

  it("matches the Map reference for Latin-1 anchors outside the alphanumeric alphabet", () => {
    const anchors = Array.from({ length: 80 }, (_, index) => latin1AnchorAt(index + 0xf0));
    anchors.push("\0\0\0\0", "\u00ff\u00fe\u00fd\u00fc", "\0\0\0\0", "\u00ff\u00fe\u00fd\u00fc");
    expect(dedupAnchorTableSlots(anchors.length)).toBeDefined();
    expectParity(anchors);
  });

  it("red-controls the Map fallback for non-Latin-1 anchors at fast-path lengths", () => {
    const anchors = Array.from({ length: 80 }, (_, index) => nonLatin1AnchorAt(index));
    anchors.push(anchors[7]!, "ĀAAA", "AAAA", "ĀAAA", anchors[7]!);
    expect(dedupAnchorTableSlots(anchors.length)).toBeDefined();
    const got = expectParity(anchors);
    expect(got[7]).toBeNull();
    expect(got[80]).toBeNull();
    expect(got[81]).toBeNull();
    expect(got[82]).toBe("AAAA");
    expect(got[83]).toBe("ĀAAA");
    expect(got[84]).toBe(anchors[7]);
  });

  it("red-controls the Map fallback for abnormal anchor lengths", () => {
    const cases: string[][] = [
      ["AAA", "AAA", "AAAAA", "AAA"],
      ["", "", "AA", ""],
      ["AAAAA", "AAAA", "AAAAA"],
    ];
    const mixed = uniqueAnchors(70);
    mixed.push("AAA", "AAAAA", "", mixed[0]!, "AAA");
    cases.push(mixed);
    for (const anchors of cases) {
      expectParity(anchors);
    }
    expect(dedupAnchorTableSlots(mixed.length)).toBeDefined();
  });

  it("bounds the open-addressing table at 262144 slots and matches the Map reference past the cap", () => {
    expect(DEDUP_ANCHOR_TABLE_MAX_SLOTS).toBe(262_144);
    for (const count of [0, 1, 63, 131_073, 200_000]) {
      expect(dedupAnchorTableSlots(count), String(count)).toBeUndefined();
    }
    for (const count of [64, 1_000, 30_000, 100_000, 131_072]) {
      const slots = dedupAnchorTableSlots(count);
      expect(slots, String(count)).toBeDefined();
      expect(slots!).toBeGreaterThanOrEqual(count * 2);
      expect(slots!).toBeLessThanOrEqual(DEDUP_ANCHOR_TABLE_MAX_SLOTS);
      expect(slots! & (slots! - 1)).toBe(0);
    }
    expect(dedupAnchorTableSlots(131_072)).toBe(262_144);

    const boundary = uniqueAnchors(131_072);
    const boundaryResult = expectParity(boundary);
    expect(boundaryResult).toEqual(boundary);

    const overCap = uniqueAnchors(131_073);
    expect(dedupAnchorTableSlots(overCap.length)).toBeUndefined();
    const overCapResult = expectParity(overCap);
    expect(overCapResult).toEqual(overCap);
  });
});
