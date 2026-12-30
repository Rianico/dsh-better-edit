import { describe, expect, it } from "vitest";
import { anchorWordOf, anchorWordOrNull, anchorWordSetOf } from "../../src/snapshot-lineage.js";
import { undoAnchorDelta } from "../../src/tool-undo.js";

/**
 * #464c — the undo anchor delta rides packed anchor words instead of a full `Set<string>` of the
 * restored anchors. `legacyAnchorDelta` is the exact filter both undo sites ran before the switch,
 * so every case here pins the word-membership output to that result.
 */
function legacyAnchorDelta(
  currentHashes: readonly string[],
  restoredHashes: readonly string[],
  retiredHashes: ReadonlySet<string>,
): { revivedByUndo: string[]; retiredByUndo: string[] } {
  const restoredSet = new Set(restoredHashes);
  const revivedByUndo = [...restoredSet].filter((hash) => retiredHashes.has(hash));
  const retiredByUndo = currentHashes.filter((hash) => !restoredSet.has(hash));
  return { revivedByUndo, retiredByUndo };
}

function expectParity(
  currentHashes: readonly string[],
  restoredHashes: readonly string[],
  retired: readonly string[],
): void {
  const retiredHashes = new Set(retired);
  expect(undoAnchorDelta(currentHashes, restoredHashes, retiredHashes)).toEqual(
    legacyAnchorDelta(currentHashes, restoredHashes, retiredHashes),
  );
}

const MALFORMED = ["ab", "TOOLONG", "\u0161bcd", "a\u0000bc", "", "A-B_"];

function validAnchor(seed: number): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let value = seed >>> 0;
  let anchor = "";
  for (let index = 0; index < 4; index++) {
    value = (value * 1664525 + 1013904223) >>> 0;
    anchor += alphabet[value % alphabet.length];
  }
  return anchor;
}

describe("#464c undo anchor-word membership", () => {
  it("revives each retired restored anchor once, in first-occurrence order", () => {
    const retiredHashes = new Set(["QQQQ", "AAAA"]);
    expect(undoAnchorDelta(["BBBB"], ["QQQQ", "AAAA", "QQQQ", "AAAA"], retiredHashes)).toEqual({
      revivedByUndo: ["QQQQ", "AAAA"],
      retiredByUndo: ["BBBB"],
    });
  });

  it("retires un-restored current anchors in order, duplicates kept", () => {
    expect(undoAnchorDelta(["BBBB", "AAAA", "BBBB", "CCCC"], ["AAAA"], new Set())).toEqual({
      revivedByUndo: [],
      retiredByUndo: ["BBBB", "BBBB", "CCCC"],
    });
  });

  it("matches the legacy filter when restored anchors repeat and some are retired", () => {
    expectParity(
      ["BBBB", "CCCC", "BBBB", "DDDD", "CCCC"],
      ["AAAA", "AAAA", "CCCC", "AAAA", "DDDD"],
      ["AAAA", "DDDD", "ZZZZ"],
    );
  });

  it("handles empty sides and an empty retired set", () => {
    expect(undoAnchorDelta([], [], new Set())).toEqual({ revivedByUndo: [], retiredByUndo: [] });
    expect(undoAnchorDelta([], ["AAAA"], new Set(["AAAA"]))).toEqual({
      revivedByUndo: ["AAAA"],
      retiredByUndo: [],
    });
    expect(undoAnchorDelta(["AAAA", "AAAA"], [], new Set(["AAAA"]))).toEqual({
      revivedByUndo: [],
      retiredByUndo: ["AAAA", "AAAA"],
    });
    expectParity([], [], []);
    expectParity([], ["AAAA"], []);
    expectParity(["AAAA"], [], ["AAAA"]);
  });

  it("matches the legacy filter for malformed and foreign anchors", () => {
    for (const restored of MALFORMED) {
      for (const current of [...MALFORMED, "abcd"]) {
        expectParity([current], [restored, "abcd"], [restored, "abcd", current]);
        expectParity([current, current], [restored], [restored, "abcd", "zzzz"]);
        expectParity([current], [restored, restored], [restored, "abcd"]);
      }
    }
  });

  it("matches the legacy filter across a deterministic random corpus", () => {
    const pool = ["AAAA", "abcd", "zzzz", "0000", ...MALFORMED];
    let seed = 0x2f6e2b1;
    const next = (): number => (seed = (seed * 1664525 + 1013904223) >>> 0);
    for (let round = 0; round < 200; round++) {
      const currentCount = next() % 6;
      const restoredCount = next() % 6;
      const retiredCount = next() % 4;
      const pick = (): string =>
        next() % 3 === 0 ? validAnchor(next()) : pool[next() % pool.length]!;
      const current = Array.from({ length: currentCount }, pick);
      const restored = Array.from({ length: restoredCount }, pick);
      const retired = [...restored, ...Array.from({ length: retiredCount }, pick)];
      expectParity(current, restored, retired);
    }
  });

  it("packs valid spellings and gives malformed ones no word", () => {
    expect(anchorWordOrNull("abcd")).toBe(anchorWordOf("abcd"));
    expect(anchorWordOrNull("\u0161bcd")).toBeNull();
    expect(anchorWordOf("\u0161bcd")).toBe(anchorWordOf("abcd"));
    expect(anchorWordSetOf(["AAAA", "AAAA", "abcd"])).toEqual(
      new Set([anchorWordOf("AAAA"), anchorWordOf("abcd")]),
    );
    expect(anchorWordSetOf([...MALFORMED, "AAAA"])).toEqual(new Set([anchorWordOf("AAAA")]));
    expect(anchorWordSetOf([])).toEqual(new Set());
  });
});
