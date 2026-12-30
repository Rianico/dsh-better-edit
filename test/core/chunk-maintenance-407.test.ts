import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { initHasher } from "../../src/hashline/hash-assign.js";
import {
  ensureLineageTables,
  createLineageStore,
  type LineageStore,
} from "../../src/snapshot-store/lineage-store.js";
import { ensureSnapshotCommittedBytesCounter } from "../../src/snapshot-store/committed-bytes.js";
import { ensureSnapshotChunkBytesCounter } from "../../src/snapshot-store/chunk-bytes.js";
import { vacuumSnapshots } from "../../src/snapshot-store/index.js";
import { snapshotEpochPrefix } from "../../src/snapshot-store/epoch.js";
import {
  SNAPSHOT_LINEAGE_CHUNK_BYTES,
  chunkHashHex,
  chunkPackedLineageBytes,
  lineageChunkHash,
  parseChunkManifest,
  reclaimUnreferencedLineageChunks,
} from "../../src/snapshot-lineage.js";
import {
  createDbJanitorStoreFace,
  runJanitorPass,
  type JanitorSettings,
  type JanitorStoreFace,
} from "../../src/store-janitor.js";
import { danglingChunklessSnapshotIds } from "../../src/lease-expiry.js";
import { packedLineageBlob, validAnchorsFor } from "../support/packed-lineage.js";

beforeAll(async () => {
  await initHasher();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const NOW = 10_000_000_000;
const settings: JanitorSettings = {
  janitor: "on",
  janitorIntervalMs: 86_400_000,
  janitorBatchSize: 64,
  undo_ttl_s: 3600,
};

function contentFor(count: number, changedIndex?: number): string {
  return Array.from({ length: count }, (_, index) =>
    index === changedIndex ? `changed${index}` : `line${index}`,
  ).join("\n");
}

function createFileUndoTable(db: DatabaseSync): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS file_undo (" +
      "path TEXT PRIMARY KEY, content TEXT NOT NULL, bom TEXT NOT NULL, ending TEXT NOT NULL, " +
      "hashes TEXT NOT NULL, result_content TEXT NOT NULL, snapshot_hash TEXT, " +
      "updated_at INTEGER NOT NULL)",
  );
}

function open(): { db: DatabaseSync; lineage: LineageStore } {
  const db = new DatabaseSync(":memory:");
  createFileUndoTable(db);
  const lineage = createLineageStore(db);
  ensureSnapshotCommittedBytesCounter(db);
  ensureSnapshotChunkBytesCounter(db);
  return { db, lineage };
}

function openWithoutChunkCounter(): { db: DatabaseSync; lineage: LineageStore } {
  const db = new DatabaseSync(":memory:");
  createFileUndoTable(db);
  const lineage = createLineageStore(db);
  ensureSnapshotCommittedBytesCounter(db);
  return { db, lineage };
}

function chunkCount(db: DatabaseSync): number {
  return Number((db.prepare("SELECT COUNT(*) AS n FROM lineage_chunks").get() as { n: number }).n);
}

function chunkHashes(db: DatabaseSync): string[] {
  return (
    db.prepare("SELECT chunk_hash FROM lineage_chunks").all() as { chunk_hash: Uint8Array }[]
  ).map((row) => chunkHashHex(row.chunk_hash));
}

function chunkCounterBytes(db: DatabaseSync): number {
  return (
    db.prepare("SELECT bytes FROM snapshot_chunk_bytes WHERE id = 1").get() as { bytes: number }
  ).bytes;
}

function committedCounterBytes(db: DatabaseSync): number {
  return (
    db.prepare("SELECT bytes FROM snapshot_committed_bytes WHERE id = 1").get() as {
      bytes: number;
    }
  ).bytes;
}

function commitContent(lineage: LineageStore, path: string, content: string, tag: string): number {
  return lineage.commitSnapshot({
    path,
    content,
    hashes: validAnchorsFor(content, tag),
  }).snapshotId;
}

function insertChunkedRow(
  db: DatabaseSync,
  row: {
    path: string;
    snapshotHash: string;
    lineCount: number;
    manifest: Uint8Array | null;
    createdAt?: number;
  },
): number {
  const info = db
    .prepare(
      "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, lineage, lineage_mode) " +
        "VALUES (?, ?, ?, ?, 1, ?, 'chunked')",
    )
    .run(row.path, row.snapshotHash, row.lineCount, row.createdAt ?? 1000, row.manifest);
  return Number(info.lastInsertRowid);
}

function insertChunks(
  db: DatabaseSync,
  chunks: readonly { hash: Uint8Array; data: Uint8Array }[],
): void {
  for (const chunk of chunks) {
    db.prepare("INSERT OR IGNORE INTO lineage_chunks (chunk_hash, data) VALUES (?, ?)").run(
      chunk.hash,
      chunk.data,
    );
  }
}

function packedRow(copy: boolean, tag: string): Uint8Array {
  const count = 1200;
  const anchors = validAnchorsFor(contentFor(count), tag);
  const packed = packedLineageBlob(
    anchors,
    anchors.map((_, index) => index + 1),
    anchors.map(() => 0),
    null,
  );
  if (copy) packed[10 * 16 + 4] = 0x7f;
  return packed;
}

describe("vacuum chunk pricing and reclaim (#407)", () => {
  it("prices shared chunks once and reclaims only after the last referencer is gone", () => {
    const { db, lineage } = open();
    const count = 1500;
    commitContent(lineage, "/vac.ts", contentFor(count), "vac");
    commitContent(lineage, "/vac.ts", contentFor(count, 10), "vac");
    expect(chunkCount(db)).toBe(3);

    const result = vacuumSnapshots(db);
    expect(result.evicted).toBe(0);
    expect(result.totalBytes).toBe(2 * 16 + 2 * SNAPSHOT_LINEAGE_CHUNK_BYTES + 476 * 16);

    const rows = db
      .prepare(
        "SELECT snapshot_id, lineage FROM file_snapshots WHERE path = ? " +
          "ORDER BY created_at ASC, snapshot_id ASC",
      )
      .all("/vac.ts") as { snapshot_id: number; lineage: Uint8Array }[];
    expect(rows).toHaveLength(2);
    const sharedHash = chunkHashHex(parseChunkManifest(rows[1]!.lineage, count)![1]!);

    db.prepare("DELETE FROM file_snapshots WHERE snapshot_id = ?").run(rows[0]!.snapshot_id);
    vacuumSnapshots(db);
    expect(chunkCount(db)).toBe(3);
    expect(reclaimUnreferencedLineageChunks(db).chunks).toBe(1);
    expect(chunkCount(db)).toBe(2);
    expect(chunkHashes(db)).toContain(sharedHash);

    db.prepare("DELETE FROM file_snapshots WHERE path = ?").run("/vac.ts");
    const empty = vacuumSnapshots(db);
    expect(empty.totalBytes).toBe(0);
    expect(chunkCount(db)).toBe(0);
  });

  it("eviction reclaims unique chunks and keeps a chunk shared by surviving snapshots", () => {
    const { db, lineage } = open();
    const count = 1500;
    for (let version = 0; version < 12; version++) {
      commitContent(lineage, "/evict.ts", contentFor(count, 10 + version * 10), "evict");
    }
    const beforeChunks = chunkCount(db);
    expect(beforeChunks).toBe(13);
    const newestRow = db
      .prepare(
        "SELECT lineage FROM file_snapshots WHERE path = ? " +
          "ORDER BY created_at DESC, snapshot_id DESC LIMIT 1",
      )
      .get("/evict.ts") as { lineage: Uint8Array };
    const sharedHash = chunkHashHex(parseChunkManifest(newestRow.lineage, count)![1]!);
    expect(chunkCounterBytes(db)).toBe(12 * SNAPSHOT_LINEAGE_CHUNK_BYTES + 476 * 16);

    const result = vacuumSnapshots(db);
    expect(result.evicted).toBe(2);
    expect(result.totalBytes).toBe(10 * 16 + 10 * SNAPSHOT_LINEAGE_CHUNK_BYTES + 476 * 16);
    expect(result.pinnedBytes).toBe(0);
    expect(chunkCount(db)).toBe(11);
    expect(chunkHashes(db)).toContain(sharedHash);
  });

  it("keeps a pinned snapshot's own and shared chunks and counts pinnedBytes post-eviction", () => {
    const { db, lineage } = open();
    const count = 1500;
    for (let version = 0; version < 12; version++) {
      commitContent(lineage, "/pinned.ts", contentFor(count, 10 + version * 10), "pinned");
    }
    const oldest = db
      .prepare(
        "SELECT snapshot_id, snapshot_hash, lineage FROM file_snapshots WHERE path = ? " +
          "ORDER BY created_at ASC, snapshot_id ASC LIMIT 1",
      )
      .get("/pinned.ts") as { snapshot_id: number; snapshot_hash: string; lineage: Uint8Array };
    const sharedHash = chunkHashHex(parseChunkManifest(oldest.lineage, count)![1]!);
    db.prepare(
      "INSERT INTO file_undo (path, content, bom, ending, hashes, result_content, snapshot_hash, updated_at) " +
        "VALUES (?, 'x', '', '\\n', '[]', 'x', ?, ?)",
    ).run("/pinned.ts", oldest.snapshot_hash, NOW);
    expect(chunkCount(db)).toBe(13);

    const result = vacuumSnapshots(db);
    expect(result.evicted).toBe(2);
    expect(result.pinnedBytes).toBe(16 + SNAPSHOT_LINEAGE_CHUNK_BYTES + 476 * 16);
    expect(
      db
        .prepare("SELECT snapshot_id FROM file_snapshots WHERE snapshot_id = ?")
        .get(oldest.snapshot_id),
    ).toBeDefined();
    expect(chunkCount(db)).toBe(11);
    expect(chunkHashes(db)).toContain(sharedHash);
  });

  it("malformed manifest is diagnosed, priced at its manifest bytes, and defers orphan reclaim", () => {
    const { db, lineage } = open();
    const goodContent = contentFor(1200);
    commitContent(lineage, "/good.ts", goodContent, "good");
    insertChunkedRow(db, {
      path: "/bad-manifest.ts",
      snapshotHash: `${snapshotEpochPrefix()}bad`,
      lineCount: 1200,
      manifest: new Uint8Array(7),
      createdAt: 2000,
    });
    const orphanData = new Uint8Array(SNAPSHOT_LINEAGE_CHUNK_BYTES).fill(3);
    insertChunks(db, [{ hash: lineageChunkHash(orphanData), data: orphanData }]);
    expect(chunkCount(db)).toBe(3);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = vacuumSnapshots(db);
    expect(result.totalBytes).toBe(7 + 16 + 1200 * 16);
    expect(warn.mock.calls.map((call) => String(call[0])).join("\n")).toContain(
      "malformed chunked lineage manifest",
    );

    expect(reclaimUnreferencedLineageChunks(db).chunks).toBe(0);
    expect(chunkCount(db)).toBe(3);
    db.prepare("DELETE FROM file_snapshots WHERE path = ?").run("/bad-manifest.ts");
    expect(reclaimUnreferencedLineageChunks(db).chunks).toBe(1);
    expect(chunkCount(db)).toBe(2);
  });

  it("missing chunk rows are priced at 0 actual bytes, not the expected span", () => {
    const { db, lineage } = open();
    const content = contentFor(1200);
    commitContent(lineage, "/missing-price.ts", content, "missing");
    const row = db
      .prepare("SELECT lineage FROM file_snapshots WHERE path = ?")
      .get("/missing-price.ts") as { lineage: Uint8Array };
    const hashes = parseChunkManifest(row.lineage, 1200)!;
    db.prepare("DELETE FROM lineage_chunks WHERE chunk_hash = ?").run(hashes[1]!);
    const result = vacuumSnapshots(db);
    expect(result.totalBytes).toBe(16 + SNAPSHOT_LINEAGE_CHUNK_BYTES);
  });

  it("falls back to expected chunk spans when the chunk-length listing fails", () => {
    const { db, lineage } = open();
    commitContent(lineage, "/listing-fails.ts", contentFor(1200), "listing");
    db.exec("DROP TABLE lineage_chunks");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = vacuumSnapshots(db);
    expect(result.evicted).toBe(0);
    expect(result.totalBytes).toBe(16 + 1200 * 16);
    expect(warn.mock.calls.map((call) => String(call[0])).join("\n")).toContain(
      "chunk length listing skipped",
    );
  });

  it("a dirty one-line write on a 3000-line snapshot adds one chunk and vacuum prices all unique chunks", () => {
    const { db, lineage } = open();
    const count = 3000;
    commitContent(lineage, "/dirty.ts", contentFor(count), "dirty");
    expect(chunkCount(db)).toBe(3);
    const bytesBefore = chunkCounterBytes(db);
    expect(bytesBefore).toBe(count * 16);

    commitContent(lineage, "/dirty.ts", contentFor(count, 1500), "dirty");
    expect(chunkCount(db)).toBe(4);
    expect(chunkCounterBytes(db) - bytesBefore).toBe(SNAPSHOT_LINEAGE_CHUNK_BYTES);
    expect(committedCounterBytes(db)).toBe(48);

    db.prepare("UPDATE snapshot_committed_bytes SET bytes = 1 WHERE id = 1").run();
    const result = vacuumSnapshots(db);
    expect(result.evicted).toBe(0);
    expect(result.totalBytes).toBe(2 * 24 + chunkCounterBytes(db));
    expect(result.totalBytes).toBe(48 + 3 * SNAPSHOT_LINEAGE_CHUNK_BYTES + 15232);
    expect(committedCounterBytes(db)).toBe(48);
  });

  it("falls through the fast path when the chunk counter is absent", () => {
    const { db, lineage } = openWithoutChunkCounter();
    commitContent(lineage, "/no-chunk-counter.ts", contentFor(10), "no-counter");
    const newestId = commitContent(
      lineage,
      "/no-chunk-counter.ts",
      contentFor(10, 2),
      "no-counter",
    );
    const committed = committedCounterBytes(db);
    const chunkBytes = Number(
      (
        db.prepare("SELECT COALESCE(SUM(length(data)), 0) AS n FROM lineage_chunks").get() as {
          n: number;
        }
      ).n,
    );
    const result = vacuumSnapshots(db, { protectSnapshotIds: [newestId] });
    expect(result.evicted).toBe(0);
    expect(result.totalBytes).toBe(committed + chunkBytes);
    expect(result.totalBytes).toBeGreaterThan(committed);
  });
});

function openJanitorStore(): { db: DatabaseSync } {
  const db = new DatabaseSync(":memory:");
  ensureLineageTables(db);
  db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  createFileUndoTable(db);
  db.exec(
    "CREATE TABLE IF NOT EXISTS served_session_meta (" +
      "session_id TEXT NOT NULL, file_path TEXT NOT NULL, hashes TEXT, updated_at INTEGER NOT NULL, " +
      "PRIMARY KEY (session_id, file_path))",
  );
  return { db };
}

function janitorFaceWithoutCompaction(db: DatabaseSync): JanitorStoreFace {
  const face = createDbJanitorStoreFace(db);
  return { ...face, compact: undefined };
}

describe("janitor chunk reclaim and dangling chunk validation (#407)", () => {
  it("deletes a foreign snapshot and reclaims only its unique chunk, reporting the bytes", async () => {
    const { db } = openJanitorStore();
    const current = chunkPackedLineageBytes(packedRow(false, "jan"));
    const foreign = chunkPackedLineageBytes(packedRow(true, "jan"));
    insertChunks(db, [...current.chunks, ...foreign.chunks]);
    expect(chunkCount(db)).toBe(3);
    const sharedHash = chunkHashHex(parseChunkManifest(current.manifest, 1200)![1]!);
    insertChunkedRow(db, {
      path: "/janitor.ts",
      snapshotHash: `${snapshotEpochPrefix()}current`,
      lineCount: 1200,
      manifest: current.manifest,
      createdAt: 1000,
    });
    insertChunkedRow(db, {
      path: "/janitor.ts",
      snapshotHash: "0:0:foreign",
      lineCount: 1200,
      manifest: foreign.manifest,
      createdAt: 900,
    });
    expect(danglingChunklessSnapshotIds(db, 10)).toEqual([]);

    const notices: string[] = [];
    const outcome = await runJanitorPass(
      janitorFaceWithoutCompaction(db),
      { now: () => NOW },
      settings,
      { deepCheck: () => true, notice: (message) => notices.push(message) },
    );
    expect(outcome.ran).toBe(true);
    expect(outcome.counts.foreignGenerationSnapshots).toBe(1);
    expect(outcome.reclaimedLineageBytes).toBe(SNAPSHOT_LINEAGE_CHUNK_BYTES);
    expect(chunkCount(db)).toBe(2);
    expect(chunkHashes(db)).toContain(sharedHash);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("foreignGenerationSnapshots=1");
    expect(notices[0]).toContain(`reclaimedLineageBytes=${SNAPSHOT_LINEAGE_CHUNK_BYTES}`);
  });

  it("deletes chunked snapshots whose chunk rows are missing and counts them under danglingSnapshots", async () => {
    const { db } = openJanitorStore();
    const healthy = chunkPackedLineageBytes(packedRow(false, "jan-healthy"));
    const missing = chunkPackedLineageBytes(packedRow(true, "jan-missing"));
    insertChunks(db, healthy.chunks);
    insertChunkedRow(db, {
      path: "/healthy.ts",
      snapshotHash: `${snapshotEpochPrefix()}healthy`,
      lineCount: 1200,
      manifest: healthy.manifest,
      createdAt: 1000,
    });
    const missingId = insertChunkedRow(db, {
      path: "/missing.ts",
      snapshotHash: `${snapshotEpochPrefix()}missing`,
      lineCount: 1200,
      manifest: missing.manifest,
      createdAt: 1100,
    });
    expect(danglingChunklessSnapshotIds(db, 10)).toEqual([missingId]);

    const outcome = await runJanitorPass(
      janitorFaceWithoutCompaction(db),
      { now: () => NOW },
      settings,
      { deepCheck: () => true },
    );
    expect(outcome.counts.danglingSnapshots).toBe(1);
    expect(
      db.prepare("SELECT snapshot_id FROM file_snapshots WHERE snapshot_id = ?").get(missingId),
    ).toBeUndefined();
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM file_snapshots WHERE path = '/healthy.ts'").get(),
    ).toEqual({ n: 1 });
    expect(chunkCount(db)).toBe(2);
  });

  it("never exposes lineage_chunks to the batched DELETE path", () => {
    const { db } = openJanitorStore();
    const face = createDbJanitorStoreFace(db);
    expect(() => face.deleteBatched("lineage_chunks", { sql: "1 = 1", params: [] }, 10)).toThrow(
      /unknown family table/,
    );
  });
});
