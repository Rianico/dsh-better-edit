/**
 * Packed lineage helpers (#441, #458b/c, #460): 16-byte records, validated decode slices, the
 * lazy immutable LoadedSnapshotView, one-shot checked binding, anchor-word helpers and fused
 * digest parity with the separate canon/raw digest functions.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  SNAPSHOT_LINEAGE_BYTES_PER_LINE,
  anchorWordOf,
  anchorWordOrNull,
  anchorWordSetOf,
  bindCheckedSnapshotLineage,
  decodeSnapshotLineage,
  decodeSnapshotLineageAnchors,
  decodeSnapshotLineageIds,
  decodeSnapshotLineageLines,
  decodeSnapshotLineageLinesIn,
  decodeSnapshotLineageRange,
  decodeSnapshotLineageValidated,
  encodeAndBindCheckedSnapshotLineageColumns,
  encodeCheckedSnapshotLineageColumns,
  encodeSnapshotLineageColumns,
  isAnchorCode,
  isAnchorSpelling,
  loadedSnapshotViewFromBlob,
  makeLoadedSnapshotViewFromRow,
  prepareSnapshotLineage,
  rowBoundLoadedViewMeta,
  snapshotLineageAnchorWords,
  snapshotLineageAnchorsMatch,
  snapshotLineageDedupedMirrorEquals,
  snapshotLineageDisplacedAnchors,
  spliceSnapshotLineageValues,
  validateSnapshotLineageBlob,
  validatedSnapshotLineageMatches,
  visitValidatedSnapshotLineage,
  type SnapshotLineageLine,
} from "../../src/snapshot-lineage.js";
import {
  canon,
  canonDigest,
  canonDigestU32,
  fillLineDigests,
  initHasher,
  lineDigestsU32,
  rawDigest,
  rawDigestU32,
} from "../../src/hashline/hash-assign.js";

beforeAll(async () => {
  await initHasher();
});

const ANCHORS = ["Ab12", "Cd34", "Ef56"];
const LINE_IDS = [11, 22, 33];
const CANON = [101, 202, 303];
const RAW = [7, null, 0];
const IDENTITY = { snapshotId: 42, snapshotHash: "4:3:abc123" };

function blobOf(rawHashes: (number | null)[] | null = RAW): Uint8Array {
  return encodeSnapshotLineageColumns(ANCHORS, LINE_IDS, CANON, rawHashes);
}

function expectedLines(raw: (number | null)[] = RAW): {
  lineNumber: number;
  lineId: number;
  canonHash: number;
  rawHash: number | null;
  anchor: string;
}[] {
  return ANCHORS.map((anchor, index) => ({
    lineNumber: index + 1,
    lineId: LINE_IDS[index]!,
    canonHash: CANON[index]!,
    rawHash: raw[index]!,
    anchor,
  }));
}

describe("packed lineage encode/decode", () => {
  it("round-trips line ids, canon digests, raw digests (including null and zero) and anchors", () => {
    const blob = blobOf();
    expect(SNAPSHOT_LINEAGE_BYTES_PER_LINE).toBe(16);
    expect(blob).toHaveLength(ANCHORS.length * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
    expect(decodeSnapshotLineage(blob)).toEqual(expectedLines());
    expect(blob[12]! & 0x80).toBe(0);
    expect(blob[1 * 16 + 12]! & 0x80).toBe(0x80);
    expect(blob[2 * 16 + 12]! & 0x80).toBe(0);
    expect(decodeSnapshotLineageAnchors(blob)).toEqual(ANCHORS);
    expect(decodeSnapshotLineageIds(blob)).toEqual(
      LINE_IDS.map((lineId, index) => ({ lineNumber: index + 1, lineId })),
    );
  });

  it("encodes and decodes a zero-line empty blob", () => {
    const empty = encodeSnapshotLineageColumns([], [], [], null);
    expect(empty).toHaveLength(0);
    expect(decodeSnapshotLineage(empty)).toEqual([]);
    expect(decodeSnapshotLineageAnchors(empty)).toEqual([]);
    expect(decodeSnapshotLineageIds(empty)).toEqual([]);
    expect(decodeSnapshotLineageRange(empty, 1, 5)).toEqual([]);
    expect(validateSnapshotLineageBlob(empty, 0)).toBe(empty);
    expect(validateSnapshotLineageBlob(null, 0)).toBeNull();
    expect(encodeSnapshotLineageColumns([], new Uint32Array(0), new Uint32Array(0), [])).toEqual(
      empty,
    );
  });

  it("rejects malformed and non-production anchors at encode time", () => {
    for (const bad of ["Ab1", "Ab123", ""]) {
      expect(() => encodeSnapshotLineageColumns([bad], [1], [2], null)).toThrow(
        /anchor must be 4 ASCII characters/,
      );
    }
    for (const bad of ["Ab\u00e92", "\u0161bcd", "A\ud83d\ude00B"]) {
      expect(() => encodeSnapshotLineageColumns([bad], [1], [2], null)).toThrow(
        /anchor must be ASCII/,
      );
    }
    for (const bad of ["Ab-2", "    ", "ab!c", "A_B2"]) {
      expect(encodeSnapshotLineageColumns([bad], [1], [2], null)).toHaveLength(16);
      expect(() => encodeCheckedSnapshotLineageColumns([bad], [1], [2], null)).toThrow(
        /production anchor spelling/,
      );
    }
    expect(isAnchorSpelling("Ab12")).toBe(true);
    expect(isAnchorSpelling("Ab-2")).toBe(false);
    expect(isAnchorSpelling("Ab1")).toBe(false);
    expect(isAnchorSpelling("\u0161bcd")).toBe(false);
    expect(isAnchorCode(0x41)).toBe(true);
    expect(isAnchorCode(0x2d)).toBe(false);
    expect(isAnchorCode(-1)).toBe(false);
    expect(isAnchorCode(128)).toBe(false);
  });

  it("rejects mismatched columns and non-uint32 digests or ids", () => {
    expect(() => encodeSnapshotLineageColumns(["AAAA"], [], [2], null)).toThrow(
      /one lineId and canonHash per anchor/,
    );
    expect(() => encodeSnapshotLineageColumns(["AAAA"], [1], [], null)).toThrow(
      /one lineId and canonHash per anchor/,
    );
    expect(() => encodeSnapshotLineageColumns(["AAAA"], [1], [2], [3, 4])).toThrow(
      /raw hashes must carry one entry per anchor/,
    );
    for (const bad of [-1, 1.5, 0x1_0000_0000, Number.NaN]) {
      expect(() => encodeSnapshotLineageColumns(["AAAA"], [bad], [2], null)).toThrow(
        /lineId must be a uint32/,
      );
      expect(() => encodeSnapshotLineageColumns(["AAAA"], [1], [bad], null)).toThrow(
        /canonHash must be a uint32/,
      );
      expect(() => encodeSnapshotLineageColumns(["AAAA"], [1], [2], [bad])).toThrow(
        /rawHash must be a uint32/,
      );
    }
  });

  it("validateSnapshotLineageBlob rejects wrong length, line_count and corrupt anchor bytes", () => {
    const blob = blobOf();
    expect(validateSnapshotLineageBlob(blob, 3)).toBe(blob);
    const arrayBuffer = new ArrayBuffer(blob.byteLength);
    new Uint8Array(arrayBuffer).set(blob);
    expect(validateSnapshotLineageBlob(arrayBuffer, 3)).toEqual(blob);
    expect(validateSnapshotLineageBlob(blob, 2)).toBeNull();
    expect(validateSnapshotLineageBlob(blob, 4)).toBeNull();
    expect(validateSnapshotLineageBlob(blob, -1)).toBeNull();
    expect(validateSnapshotLineageBlob(blob.slice(0, blob.length - 1), 3)).toBeNull();
    const extended = new Uint8Array(blob.length + 16);
    extended.set(blob);
    extended.set(blob.subarray(0, 16), blob.length);
    expect(validateSnapshotLineageBlob(extended, 3)).toBeNull();
    expect(validateSnapshotLineageBlob(new Uint8Array(17), 1)).toBeNull();

    const corruptSecondByte = blob.slice();
    corruptSecondByte[16 + 12 + 1] = 0x21;
    expect(validateSnapshotLineageBlob(corruptSecondByte, 3)).toBeNull();

    const corruptFirstByte = blob.slice();
    corruptFirstByte[12] = 0x80 | 0x21;
    expect(validateSnapshotLineageBlob(corruptFirstByte, 3)).toBeNull();

    const corruptThirdRecord = blob.slice();
    corruptThirdRecord[2 * 16 + 12 + 3] = 0x7f;
    expect(validateSnapshotLineageBlob(corruptThirdRecord, 3)).toBeNull();

    expect(validateSnapshotLineageBlob(blobOf(null), 3)).toEqual(blobOf(null));
  });
});

describe("packed lineage slices and splice", () => {
  const blob = blobOf();

  it("decodes line ranges with clamped bounds and empty out-of-range windows", () => {
    expect(decodeSnapshotLineageRange(blob, 2, 3)).toEqual(expectedLines().slice(1));
    expect(decodeSnapshotLineageRange(blob, 0, 1)).toEqual(expectedLines().slice(0, 1));
    expect(decodeSnapshotLineageRange(blob, -5, 2)).toEqual(expectedLines().slice(0, 2));
    expect(decodeSnapshotLineageRange(blob, 3, 99)).toEqual(expectedLines().slice(2));
    expect(decodeSnapshotLineageRange(blob, 4, 99)).toEqual([]);
    expect(decodeSnapshotLineageRange(blob, 2, 1)).toEqual([]);
    expect(decodeSnapshotLineageRange(blob, 0, 0)).toEqual([]);
  });

  it("decodes requested line numbers sorted, deduped and filtered to the valid range", () => {
    expect(
      decodeSnapshotLineageLines(blob, [3, 1, 2, 2, 0, -1, 4, 1.5, Number.NaN, Infinity]),
    ).toEqual(decodeSnapshotLineageRange(blob, 1, 3));
    expect(decodeSnapshotLineageLines(blob, [])).toEqual([]);
    expect(decodeSnapshotLineageLines(blob, [7, 0, -3])).toEqual([]);
  });

  it("rejects partial trailing records in every decoder", () => {
    const partial = new Uint8Array(17);
    expect(() => decodeSnapshotLineage(partial)).toThrow(/not a multiple of 16/);
    expect(() => decodeSnapshotLineageRange(partial, 1, 1)).toThrow(/not a multiple of 16/);
    expect(() => decodeSnapshotLineageLines(partial, [1])).toThrow(/not a multiple of 16/);
    expect(() => decodeSnapshotLineageAnchors(partial)).toThrow(/not a multiple of 16/);
    expect(() => decodeSnapshotLineageIds(partial)).toThrow(/not a multiple of 16/);
    expect(() => spliceSnapshotLineageValues(partial, 1, 0, [])).toThrow(/not a multiple of 16/);
  });

  it("splices records in place and preserves surrounding records and every field", () => {
    const inserted: SnapshotLineageLine = {
      lineId: 99,
      canonHash: 888,
      rawHash: null,
      anchor: "Zz99",
    };
    const replaced = spliceSnapshotLineageValues(blob, 2, 1, [inserted]);
    expect(replaced).toHaveLength(48);
    expect(decodeSnapshotLineage(replaced)).toEqual([
      expectedLines()[0],
      { lineNumber: 2, ...inserted },
      expectedLines()[2],
    ]);
    expect(decodeSnapshotLineage(replaced)[1]!.rawHash).toBeNull();
    expect(replaced[1 * 16 + 12]! & 0x80).toBe(0x80);

    const appended = spliceSnapshotLineageValues(blob, 4, 0, [
      { lineId: 44, canonHash: 404, rawHash: 4, anchor: "Gg78" },
    ]);
    expect(decodeSnapshotLineage(appended)).toEqual([
      ...expectedLines(),
      { lineNumber: 4, lineId: 44, canonHash: 404, rawHash: 4, anchor: "Gg78" },
    ]);

    const shrunk = spliceSnapshotLineageValues(blob, 1, 2, []);
    expect(decodeSnapshotLineage(shrunk)).toEqual([{ ...expectedLines()[2], lineNumber: 1 }]);

    const fromEmpty = spliceSnapshotLineageValues(new Uint8Array(0), 1, 0, [
      { lineId: 1, canonHash: 2, rawHash: 3, anchor: "Hh12" },
    ]);
    expect(decodeSnapshotLineage(fromEmpty)).toEqual([
      { lineNumber: 1, lineId: 1, canonHash: 2, rawHash: 3, anchor: "Hh12" },
    ]);
  });

  it("validated-lineage decode helpers agree with the blob decoders", () => {
    const lineage = prepareSnapshotLineage(blob, 3, IDENTITY);
    expect(lineage).not.toBeNull();
    if (lineage === null) return;
    expect(decodeSnapshotLineageValidated(lineage)).toEqual(expectedLines());
    expect(decodeSnapshotLineageLinesIn(lineage, [3, 1, 2, 2])).toEqual(
      decodeSnapshotLineageLines(blob, [1, 2, 3]),
    );
    expect(validatedSnapshotLineageMatches(lineage, 42, IDENTITY.snapshotHash)).toBe(true);
    expect(validatedSnapshotLineageMatches(lineage, 43, IDENTITY.snapshotHash)).toBe(false);
    expect(validatedSnapshotLineageMatches(lineage, 42, "other")).toBe(false);
    const visited: number[] = [];
    visitValidatedSnapshotLineage(lineage, (index, lineId) => {
      visited.push(index, lineId);
    });
    expect(visited).toEqual([0, 11, 1, 22, 2, 33]);
  });
});

describe("LoadedSnapshotView", () => {
  const fullBytes = blobOf([7, 8, 0]);

  it("exports lazy accessors matching the decoded entries", () => {
    const view = loadedSnapshotViewFromBlob(fullBytes, 3, IDENTITY);
    expect(view).not.toBeNull();
    if (view === null) return;
    expect(view.snapshotId).toBe(42);
    expect(view.snapshotHash).toBe(IDENTITY.snapshotHash);
    expect(view.lineCount).toBe(3);
    expect(Object.isFrozen(view)).toBe(true);
    expect(view.bytes).toEqual(fullBytes);
    expect(view.anchors()).toEqual(ANCHORS);
    expect(view.anchors()).not.toBe(view.anchors());
    expect(Array.from(view.lineIds())).toEqual(LINE_IDS);
    expect(view.digests()).toEqual({
      canonHashes: Uint32Array.from(CANON),
      rawHashes: Uint32Array.from([7, 8, 0]),
    });
    expect(view.entries()).toEqual(expectedLines([7, 8, 0]));
    for (let index = 0; index < 3; index++) {
      expect(view.anchorAt(index)).toBe(ANCHORS[index]);
      expect(view.lineIdAt(index)).toBe(LINE_IDS[index]);
      expect(view.canonHashAt(index)).toBe(CANON[index]);
      expect(view.rawHashAt(index)).toBe([7, 8, 0][index]);
    }
    for (const bad of [-1, 3, 1.5, Number.NaN]) {
      expect(() => view.anchorAt(bad)).toThrow(/out of range/);
      expect(() => view.lineIdAt(bad)).toThrow(/out of range/);
      expect(() => view.canonHashAt(bad)).toThrow(/out of range/);
      expect(() => view.rawHashAt(bad)).toThrow(/out of range/);
    }
  });

  it("reports missing raw evidence per line and at the digests level", () => {
    const mixed = loadedSnapshotViewFromBlob(blobOf([7, null, 0]), 3, IDENTITY)!;
    expect(mixed.rawHashAt(0)).toBe(7);
    expect(mixed.rawHashAt(1)).toBeNull();
    expect(mixed.rawHashAt(2)).toBe(0);
    expect(mixed.digests().rawHashes).toBeUndefined();
    expect(mixed.digests().canonHashes).toEqual(Uint32Array.from(CANON));

    const rawless = loadedSnapshotViewFromBlob(blobOf(null), 3, IDENTITY)!;
    expect([0, 1, 2].map((index) => rawless.rawHashAt(index))).toEqual([null, null, null]);
    expect(rawless.digests().rawHashes).toBeUndefined();
    expect(rawless.anchors()).toEqual(ANCHORS);
    expect(rawless.entries().map((entry) => entry.rawHash)).toEqual([null, null, null]);

    const empty = loadedSnapshotViewFromBlob(new Uint8Array(0), 0, IDENTITY)!;
    expect(empty.lineCount).toBe(0);
    expect(empty.anchors()).toEqual([]);
    expect(Array.from(empty.lineIds())).toEqual([]);
    expect(empty.digests()).toEqual({
      canonHashes: new Uint32Array(0),
      rawHashes: new Uint32Array(0),
    });
    expect(empty.entries()).toEqual([]);
    expect(empty.bytes).toHaveLength(0);
    expect(() => empty.anchorAt(0)).toThrow(/out of range/);
  });

  it("returns defensive copies of anchors, line ids, digests and bytes", () => {
    const view = loadedSnapshotViewFromBlob(fullBytes, 3, IDENTITY)!;
    const anchors = view.anchors();
    anchors[0] = "ZZZZ";
    expect(view.anchors()[0]).toBe(ANCHORS[0]);

    const ids = view.lineIds();
    ids[0] = 999;
    expect(view.lineIds()[0]).toBe(LINE_IDS[0]);

    const digests = view.digests();
    digests.canonHashes[0] = 0;
    digests.rawHashes![0] = 0;
    expect(view.digests().canonHashes[0]).toBe(CANON[0]);
    expect(view.digests().rawHashes![0]).toBe(7);

    const entries = view.entries();
    entries[0]!.anchor = "ZZZZ";
    entries[0]!.lineId = 999;
    expect(view.entries()[0]!.anchor).toBe(ANCHORS[0]);
    expect(view.entries()[0]!.lineId).toBe(LINE_IDS[0]);

    const bytes = view.bytes;
    bytes[0] = 0;
    expect(view.bytes[0]).toBe(fullBytes[0]);
  });

  it("row-bound provenance exists only for makeLoadedSnapshotViewFromRow", () => {
    const blobView = loadedSnapshotViewFromBlob(fullBytes, 3, IDENTITY)!;
    expect(rowBoundLoadedViewMeta(blobView)).toBeNull();

    const rowView = makeLoadedSnapshotViewFromRow({
      path: "/repo/a.ts",
      snapshotId: 42,
      snapshotHash: IDENTITY.snapshotHash,
      lineCount: 3,
      lineage: fullBytes,
    })!;
    expect(rowBoundLoadedViewMeta(rowView)).toEqual({
      path: "/repo/a.ts",
      snapshotId: 42,
      snapshotHash: IDENTITY.snapshotHash,
    });
    expect(Object.isFrozen(rowBoundLoadedViewMeta(rowView))).toBe(true);
    expect(rowBoundLoadedViewMeta(null)).toBeNull();
    expect(rowBoundLoadedViewMeta(undefined)).toBeNull();
    expect(rowView.anchors()).toEqual(blobView.anchors());
    expect(rowView.bytes).toEqual(fullBytes);
  });

  it("copies input bytes so later mutation of the caller's buffer cannot affect the view", () => {
    const blobInput = Uint8Array.from(fullBytes);
    const blobView = loadedSnapshotViewFromBlob(blobInput, 3, IDENTITY)!;
    blobInput.fill(0);
    expect(blobView.bytes).toEqual(fullBytes);
    expect(blobView.anchors()).toEqual(ANCHORS);

    const rowInput = Uint8Array.from(fullBytes);
    const rowView = makeLoadedSnapshotViewFromRow({
      path: "/repo/a.ts",
      snapshotId: 42,
      snapshotHash: IDENTITY.snapshotHash,
      lineCount: 3,
      lineage: rowInput,
    })!;
    rowInput.fill(0);
    expect(rowView.bytes).toEqual(fullBytes);
    expect(rowView.entries()).toEqual(expectedLines([7, 8, 0]));
  });

  it("returns null for invalid identity, path or blob shape", () => {
    expect(
      loadedSnapshotViewFromBlob(fullBytes, 3, { snapshotId: -1, snapshotHash: "h" }),
    ).toBeNull();
    expect(
      loadedSnapshotViewFromBlob(fullBytes, 3, { snapshotId: 1, snapshotHash: "" }),
    ).toBeNull();
    expect(loadedSnapshotViewFromBlob(fullBytes.slice(0, 47), 3, IDENTITY)).toBeNull();
    expect(loadedSnapshotViewFromBlob(fullBytes, 2, IDENTITY)).toBeNull();
    expect(loadedSnapshotViewFromBlob(null, 3, IDENTITY)).toBeNull();
    expect(
      makeLoadedSnapshotViewFromRow({
        path: "",
        snapshotId: 42,
        snapshotHash: IDENTITY.snapshotHash,
        lineCount: 3,
        lineage: fullBytes,
      }),
    ).toBeNull();
    expect(
      makeLoadedSnapshotViewFromRow({
        path: "/a.ts",
        snapshotId: -1,
        snapshotHash: IDENTITY.snapshotHash,
        lineCount: 3,
        lineage: fullBytes,
      }),
    ).toBeNull();
    expect(
      makeLoadedSnapshotViewFromRow({
        path: "/a.ts",
        snapshotId: 1,
        snapshotHash: "",
        lineCount: 3,
        lineage: fullBytes,
      }),
    ).toBeNull();
    expect(
      makeLoadedSnapshotViewFromRow({
        path: "/a.ts",
        snapshotId: 1,
        snapshotHash: "h",
        lineCount: 3,
        lineage: null,
      }),
    ).toBeNull();
  });
});

describe("checked encode and one-shot bind", () => {
  it("binds checked bytes once and returns copied bytes from the bound view", () => {
    const checked = encodeCheckedSnapshotLineageColumns(ANCHORS, LINE_IDS, CANON, RAW);
    expect(checked).toEqual(blobOf());
    expect(() => bindCheckedSnapshotLineage(checked, 2, IDENTITY)).toThrow(/lineCount 2/);
    const bound = bindCheckedSnapshotLineage(checked, 3, IDENTITY);
    expect(bound.snapshotId).toBe(42);
    expect(bound.snapshotHash).toBe(IDENTITY.snapshotHash);
    expect(bound.lineCount).toBe(3);
    expect(Object.isFrozen(bound)).toBe(true);
    expect(bound.bytes).toEqual(blobOf());
    const exposed = bound.bytes;
    exposed[0] = 0;
    expect(bound.bytes[0]).toBe(blobOf()[0]);
    expect(validatedSnapshotLineageMatches(bound, 42, IDENTITY.snapshotHash)).toBe(true);
    expect(() => bindCheckedSnapshotLineage(checked, 3, IDENTITY)).toThrow(
      /requires bytes produced by encodeCheckedSnapshotLineageColumns/,
    );
  });

  it("rejects unchecked, copied and plain byte arrays", () => {
    const unchecked = encodeSnapshotLineageColumns(ANCHORS, LINE_IDS, CANON, RAW);
    expect(() => bindCheckedSnapshotLineage(unchecked, 3, IDENTITY)).toThrow(
      /requires bytes produced by encodeCheckedSnapshotLineageColumns/,
    );
    expect(() => bindCheckedSnapshotLineage(unchecked.slice(), 3, IDENTITY)).toThrow(
      /requires bytes produced by encodeCheckedSnapshotLineageColumns/,
    );
    expect(() => bindCheckedSnapshotLineage(new Uint8Array(48), 3, IDENTITY)).toThrow(
      /requires bytes produced by encodeCheckedSnapshotLineageColumns/,
    );
    const checked = encodeCheckedSnapshotLineageColumns(ANCHORS, LINE_IDS, CANON, RAW);
    expect(() => bindCheckedSnapshotLineage(checked.slice(), 3, IDENTITY)).toThrow(
      /requires bytes produced by encodeCheckedSnapshotLineageColumns/,
    );
  });

  it("encodeAndBindCheckedSnapshotLineageColumns passes checked bytes to persist and keeps its identity", () => {
    let calls = 0;
    let persisted: Uint8Array | undefined;
    const bound = encodeAndBindCheckedSnapshotLineageColumns(
      ANCHORS,
      LINE_IDS,
      CANON,
      RAW,
      (bytes) => {
        calls += 1;
        persisted = bytes;
        return { snapshotId: 56, snapshotHash: "4:3:persisted" };
      },
    );
    expect(calls).toBe(1);
    expect(persisted).toEqual(blobOf());
    expect(bound).not.toBeNull();
    expect(bound!.snapshotId).toBe(56);
    expect(bound!.snapshotHash).toBe("4:3:persisted");
    expect(bound!.lineCount).toBe(3);
    expect(bound!.bytes).toEqual(blobOf());
    expect(validatedSnapshotLineageMatches(bound!, 56, "4:3:persisted")).toBe(true);
  });

  it("encodeAndBindCheckedSnapshotLineageColumns returns null when persist declines", () => {
    let calls = 0;
    const result = encodeAndBindCheckedSnapshotLineageColumns(ANCHORS, LINE_IDS, CANON, RAW, () => {
      calls += 1;
      return null;
    });
    expect(result).toBeNull();
    expect(calls).toBe(1);
  });

  it("rejects invalid identities from the persist callback", () => {
    expect(() =>
      encodeAndBindCheckedSnapshotLineageColumns(ANCHORS, LINE_IDS, CANON, RAW, () => ({
        snapshotId: -1,
        snapshotHash: "h",
      })),
    ).toThrow(/snapshotId must be a non-negative safe integer/);
    expect(() =>
      encodeAndBindCheckedSnapshotLineageColumns(ANCHORS, LINE_IDS, CANON, RAW, () => ({
        snapshotId: 1,
        snapshotHash: "",
      })),
    ).toThrow(/non-empty snapshotHash/);
  });
});

describe("packed anchor words and mirror helpers", () => {
  it("matches anchors byte-for-byte with the raw-absent high bit masked", () => {
    const blob = blobOf();
    expect(snapshotLineageAnchorsMatch(blob, ANCHORS)).toBe(true);
    expect(snapshotLineageAnchorsMatch(blobOf(null), ANCHORS)).toBe(true);
    expect(snapshotLineageAnchorsMatch(blob, ["Ab12", "Cd34", "Ef57"])).toBe(false);
    expect(snapshotLineageAnchorsMatch(blob, ["Ab12", "Cd34"])).toBe(false);
    expect(snapshotLineageAnchorsMatch(blob, ["Ab12", "Cd34", "Ef56", "Gg78"])).toBe(false);
    expect(snapshotLineageAnchorsMatch(blob, ["Ab12", "Cd34", "Ef5"])).toBe(false);
    expect(snapshotLineageAnchorsMatch(blob, ["Ab12", "Cd34", "Ef56\u0000"])).toBe(false);
    expect(snapshotLineageAnchorsMatch(new Uint8Array(0), [])).toBe(true);
    expect(snapshotLineageAnchorsMatch(new Uint8Array(17), ["Ab12", "Cd34"])).toBe(false);
  });

  it("packs anchor words and builds validated word sets", () => {
    expect(anchorWordOf("Ab12")).toBe((0x41 | (0x62 << 8) | (0x31 << 16) | (0x32 << 24)) >>> 0);
    expect(anchorWordOf("\u00c1b12")).toBe(anchorWordOf("Ab12"));
    expect(anchorWordOf("Ab1")).toBeNull();
    expect(anchorWordOf("")).toBeNull();
    expect(anchorWordOrNull("Ab12")).toBe(anchorWordOf("Ab12"));
    expect(anchorWordOrNull("Ab-2")).toBeNull();
    expect(anchorWordOrNull("\u0161bcd")).toBeNull();

    expect(anchorWordSetOf(["Ab12", "Cd34", "Ab12", "Ab-2", "Cd3"])).toEqual(
      new Set([anchorWordOf("Ab12"), anchorWordOf("Cd34")]),
    );
    expect(anchorWordSetOf([])).toEqual(new Set());

    const words = snapshotLineageAnchorWords(blobOf());
    expect(words).toEqual(new Set(ANCHORS.map((anchor) => anchorWordOf(anchor))));
    expect(snapshotLineageAnchorWords(blobOf(null))).toEqual(words);
    expect(snapshotLineageAnchorWords(new Uint8Array(0))).toEqual(new Set());
    expect(snapshotLineageAnchorWords(new Uint8Array(17))).toBeNull();
    const corrupt = blobOf();
    corrupt[12 + 1] = 0x21;
    expect(snapshotLineageAnchorWords(corrupt)).toBeNull();
  });

  it("finds displaced unique anchors in last-occurrence order", () => {
    const unique = blobOf([7, 8, 0]);
    expect(snapshotLineageDisplacedAnchors(unique, new Set())).toEqual(ANCHORS);
    expect(snapshotLineageDisplacedAnchors(unique, new Set(["Cd34"]))).toEqual(["Ab12", "Ef56"]);
    expect(snapshotLineageDisplacedAnchors(unique, new Set(ANCHORS))).toEqual([]);
    expect(snapshotLineageDisplacedAnchors(blobOf(null), new Set(["Cd34"]))).toEqual([
      "Ab12",
      "Ef56",
    ]);
    expect(snapshotLineageDisplacedAnchors(new Uint8Array(17), new Set())).toEqual([]);

    const duplicates = encodeSnapshotLineageColumns(
      ["Ab12", "Cd34", "Ab12"],
      [1, 2, 3],
      [1, 2, 3],
      [4, 5, 6],
    );
    expect(snapshotLineageDisplacedAnchors(duplicates, new Set(["Cd34"]))).toEqual(["Ab12"]);
    expect(snapshotLineageDisplacedAnchors(duplicates, new Set(["Ab12"]))).toEqual(["Cd34"]);
  });

  it("compares the deduped anchor mirror against packed words", () => {
    expect(snapshotLineageDedupedMirrorEquals(blobOf(), ANCHORS)).toBe(true);
    expect(snapshotLineageDedupedMirrorEquals(blobOf(null), ANCHORS)).toBe(true);
    expect(snapshotLineageDedupedMirrorEquals(blobOf(), ["Ab12", "Cd34", "Ef57"])).toBe(false);
    expect(snapshotLineageDedupedMirrorEquals(blobOf(), ["Ab12", "Cd34"])).toBe(false);
    expect(snapshotLineageDedupedMirrorEquals(blobOf(), [null, "Cd34", "Ef56"])).toBe(false);
    expect(snapshotLineageDedupedMirrorEquals(new Uint8Array(0), [])).toBe(true);
    expect(snapshotLineageDedupedMirrorEquals(new Uint8Array(17), ["Ab12"])).toBe(false);

    const duplicates = encodeSnapshotLineageColumns(
      ["Ab12", "Cd34", "Ab12"],
      [1, 2, 3],
      [1, 2, 3],
      [4, 5, 6],
    );
    expect(snapshotLineageDedupedMirrorEquals(duplicates, [null, "Cd34", "Ab12"])).toBe(true);
    expect(snapshotLineageDedupedMirrorEquals(duplicates, ["Ab12", "Cd34", "Ab12"])).toBe(false);
    expect(snapshotLineageDedupedMirrorEquals(duplicates, [null, "Cd34", null])).toBe(false);
    expect(snapshotLineageDedupedMirrorEquals(duplicates, [null, "Cd3X", "Ab12"])).toBe(false);
  });
});

describe("fused digest parity", () => {
  function corpus(): string[] {
    return [
      "",
      "alpha",
      "alpha beta",
      "  alpha beta  ",
      "\tindented\t",
      "trailing   ",
      "   leading",
      "interior   run",
      "a b",
      'const s = "a b";',
      "\u00a0nbsp\u00a0",
      "\u3000wide\u3000",
      "\t \u2003\u2009",
      "caf\u00e9 na\u00efve",
      "\u65e5\u672c\u8a9e\u306e\u30c6\u30ad\u30b9\u30c8",
      "emoji \ud83d\ude00 line",
      "lone surrogate a\ud800b",
      "x".repeat(64),
      `  ${"y".repeat(40)}  `,
    ];
  }

  it("lineDigestsU32 equals canonDigestU32 and rawDigestU32 separately", () => {
    for (const line of corpus()) {
      const fused = lineDigestsU32(line);
      expect(fused.canonHash, JSON.stringify(line)).toBe(canonDigestU32(line));
      expect(fused.rawHash, JSON.stringify(line)).toBe(rawDigestU32(line));
    }
    expect(canonDigestU32("  alpha  ")).not.toBe(rawDigestU32("  alpha  "));
    expect(lineDigestsU32("alpha")).toEqual({
      canonHash: rawDigestU32("alpha"),
      rawHash: rawDigestU32("alpha"),
    });
    expect(canon("  alpha  ")).toBe("alpha");
  });

  it("fillLineDigests equals per-line digests and validates slot counts", () => {
    const lines = corpus();
    const canonOut = new Uint32Array(lines.length);
    const rawOut = new Uint32Array(lines.length);
    fillLineDigests(lines, canonOut, rawOut);
    expect(Array.from(canonOut)).toEqual(lines.map((line) => canonDigestU32(line)));
    expect(Array.from(rawOut)).toEqual(lines.map((line) => rawDigestU32(line)));
    expect(() => fillLineDigests(lines, new Uint32Array(lines.length - 1), rawOut)).toThrow(
      /one canon and raw slot per line/,
    );
    expect(() => fillLineDigests(lines, canonOut, new Uint32Array(0))).toThrow(
      /one canon and raw slot per line/,
    );
    expect(() => fillLineDigests([], new Uint32Array(0), new Uint32Array(0))).not.toThrow();
  });

  it("string wrappers are exact String(u32) spellings", () => {
    for (const line of corpus()) {
      expect(canonDigest(line)).toBe(String(canonDigestU32(line)));
      expect(rawDigest(line)).toBe(String(rawDigestU32(line)));
      expect(canonDigest(line)).toMatch(/^\d+$/);
      expect(rawDigest(line)).toMatch(/^\d+$/);
    }
    for (const value of [0, 1, 0xffff_ffff, 0x8000_0000]) {
      const line = `value ${value}`;
      expect(canonDigest(line)).toBe(String(canonDigestU32(line)));
      expect(rawDigest(line)).toBe(String(rawDigestU32(line)));
    }
  });
});
