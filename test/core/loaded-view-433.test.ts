/**
 * #433 item 2: LoadedSnapshotView explicit-loop accessors return exact cached copies, and the
 * hash-store snapshot path fails closed on corrupt lineage rows without re-validating anchors.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  SNAPSHOT_LINEAGE_BYTES_PER_LINE,
  decodeSnapshotLineage,
  decodeSnapshotLineageAnchors,
  decodeSnapshotLineageIds,
  encodeSnapshotLineageColumns,
  loadedSnapshotViewFromBlob,
  makeLoadedSnapshotViewFromRow,
  validateSnapshotLineageBlob,
} from "../../src/snapshot-lineage.js";
import { HASH_RE, contentChecksum, initHasher } from "../../src/hashline/hash-assign.js";
import { loadHashStore, shutdownHashStore } from "../../src/hash-store.js";
import { hashStorePath } from "../../src/store-tenancy.js";
import { splitLines } from "../../src/utils.js";
import { getWritableTempRoot } from "../support/fixtures.js";
import { packedLineageBlob } from "../support/packed-lineage.js";

beforeAll(async () => {
  await initHasher();
});

const ANCHORS = ["Ab12", "Cd34", "Ef56", "Gh78"];
const LINE_IDS = [11, 22, 33, 44];
const CANON_HASHES = [101, 202, 303, 404];
const RAW_FULL = [7, 8, 0, 0xdeadbeef];
const IDENTITY = { snapshotId: 42, snapshotHash: "4:4:abc123" };

function blobOf(rawHashes: readonly (number | null)[] | null): Uint8Array {
  return encodeSnapshotLineageColumns(ANCHORS, LINE_IDS, CANON_HASHES, rawHashes);
}

async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(await getWritableTempRoot(), "pi-hashline-loaded-view-433-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("DSH_HOME", join(home, ".dsh"));
  vi.stubEnv("XDG_CONFIG_HOME", "");
  try {
    await run(home);
  } finally {
    shutdownHashStore();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
}

describe("LoadedSnapshotView explicit-loop accessors (#433)", () => {
  it("exposes exact bytes, anchors, line ids and digests for a valid blob", () => {
    const blob = blobOf(RAW_FULL);
    const view = loadedSnapshotViewFromBlob(blob, ANCHORS.length, IDENTITY)!;
    expect(view.snapshotId).toBe(42);
    expect(view.snapshotHash).toBe(IDENTITY.snapshotHash);
    expect(view.lineCount).toBe(ANCHORS.length);
    expect(view.bytes).toEqual(blob);
    expect(view.anchors()).toEqual(ANCHORS);
    expect(view.anchors().every((anchor) => HASH_RE.test(anchor))).toBe(true);
    expect(decodeSnapshotLineageAnchors(blob)).toEqual(ANCHORS);

    const ids = view.lineIds();
    expect(ids).toBeInstanceOf(Uint32Array);
    expect(Array.from(ids)).toEqual(LINE_IDS);
    expect(decodeSnapshotLineageIds(blob).map((entry) => entry.lineId)).toEqual(LINE_IDS);

    const digests = view.digests();
    expect(digests.canonHashes).toBeInstanceOf(Uint32Array);
    expect(digests.rawHashes).toBeInstanceOf(Uint32Array);
    expect(Array.from(digests.canonHashes)).toEqual(CANON_HASHES);
    expect(Array.from(digests.rawHashes!)).toEqual(RAW_FULL);
    expect(decodeSnapshotLineage(blob).map((line) => line.canonHash)).toEqual(CANON_HASHES);
    expect(decodeSnapshotLineage(blob).map((line) => line.rawHash)).toEqual(RAW_FULL);
  });

  it("keeps row-bound views in parity with blob views", () => {
    const blob = blobOf(RAW_FULL);
    const blobView = loadedSnapshotViewFromBlob(blob, ANCHORS.length, IDENTITY)!;
    const rowView = makeLoadedSnapshotViewFromRow({
      path: "/repo/a.ts",
      snapshotId: IDENTITY.snapshotId,
      snapshotHash: IDENTITY.snapshotHash,
      lineCount: ANCHORS.length,
      lineage: blob,
    })!;
    expect(rowView.bytes).toEqual(blobView.bytes);
    expect(rowView.anchors()).toEqual(blobView.anchors());
    expect(Array.from(rowView.lineIds())).toEqual(Array.from(blobView.lineIds()));
    expect(rowView.digests()).toEqual(blobView.digests());
  });

  it("keeps high-bit raw-missing anchors readable and rawHashes undefined in parity", () => {
    const rawMixed: (number | null)[] = [7, null, 0, 9];
    const blob = blobOf(rawMixed);
    const view = loadedSnapshotViewFromBlob(blob, ANCHORS.length, IDENTITY)!;
    expect(view.anchors()).toEqual(ANCHORS);
    expect([0, 1, 2, 3].map((index) => view.rawHashAt(index))).toEqual(rawMixed);
    const digests = view.digests();
    expect(digests.canonHashes).toBeInstanceOf(Uint32Array);
    expect(digests.canonHashes).toEqual(Uint32Array.from(CANON_HASHES));
    expect(digests.rawHashes).toBeUndefined();

    const rawless = blobOf(null);
    const rawlessView = loadedSnapshotViewFromBlob(rawless, ANCHORS.length, IDENTITY)!;
    expect(rawlessView.anchors()).toEqual(ANCHORS);
    expect(rawlessView.digests().rawHashes).toBeUndefined();
    expect(rawlessView.digests().canonHashes).toEqual(Uint32Array.from(CANON_HASHES));
  });

  it("returns fresh copies from the caches so caller mutation cannot poison later reads", () => {
    const blob = blobOf(RAW_FULL);
    const view = loadedSnapshotViewFromBlob(blob, ANCHORS.length, IDENTITY)!;

    const anchors = view.anchors();
    const anchorsAgain = view.anchors();
    expect(anchors).not.toBe(anchorsAgain);
    anchors[0] = "ZZZZ";
    anchors.push("AAAA");
    expect(view.anchors()).toEqual(ANCHORS);

    const ids = view.lineIds();
    const idsAgain = view.lineIds();
    expect(ids).not.toBe(idsAgain);
    expect(idsAgain).toBeInstanceOf(Uint32Array);
    ids[0] = 999;
    expect(Array.from(view.lineIds())).toEqual(LINE_IDS);

    const digests = view.digests();
    const digestsAgain = view.digests();
    expect(digests).not.toBe(digestsAgain);
    expect(digests.canonHashes).not.toBe(digestsAgain.canonHashes);
    expect(digests.rawHashes).not.toBe(digestsAgain.rawHashes);
    digests.canonHashes[0] = 999;
    digests.rawHashes![0] = 999;
    expect(Array.from(view.digests().canonHashes)).toEqual(CANON_HASHES);
    expect(Array.from(view.digests().rawHashes!)).toEqual(RAW_FULL);
  });

  it("still serves an empty zero-line blob through the explicit loops", () => {
    const empty = loadedSnapshotViewFromBlob(new Uint8Array(0), 0, IDENTITY)!;
    expect(empty.anchors()).toEqual([]);
    expect(empty.lineIds()).toBeInstanceOf(Uint32Array);
    expect(empty.lineIds()).toHaveLength(0);
    expect(empty.digests().canonHashes).toBeInstanceOf(Uint32Array);
    expect(empty.digests().rawHashes).toBeInstanceOf(Uint32Array);
  });
});

describe("malformed snapshot lineage blobs fail closed (#433)", () => {
  const blob = blobOf(RAW_FULL);

  function mutatedBytes(mutate: (bytes: Uint8Array) => void): Uint8Array {
    const bytes = blob.slice();
    mutate(bytes);
    return bytes;
  }

  it("rejects wrong length, line count and corrupt anchor bytes at validation and view construction", () => {
    expect(validateSnapshotLineageBlob(blob, ANCHORS.length)).toBe(blob);
    expect(validateSnapshotLineageBlob(blob, ANCHORS.length - 1)).toBeNull();
    expect(validateSnapshotLineageBlob(blob, ANCHORS.length + 1)).toBeNull();
    expect(validateSnapshotLineageBlob(null, ANCHORS.length)).toBeNull();
    expect(validateSnapshotLineageBlob(blob, -1)).toBeNull();

    const wrongLength = blob.slice(0, blob.length - SNAPSHOT_LINEAGE_BYTES_PER_LINE);
    const badAnchorByte = mutatedBytes((bytes) => {
      bytes[12 + 1] = 0x2d;
    });
    const badMaskedFirstByte = mutatedBytes((bytes) => {
      bytes[12] = 0x80 | 0x2d;
    });
    const badThirdRecord = mutatedBytes((bytes) => {
      bytes[2 * 16 + 12 + 3] = 0x7f;
    });
    for (const bad of [wrongLength, badAnchorByte, badMaskedFirstByte, badThirdRecord]) {
      expect(validateSnapshotLineageBlob(bad, ANCHORS.length)).toBeNull();
      expect(loadedSnapshotViewFromBlob(bad, ANCHORS.length, IDENTITY)).toBeNull();
      expect(
        makeLoadedSnapshotViewFromRow({
          path: "/repo/a.ts",
          snapshotId: IDENTITY.snapshotId,
          snapshotHash: IDENTITY.snapshotHash,
          lineCount: ANCHORS.length,
          lineage: bad,
        }),
      ).toBeNull();
    }
  });
});

describe("hash-store snapshot path stays fail-closed on corrupt lineage rows (#433)", () => {
  const content = "alpha\nbeta\ngamma\n";
  const anchors = ["Ab12", "Cd34", "Ef56"];
  const packedBlob = packedLineageBlob(anchors, [11, 22, 33], [101, 202, 303], [7, null, 0]);

  async function seedSnapshot(path: string): Promise<void> {
    const store = await loadHashStore();
    store.upsertSnapshot(
      path,
      contentChecksum(content),
      splitLines(content).length,
      anchors,
      content,
    );
    shutdownHashStore();
  }

  function rewriteLineage(path: string, lineage: Uint8Array, packed: boolean): void {
    const db = new DatabaseSync(hashStorePath());
    try {
      if (packed) {
        db.prepare("UPDATE file_snapshots SET lineage = ?, lineage_mode = NULL WHERE path = ?").run(
          lineage,
          path,
        );
      } else {
        db.prepare("UPDATE file_snapshots SET lineage = ? WHERE path = ?").run(lineage, path);
      }
    } finally {
      db.close();
    }
  }

  it("returns the validated anchors and view for a healthy packed lineage row", async () => {
    await withTempHome(async () => {
      const path = "/loaded-view-packed-valid.ts";
      await seedSnapshot(path);
      rewriteLineage(path, packedBlob, true);

      const store = await loadHashStore();
      expect(store.getSnapshot(path, content)).toEqual(anchors);
      const view = store.getSnapshotView(path, content);
      expect(view).toBeDefined();
      expect(view!.anchors()).toEqual(anchors);
      expect(Array.from(view!.lineIds())).toEqual([11, 22, 33]);
      expect(Array.from(view!.digests().canonHashes)).toEqual([101, 202, 303]);
      expect(view!.digests().rawHashes).toBeUndefined();
    });
  });

  it("returns undefined without throwing when packed anchor bytes are corrupt", async () => {
    await withTempHome(async () => {
      const path = "/loaded-view-corrupt-anchor.ts";
      await seedSnapshot(path);
      const corrupt = packedBlob.slice();
      corrupt[12 + 1] = 0x2d;
      rewriteLineage(path, corrupt, true);

      const store = await loadHashStore();
      expect(() => store.getSnapshot(path, content)).not.toThrow();
      expect(store.getSnapshot(path, content)).toBeUndefined();
      expect(() => store.getSnapshotView(path, content)).not.toThrow();
      expect(store.getSnapshotView(path, content)).toBeUndefined();
    });
  });

  it("returns undefined without throwing when packed lineage is truncated", async () => {
    await withTempHome(async () => {
      const path = "/loaded-view-truncated.ts";
      await seedSnapshot(path);
      rewriteLineage(path, packedBlob.slice(0, packedBlob.length - 16), true);

      const store = await loadHashStore();
      expect(() => store.getSnapshot(path, content)).not.toThrow();
      expect(store.getSnapshot(path, content)).toBeUndefined();
      expect(() => store.getSnapshotView(path, content)).not.toThrow();
      expect(store.getSnapshotView(path, content)).toBeUndefined();
    });
  });

  it("returns undefined without throwing when the chunked lineage manifest is corrupt", async () => {
    await withTempHome(async () => {
      const path = "/loaded-view-corrupt-manifest.ts";
      await seedSnapshot(path);
      const db = new DatabaseSync(hashStorePath());
      try {
        db.prepare(
          "UPDATE file_snapshots SET lineage = zeroblob(length(lineage)) WHERE path = ?",
        ).run(path);
      } finally {
        db.close();
      }

      const store = await loadHashStore();
      expect(() => store.getSnapshot(path, content)).not.toThrow();
      expect(store.getSnapshot(path, content)).toBeUndefined();
      expect(() => store.getSnapshotView(path, content)).not.toThrow();
      expect(store.getSnapshotView(path, content)).toBeUndefined();
    });
  });
});
