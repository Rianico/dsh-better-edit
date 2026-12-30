/**
 * Chunked lineage engine (#407 wave 1): dual-seed xxh32 keys, manifest bounds, content-addressed
 * dirty-chunk persistence with predecessor reuse, generation-keyed cache (skip-fetch, heal,
 * collision, ABA), windowed range assembly, fail-closed corruption handling, reclaim, and
 * packed-to-chunked migration.
 */
import { describe, expect, it } from "vitest";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SERVED_MAX_LINES } from "../../src/hashline/geometry.js";
import {
  SNAPSHOT_LINEAGE_BYTES_PER_LINE,
  SNAPSHOT_LINEAGE_CHUNK_BYTES,
  SNAPSHOT_LINEAGE_CHUNK_LINES,
  SNAPSHOT_LINEAGE_CHUNKED_MODE,
  assembleChunkedLineageBytes,
  assembleChunkedLineageRangeBytes,
  chunkHashHex,
  chunkHashKeysOfManifest,
  chunkPackedLineageBytes,
  clearValidatedLineageChunkCache,
  deleteUnreferencedLineageChunks,
  encodeSnapshotLineageColumns,
  findUnreferencedLineageChunkHashes,
  lineageChunkHash,
  migrateLineageToChunked,
  parseChunkManifest,
  persistLineageChunks,
  reclaimUnreferencedLineageChunks,
  resolveSnapshotLineageBytes,
  resolveSnapshotLineageRangeBytes,
  seedValidatedLineageChunk_TEST_ONLY,
  snapshotLineageRangeLineIdsPresent,
  validatedLineageChunkCacheStamp,
  validatedLineageChunkCacheStats,
  xxh32Bytes,
} from "../../src/snapshot-lineage.js";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

function encodeAnchor(index: number): string {
  return (
    ALPHABET[Math.floor(index / 238328) % 62]! +
    ALPHABET[Math.floor(index / 3844) % 62]! +
    ALPHABET[Math.floor(index / 62) % 62]! +
    ALPHABET[index % 62]!
  );
}

function packedFor(count: number): Uint8Array {
  const anchors = Array.from({ length: count }, (_, index) => encodeAnchor(index));
  const lineIds = Array.from({ length: count }, (_, index) => index + 1);
  const canonHashes = Array.from({ length: count }, (_, index) => (index * 17 + 3) >>> 0);
  const rawHashes = Array.from({ length: count }, (_, index) =>
    index % 5 === 0 ? null : (index * 31 + 7) >>> 0,
  );
  return encodeSnapshotLineageColumns(anchors, lineIds, canonHashes, rawHashes);
}

function dirtyLine(packed: Uint8Array, lineIndex: number): Uint8Array {
  const changed = Uint8Array.from(packed);
  changed[lineIndex * SNAPSHOT_LINEAGE_BYTES_PER_LINE + 4] ^= 0xff;
  return changed;
}

function createChunkedSchema(db: DatabaseSync): void {
  db.exec(
    "CREATE TABLE file_snapshots (" +
      "snapshot_id INTEGER PRIMARY KEY AUTOINCREMENT, " +
      "path TEXT NOT NULL, snapshot_hash TEXT NOT NULL, line_count INTEGER NOT NULL, " +
      "created_at INTEGER NOT NULL, committed INTEGER NOT NULL DEFAULT 1, " +
      "lineage BLOB, lineage_mode TEXT)",
  );
  db.exec("CREATE TABLE lineage_chunks (chunk_hash BLOB PRIMARY KEY, data BLOB NOT NULL)");
  db.exec(
    "CREATE TABLE snapshot_chunk_bytes (" +
      "id INTEGER PRIMARY KEY CHECK (id = 1), " +
      "bytes INTEGER NOT NULL, generation INTEGER NOT NULL DEFAULT 0)",
  );
  db.exec("INSERT INTO snapshot_chunk_bytes (id, bytes, generation) VALUES (1, 0, 0)");
  db.exec(
    "CREATE TRIGGER trg_snapshot_chunk_bytes_insert AFTER INSERT ON lineage_chunks BEGIN " +
      "UPDATE snapshot_chunk_bytes SET bytes = bytes + length(NEW.data), generation = generation + 1 WHERE id = 1; END",
  );
  db.exec(
    "CREATE TRIGGER trg_snapshot_chunk_bytes_delete AFTER DELETE ON lineage_chunks BEGIN " +
      "UPDATE snapshot_chunk_bytes SET bytes = bytes - length(OLD.data), generation = generation + 1 WHERE id = 1; END",
  );
  db.exec(
    "CREATE TRIGGER trg_snapshot_chunk_bytes_update AFTER UPDATE ON lineage_chunks BEGIN " +
      "UPDATE snapshot_chunk_bytes SET bytes = bytes - length(OLD.data) + length(NEW.data), generation = generation + 1 WHERE id = 1; END",
  );
}

function createLegacySchema(db: DatabaseSync): void {
  db.exec(
    "CREATE TABLE file_snapshots (" +
      "snapshot_id INTEGER PRIMARY KEY AUTOINCREMENT, " +
      "path TEXT NOT NULL, snapshot_hash TEXT NOT NULL, line_count INTEGER NOT NULL, " +
      "created_at INTEGER NOT NULL, committed INTEGER NOT NULL DEFAULT 1, lineage BLOB)",
  );
}

function insertLegacySnapshot(
  db: DatabaseSync,
  path: string,
  lineCount: number,
  lineage: Uint8Array,
): number {
  const info = db
    .prepare(
      "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, lineage) " +
        "VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(path, `hash-${path}`, lineCount, 1000, 1, lineage);
  return Number(info.lastInsertRowid);
}

function insertChunkedSnapshot(
  db: DatabaseSync,
  path: string,
  lineCount: number,
  lineage: Uint8Array,
  committed = 1,
): number {
  const info = db
    .prepare(
      "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, lineage, lineage_mode) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(path, `hash-${path}`, lineCount, 1000, committed, lineage, SNAPSHOT_LINEAGE_CHUNKED_MODE);
  return Number(info.lastInsertRowid);
}

function chunkCount(db: DatabaseSync): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM lineage_chunks").get() as { n: number }).n;
}

function chunkBytes(db: DatabaseSync): number {
  return (
    db.prepare("SELECT COALESCE(SUM(length(data)), 0) AS n FROM lineage_chunks").get() as {
      n: number;
    }
  ).n;
}

function counter(db: DatabaseSync): { bytes: number; generation: number } {
  return db.prepare("SELECT bytes, generation FROM snapshot_chunk_bytes WHERE id = 1").get() as {
    bytes: number;
    generation: number;
  };
}

function totalChanges(db: DatabaseSync): number {
  return (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
}

function chunkRow(db: DatabaseSync, hash: Uint8Array): Uint8Array | undefined {
  const row = db.prepare("SELECT data FROM lineage_chunks WHERE chunk_hash = ?").get(hash) as
    | { data: Uint8Array }
    | undefined;
  return row?.data;
}

function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { name?: string } | undefined;
  return row?.name === table;
}

function columnExists(db: DatabaseSync, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return rows.some((row) => row.name === column);
}

function inTransaction(db: DatabaseSync): boolean {
  return (db as unknown as { isTransaction?: boolean }).isTransaction === true;
}

interface SqlProbe {
  statements: string[];
  runs: string[];
  chunkFetches: number[];
  restore(): void;
}

function installSqlProbe(): SqlProbe {
  const dbProto = DatabaseSync.prototype as unknown as {
    prepare: (sql: string) => StatementSync;
  };
  const stmtProto = StatementSync.prototype as unknown as Record<
    string,
    (...args: never[]) => unknown
  >;
  const originalPrepare = dbProto.prepare;
  const originalRun = stmtProto.run!;
  const originalGet = stmtProto.get!;
  const originalAll = stmtProto.all!;
  const sqlByStmt = new WeakMap<object, string>();
  const probe: SqlProbe = {
    statements: [],
    runs: [],
    chunkFetches: [],
    restore: () => {
      dbProto.prepare = originalPrepare;
      stmtProto.run = originalRun;
      stmtProto.get = originalGet;
      stmtProto.all = originalAll;
    },
  };
  dbProto.prepare = function patchedPrepare(this: unknown, sql: string) {
    const statement = originalPrepare.call(this, sql);
    sqlByStmt.set(statement as object, sql);
    probe.statements.push(sql);
    return statement;
  };
  stmtProto.run = function patchedRun(this: object, ...args: never[]) {
    const sql = sqlByStmt.get(this);
    if (sql !== undefined) probe.runs.push(sql);
    return originalRun.apply(this, args);
  } as typeof originalRun;
  stmtProto.get = function patchedGet(this: object, ...args: never[]) {
    const row = originalGet.apply(this, args);
    const sql = sqlByStmt.get(this);
    if (
      sql !== undefined &&
      sql.includes("FROM lineage_chunks") &&
      typeof row === "object" &&
      row !== null &&
      (row as { data?: unknown }).data instanceof Uint8Array
    ) {
      probe.chunkFetches.push((row as { data: Uint8Array }).data.byteLength);
    }
    return row;
  } as typeof originalGet;
  stmtProto.all = function patchedAll(this: object, ...args: never[]) {
    const rows = originalAll.apply(this, args);
    const sql = sqlByStmt.get(this);
    if (sql !== undefined && sql.includes("FROM lineage_chunks") && Array.isArray(rows)) {
      for (const row of rows as { data?: unknown }[]) {
        if (row !== null && typeof row === "object" && row.data instanceof Uint8Array) {
          probe.chunkFetches.push(row.data.byteLength);
        }
      }
    }
    return rows;
  } as typeof originalAll;
  return probe;
}

const HASH_VECTORS: [string, Uint8Array, string][] = [
  ["empty", new Uint8Array(0), "055dcc02e78ab736"],
  ["one byte", new Uint8Array([1]), "31f792384f115e2f"],
  ["31 bytes (tail)", new Uint8Array(31).fill(7), "9b7c2ebe82225f89"],
  ["32 bytes (stripe)", new Uint8Array(32).fill(7), "75b84d81011d594f"],
  ["100 bytes", new Uint8Array(100).map((_, index) => index % 127), "44ba897f246f99fa"],
  [
    "full chunk",
    new Uint8Array(SNAPSHOT_LINEAGE_CHUNK_BYTES).map((_, index) => (index * 31) % 128),
    "9e879420692770f9",
  ],
];

describe("dual-seed xxh32 chunk hash", () => {
  it("pins known vectors for the 8-byte LE dual-seed key", () => {
    for (const [name, bytes, expected] of HASH_VECTORS) {
      expect(chunkHashHex(lineageChunkHash(bytes)), name).toBe(expected);
    }
    expect(lineageChunkHash(new Uint8Array([1])).byteLength).toBe(8);
  });

  it("is deterministic and seed-sensitive", () => {
    const bytes = HASH_VECTORS[5]![1];
    expect(xxh32Bytes(bytes, 0)).toBe(xxh32Bytes(bytes.slice(), 0));
    expect(xxh32Bytes(bytes, 0)).not.toBe(xxh32Bytes(bytes, 0x9e3779b1));
    expect(chunkHashHex(lineageChunkHash(bytes))).toBe(
      chunkHashHex(lineageChunkHash(bytes.slice())),
    );
  });

  it("avalanches: a 1-byte flip changes the full-chunk hash", () => {
    const base = HASH_VECTORS[5]![1];
    for (const at of [0, 8000, base.byteLength - 1]) {
      const flipped = base.slice();
      flipped[at] ^= 1;
      expect(chunkHashHex(lineageChunkHash(flipped))).not.toBe(
        chunkHashHex(lineageChunkHash(base)),
      );
    }
  });
});

describe("chunk packing and manifest parsing", () => {
  it("cuts packed lineage into 1024-line chunks with concatenated hashes", () => {
    const packed = packedFor(3000);
    const { manifest, chunks } = chunkPackedLineageBytes(packed);
    expect(SNAPSHOT_LINEAGE_CHUNK_LINES).toBe(1024);
    expect(SNAPSHOT_LINEAGE_CHUNK_BYTES).toBe(16384);
    expect(chunks).toHaveLength(3);
    expect(chunks.map((chunk) => chunk.data.byteLength)).toEqual([
      SNAPSHOT_LINEAGE_CHUNK_BYTES,
      SNAPSHOT_LINEAGE_CHUNK_BYTES,
      (3000 - 2 * SNAPSHOT_LINEAGE_CHUNK_LINES) * SNAPSHOT_LINEAGE_BYTES_PER_LINE,
    ]);
    expect(manifest.byteLength).toBe(3 * 8);
    for (let index = 0; index < chunks.length; index++) {
      const chunk = chunks[index]!;
      expect(chunkHashHex(lineageChunkHash(chunk.data))).toBe(chunkHashHex(chunk.hash));
      expect(chunkHashHex(chunk.hash)).toBe(chunkHashHex(manifest.slice(index * 8, index * 8 + 8)));
      expect(chunk.data).toEqual(
        packed.slice(
          index * SNAPSHOT_LINEAGE_CHUNK_BYTES,
          Math.min(packed.byteLength, (index + 1) * SNAPSHOT_LINEAGE_CHUNK_BYTES),
        ),
      );
    }
    expect(() => chunkPackedLineageBytes(new Uint8Array(15))).toThrow(/multiple of 16/);
  });

  it("packs an empty snapshot into an empty manifest", () => {
    const { manifest, chunks } = chunkPackedLineageBytes(new Uint8Array(0));
    expect(manifest.byteLength).toBe(0);
    expect(chunks).toEqual([]);
    expect(parseChunkManifest(manifest, 0)).toEqual([]);
  });

  it("parses exact-length manifests and rejects malformed or oversized ones", () => {
    expect(parseChunkManifest(new Uint8Array(0), 0)).toEqual([]);
    expect(parseChunkManifest(null, 0)).toBeNull();
    expect(parseChunkManifest(new Uint8Array(1), 0)).toBeNull();
    const count = SNAPSHOT_LINEAGE_CHUNK_LINES * 2 + 1;
    const { manifest } = chunkPackedLineageBytes(packedFor(count));
    expect(parseChunkManifest(manifest, count)).toHaveLength(3);
    expect(parseChunkManifest(manifest.buffer as ArrayBuffer, count)).toHaveLength(3);
    expect(parseChunkManifest(manifest.slice(0, manifest.byteLength - 1), count)).toBeNull();
    const padded = new Uint8Array(manifest.byteLength + 1);
    padded.set(manifest);
    expect(parseChunkManifest(padded, count)).toBeNull();
    expect(parseChunkManifest(manifest, count - 1)).toBeNull();
    expect(parseChunkManifest(manifest, -1)).toBeNull();
    expect(parseChunkManifest(manifest, 1.5)).toBeNull();
    const oversized = new Uint8Array(Math.ceil((SERVED_MAX_LINES + 1) / 1024) * 8);
    expect(parseChunkManifest(oversized, SERVED_MAX_LINES + 1)).toBeNull();
    const keys = chunkHashKeysOfManifest(manifest, count);
    expect(keys).toEqual(new Set(parseChunkManifest(manifest, count)!.map(chunkHashHex)));
    expect(chunkHashKeysOfManifest(manifest, count - 1)).toBeNull();
  });

  it("refuses to persist packed lineage above SERVED_MAX_LINES", () => {
    const db = new DatabaseSync(":memory:");
    createChunkedSchema(db);
    try {
      const oversized = new Uint8Array((SERVED_MAX_LINES + 1) * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
      expect(() => persistLineageChunks(db, oversized)).toThrow(/SERVED_MAX_LINES/);
      expect(chunkCount(db)).toBe(0);
    } finally {
      db.close();
    }
  });
});

describe("content-addressed persistence", () => {
  it("persists chunks and round-trips through the mode-aware resolver", () => {
    const db = new DatabaseSync(":memory:");
    createChunkedSchema(db);
    try {
      const count = 3000;
      const packed = packedFor(count);
      const manifest = persistLineageChunks(db, packed);
      expect(manifest).toEqual(chunkPackedLineageBytes(packed).manifest);
      expect(chunkCount(db)).toBe(3);
      expect(chunkBytes(db)).toBe(count * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
      expect(counter(db).bytes).toBe(chunkBytes(db));
      expect(counter(db).generation).toBe(3);
      expect(assembleChunkedLineageBytes(db, manifest, count)).toEqual(packed);
      expect(
        resolveSnapshotLineageBytes(db, SNAPSHOT_LINEAGE_CHUNKED_MODE, manifest, count),
      ).toEqual(packed);
      expect(resolveSnapshotLineageBytes(db, null, packed, count)).toEqual(packed);
      expect(resolveSnapshotLineageBytes(db, "legacy", packed, count)).toEqual(packed);
      expect(resolveSnapshotLineageBytes(db, null, packed.slice(1), count)).toBeNull();
      expect(
        resolveSnapshotLineageRangeBytes(
          db,
          SNAPSHOT_LINEAGE_CHUNKED_MODE,
          manifest,
          count,
          10,
          20,
        ),
      ).toEqual(packed.slice(10 * 16, 20 * 16));
      expect(resolveSnapshotLineageRangeBytes(db, null, packed, count, 10, 20)).toEqual(
        packed.slice(10 * 16, 20 * 16),
      );
      expect(resolveSnapshotLineageRangeBytes(db, null, packed, count, 20, 10)).toBeNull();
    } finally {
      db.close();
    }
  });

  it("persists and resolves a zero-line snapshot as an empty manifest", () => {
    const db = new DatabaseSync(":memory:");
    createChunkedSchema(db);
    try {
      const manifest = persistLineageChunks(db, new Uint8Array(0));
      expect(manifest.byteLength).toBe(0);
      expect(chunkCount(db)).toBe(0);
      expect(assembleChunkedLineageBytes(db, manifest, 0)).toEqual(new Uint8Array(0));
      expect(resolveSnapshotLineageBytes(db, SNAPSHOT_LINEAGE_CHUNKED_MODE, manifest, 0)).toEqual(
        new Uint8Array(0),
      );
      expect(assembleChunkedLineageRangeBytes(db, manifest, 0, 0, 0)).toEqual(new Uint8Array(0));
    } finally {
      db.close();
    }
  });

  it("tolerates an absent snapshot_chunk_bytes table and validates chunks without generation", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(
      "CREATE TABLE file_snapshots (snapshot_id INTEGER PRIMARY KEY, path TEXT, snapshot_hash TEXT, line_count INTEGER, created_at INTEGER, committed INTEGER DEFAULT 1, lineage BLOB, lineage_mode TEXT)",
    );
    db.exec("CREATE TABLE lineage_chunks (chunk_hash BLOB PRIMARY KEY, data BLOB NOT NULL)");
    try {
      const count = 1200;
      const packed = packedFor(count);
      const manifest = persistLineageChunks(db, packed);
      expect(manifest.byteLength).toBe(16);
      expect(assembleChunkedLineageBytes(db, manifest, count)).toEqual(packed);
      expect(
        resolveSnapshotLineageBytes(db, SNAPSHOT_LINEAGE_CHUNKED_MODE, manifest, count),
      ).toEqual(packed);
      expect(validatedLineageChunkCacheStats(db).highestGenerationSeen).toBeNull();
      const changed = dirtyLine(packed, 1100);
      const changedManifest = persistLineageChunks(db, changed, { manifest, lineCount: count });
      expect(changedManifest).toEqual(chunkPackedLineageBytes(changed).manifest);
      expect(assembleChunkedLineageBytes(db, changedManifest, count)).toEqual(changed);
    } finally {
      db.close();
    }
  });

  it("a one-line edit rewrites only the dirty chunk and manifest, reusing unchanged rows", () => {
    const db = new DatabaseSync(":memory:");
    createChunkedSchema(db);
    const probe = installSqlProbe();
    try {
      const count = 3000;
      const packed = packedFor(count);
      const firstManifest = persistLineageChunks(db, packed);
      expect(assembleChunkedLineageBytes(db, firstManifest, count)).toEqual(packed);
      const oldHashes = parseChunkManifest(firstManifest, count)!;
      const oldRows = oldHashes.map((hash) => chunkRow(db, hash));
      const beforeChunkCount = chunkCount(db);
      const beforeChunkBytes = chunkBytes(db);
      const beforeChanges = totalChanges(db);
      const changed = dirtyLine(packed, 1500);
      probe.runs.length = 0;
      probe.chunkFetches.length = 0;
      const changedManifest = persistLineageChunks(db, changed, {
        manifest: firstManifest,
        lineCount: count,
      });
      const runSql = [...probe.runs];
      const fetched = [...probe.chunkFetches];
      expect(changedManifest).toEqual(chunkPackedLineageBytes(changed).manifest);
      const newHashes = parseChunkManifest(changedManifest, count)!;
      expect(chunkHashHex(newHashes[0]!)).toBe(chunkHashHex(oldHashes[0]!));
      expect(chunkHashHex(newHashes[2]!)).toBe(chunkHashHex(oldHashes[2]!));
      expect(chunkHashHex(newHashes[1]!)).not.toBe(chunkHashHex(oldHashes[1]!));
      expect(chunkCount(db) - beforeChunkCount).toBe(1);
      expect(chunkBytes(db) - beforeChunkBytes).toBe(SNAPSHOT_LINEAGE_CHUNK_BYTES);
      expect(totalChanges(db) - beforeChanges).toBe(2);
      expect(runSql.filter((sql) => sql.includes("lineage_chunks"))).toEqual([
        "INSERT OR IGNORE INTO lineage_chunks (chunk_hash, data) VALUES (?, ?)",
      ]);
      expect(fetched).toEqual([]);
      expect(chunkRow(db, oldHashes[0]!)).toEqual(oldRows[0]);
      expect(chunkRow(db, oldHashes[2]!)).toEqual(oldRows[2]);
      expect(chunkRow(db, newHashes[1]!)).toEqual(
        changed.slice(SNAPSHOT_LINEAGE_CHUNK_BYTES, 2 * SNAPSHOT_LINEAGE_CHUNK_BYTES),
      );
      expect(probe.statements.some((sql) => sql.includes("INSERT OR REPLACE"))).toBe(false);
      expect(assembleChunkedLineageBytes(db, changedManifest, count)).toEqual(changed);
    } finally {
      probe.restore();
      db.close();
    }
  });

  it("keeps skip-fetch warm across consecutive edits", () => {
    const db = new DatabaseSync(":memory:");
    createChunkedSchema(db);
    const probe = installSqlProbe();
    try {
      const count = 5120;
      const packed = packedFor(count);
      const firstManifest = persistLineageChunks(db, packed);
      expect(assembleChunkedLineageBytes(db, firstManifest, count)).toEqual(packed);
      const editOnce = (base: Uint8Array, baseManifest: Uint8Array, line: number) => {
        const changed = dirtyLine(base, line);
        probe.chunkFetches.length = 0;
        const changedManifest = persistLineageChunks(db, changed, {
          manifest: baseManifest,
          lineCount: count,
        });
        expect(probe.chunkFetches).toEqual([]);
        expect(assembleChunkedLineageBytes(db, changedManifest, count)).toEqual(changed);
        return { changed, changedManifest };
      };
      const first = editOnce(packed, firstManifest, 2500);
      editOnce(first.changed, first.changedManifest, 100);
    } finally {
      probe.restore();
      db.close();
    }
  });
});

describe("windowed range reads and presence", () => {
  it("range assembly fetches only overlapping chunks", () => {
    const db = new DatabaseSync(":memory:");
    createChunkedSchema(db);
    const probe = installSqlProbe();
    try {
      const count = 3000;
      const packed = packedFor(count);
      const manifest = persistLineageChunks(db, packed);
      probe.chunkFetches.length = 0;
      expect(assembleChunkedLineageBytes(db, manifest, count)).toEqual(packed);
      const fullFetch = [...probe.chunkFetches].sort((left, right) => left - right);
      const lastBytes =
        (count - 2 * SNAPSHOT_LINEAGE_CHUNK_LINES) * SNAPSHOT_LINEAGE_BYTES_PER_LINE;
      expect(fullFetch).toEqual(
        [SNAPSHOT_LINEAGE_CHUNK_BYTES, SNAPSHOT_LINEAGE_CHUNK_BYTES, lastBytes].sort(
          (left, right) => left - right,
        ),
      );

      probe.chunkFetches.length = 0;
      const window = assembleChunkedLineageRangeBytes(db, manifest, count, 100, 200);
      expect(window).toEqual(packed.slice(100 * 16, 200 * 16));
      expect(probe.chunkFetches).toEqual([SNAPSHOT_LINEAGE_CHUNK_BYTES]);

      probe.chunkFetches.length = 0;
      const cross = assembleChunkedLineageRangeBytes(db, manifest, count, 1000, 1100);
      expect(cross).toEqual(packed.slice(1000 * 16, 1100 * 16));
      expect(probe.chunkFetches).toEqual([
        SNAPSHOT_LINEAGE_CHUNK_BYTES,
        SNAPSHOT_LINEAGE_CHUNK_BYTES,
      ]);

      probe.chunkFetches.length = 0;
      const tail = assembleChunkedLineageRangeBytes(db, manifest, count, count - 10, count + 50);
      expect(tail).toEqual(packed.slice((count - 10) * 16));
      expect(probe.chunkFetches).toEqual([lastBytes]);

      probe.chunkFetches.length = 0;
      expect(assembleChunkedLineageRangeBytes(db, manifest, count, 100, 100)).toEqual(
        new Uint8Array(0),
      );
      expect(probe.chunkFetches).toEqual([]);
      expect(assembleChunkedLineageRangeBytes(db, manifest, count, 1.5, 10)).toBeNull();
      expect(assembleChunkedLineageRangeBytes(db, manifest, count, 20, 10)).toBeNull();

      probe.chunkFetches.length = 0;
      expect(resolveSnapshotLineageRangeBytes(db, null, packed, count, 100, 200)).toEqual(
        packed.slice(100 * 16, 200 * 16),
      );
      expect(probe.chunkFetches).toEqual([]);

      probe.chunkFetches.length = 0;
      expect(
        resolveSnapshotLineageRangeBytes(
          db,
          SNAPSHOT_LINEAGE_CHUNKED_MODE,
          manifest,
          count,
          2900,
          3000,
        ),
      ).toEqual(packed.slice(2900 * 16));
      expect(probe.chunkFetches).toEqual([lastBytes]);
    } finally {
      probe.restore();
      db.close();
    }
  });

  it("a corrupt out-of-range chunk does not poison a valid window but fails full resolution", () => {
    const db = new DatabaseSync(":memory:");
    createChunkedSchema(db);
    try {
      const count = 3000;
      const packed = packedFor(count);
      const manifest = persistLineageChunks(db, packed);
      const hashes = parseChunkManifest(manifest, count)!;
      const third = chunkRow(db, hashes[2]!)!;
      const corrupt = Uint8Array.from(third);
      corrupt[100] ^= 0xff;
      db.prepare("UPDATE lineage_chunks SET data = ? WHERE chunk_hash = ?").run(
        corrupt,
        hashes[2]!,
      );
      expect(
        resolveSnapshotLineageRangeBytes(
          db,
          SNAPSHOT_LINEAGE_CHUNKED_MODE,
          manifest,
          count,
          0,
          100,
        ),
      ).toEqual(packed.slice(0, 100 * 16));
      expect(
        resolveSnapshotLineageBytes(db, SNAPSHOT_LINEAGE_CHUNKED_MODE, manifest, count),
      ).toBeNull();
    } finally {
      db.close();
    }
  });

  it("reports line ids present in resolved range bytes", () => {
    const packed = packedFor(10);
    const range = packed.slice(0, 2 * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
    expect(snapshotLineageRangeLineIdsPresent(range, new Set([1, 3, 999]))).toEqual(new Set([1]));
    expect(snapshotLineageRangeLineIdsPresent(range, new Set())).toEqual(new Set());
    expect(snapshotLineageRangeLineIdsPresent(packed.slice(0, 15), new Set([1]))).toEqual(
      new Set(),
    );
  });
});

function seedChunked(count = 1200): {
  db: DatabaseSync;
  packed: Uint8Array;
  manifest: Uint8Array;
} {
  const db = new DatabaseSync(":memory:");
  createChunkedSchema(db);
  const packed = packedFor(count);
  const manifest = persistLineageChunks(db, packed);
  return { db, packed, manifest };
}

describe("fail-closed corruption handling", () => {
  it("flipped chunk bytes read invalid after a validated read populated the cache", () => {
    const { db, packed, manifest } = seedChunked(1200);
    try {
      expect(assembleChunkedLineageBytes(db, manifest, 1200)).toEqual(packed);
      const hashes = parseChunkManifest(manifest, 1200)!;
      const original = chunkRow(db, hashes[0]!)!;
      const corrupted = Uint8Array.from(original);
      corrupted[12] = 0x80 | 0x21;
      db.prepare("UPDATE lineage_chunks SET data = ? WHERE chunk_hash = ?").run(
        corrupted,
        hashes[0]!,
      );
      expect(
        resolveSnapshotLineageBytes(db, SNAPSHOT_LINEAGE_CHUNKED_MODE, manifest, 1200),
      ).toBeNull();
      expect(
        resolveSnapshotLineageRangeBytes(
          db,
          SNAPSHOT_LINEAGE_CHUNKED_MODE,
          manifest,
          1200,
          1100,
          1200,
        ),
      ).toEqual(packed.slice(1100 * 16));
      expect(
        resolveSnapshotLineageRangeBytes(db, SNAPSHOT_LINEAGE_CHUNKED_MODE, manifest, 1200, 0, 10),
      ).toBeNull();
    } finally {
      db.close();
    }
  });

  it("a missing chunk row reads invalid", () => {
    const { db, manifest } = seedChunked(1200);
    try {
      const hashes = parseChunkManifest(manifest, 1200)!;
      db.prepare("DELETE FROM lineage_chunks WHERE chunk_hash = ?").run(hashes[1]!);
      expect(
        resolveSnapshotLineageBytes(db, SNAPSHOT_LINEAGE_CHUNKED_MODE, manifest, 1200),
      ).toBeNull();
    } finally {
      db.close();
    }
  });

  it("wrong, truncated, padded or oversized manifests read invalid", () => {
    const { db, manifest } = seedChunked(1200);
    try {
      const forged = Uint8Array.from(manifest);
      forged[0] = forged[0]! ^ 0xff;
      expect(
        resolveSnapshotLineageBytes(db, SNAPSHOT_LINEAGE_CHUNKED_MODE, forged, 1200),
      ).toBeNull();
      expect(
        resolveSnapshotLineageBytes(
          db,
          SNAPSHOT_LINEAGE_CHUNKED_MODE,
          manifest.slice(0, manifest.byteLength - 1),
          1200,
        ),
      ).toBeNull();
      const padded = new Uint8Array(manifest.byteLength + 1);
      padded.set(manifest);
      expect(
        resolveSnapshotLineageBytes(db, SNAPSHOT_LINEAGE_CHUNKED_MODE, padded, 1200),
      ).toBeNull();
      expect(
        resolveSnapshotLineageBytes(
          db,
          SNAPSHOT_LINEAGE_CHUNKED_MODE,
          manifest,
          SERVED_MAX_LINES + 1,
        ),
      ).toBeNull();
      expect(
        resolveSnapshotLineageBytes(db, SNAPSHOT_LINEAGE_CHUNKED_MODE, manifest, 1024),
      ).toBeNull();
    } finally {
      db.close();
    }
  });

  it("a chunk whose byte length does not match its line span reads invalid", () => {
    const db = new DatabaseSync(":memory:");
    createChunkedSchema(db);
    try {
      const packed1200 = packedFor(1200);
      persistLineageChunks(db, packed1200);
      const manifest1201 = persistLineageChunks(db, packedFor(1201));
      expect(assembleChunkedLineageBytes(db, manifest1201, 1201)).toEqual(packedFor(1201));
      expect(assembleChunkedLineageBytes(db, manifest1201, 1200)).toBeNull();
    } finally {
      db.close();
    }
  });

  it("hash-matching but anchor-invalid chunk bytes read invalid", () => {
    const db = new DatabaseSync(":memory:");
    createChunkedSchema(db);
    try {
      const bad = packedFor(1200);
      bad[12] = 0x01;
      const badManifest = persistLineageChunks(db, bad);
      expect(assembleChunkedLineageBytes(db, badManifest, 1200)).toBeNull();
      expect(resolveSnapshotLineageBytes(db, null, bad, 1200)).toBeNull();
    } finally {
      db.close();
    }
  });

  it("SQL failures and a missing chunk table return null instead of throwing", () => {
    const db = new DatabaseSync(":memory:");
    createChunkedSchema(db);
    try {
      const count = 3000;
      const packed = packedFor(count);
      const manifest = persistLineageChunks(db, packed);
      db.exec("DROP TABLE lineage_chunks");
      expect(() =>
        resolveSnapshotLineageBytes(db, SNAPSHOT_LINEAGE_CHUNKED_MODE, manifest, count),
      ).not.toThrow();
      expect(
        resolveSnapshotLineageBytes(db, SNAPSHOT_LINEAGE_CHUNKED_MODE, manifest, count),
      ).toBeNull();
      expect(
        resolveSnapshotLineageRangeBytes(db, SNAPSHOT_LINEAGE_CHUNKED_MODE, manifest, count, 0, 10),
      ).toBeNull();
    } finally {
      db.close();
    }
    const cold = new DatabaseSync(":memory:");
    createChunkedSchema(cold);
    try {
      const packed = packedFor(1200);
      const manifest = chunkPackedLineageBytes(packed).manifest;
      cold.exec("DROP TABLE lineage_chunks");
      expect(
        resolveSnapshotLineageBytes(cold, SNAPSHOT_LINEAGE_CHUNKED_MODE, manifest, 1200),
      ).toBeNull();
    } finally {
      cold.close();
    }
  });
});

describe("cache healing, collisions and ABA", () => {
  it("heals a corrupt own-hash-mismatch row with DELETE then INSERT, never INSERT OR REPLACE", () => {
    const db = new DatabaseSync(":memory:");
    createChunkedSchema(db);
    const probe = installSqlProbe();
    try {
      const count = 1200;
      const packed = packedFor(count);
      const manifest = persistLineageChunks(db, packed);
      expect(assembleChunkedLineageBytes(db, manifest, count)).toEqual(packed);
      const hashes = parseChunkManifest(manifest, count)!;
      const original = chunkRow(db, hashes[0]!)!;
      const corrupt = Uint8Array.from(original);
      corrupt[100] ^= 0xff;
      db.prepare("UPDATE lineage_chunks SET data = ? WHERE chunk_hash = ?").run(
        corrupt,
        hashes[0]!,
      );
      const generationBefore = counter(db).generation;
      probe.runs.length = 0;
      expect(persistLineageChunks(db, packed, { manifest, lineCount: count })).toEqual(manifest);
      const runs = [...probe.runs].filter((sql) => sql.includes("lineage_chunks"));
      expect(runs).toEqual([
        "DELETE FROM lineage_chunks WHERE chunk_hash = ?",
        "INSERT OR IGNORE INTO lineage_chunks (chunk_hash, data) VALUES (?, ?)",
      ]);
      expect(chunkRow(db, hashes[0]!)).toEqual(original);
      expect(counter(db).bytes).toBe(chunkBytes(db));
      expect(counter(db).generation).toBeGreaterThan(generationBefore);
      expect(probe.statements.some((sql) => sql.includes("INSERT OR REPLACE"))).toBe(false);
    } finally {
      probe.restore();
      db.close();
    }
  });

  it("skip-fetch byte-compares cached bytes and heals a staged colliding chunk", () => {
    const { db, packed, manifest } = seedChunked(1200);
    try {
      expect(assembleChunkedLineageBytes(db, manifest, 1200)).toEqual(packed);
      const hashes = parseChunkManifest(manifest, 1200)!;
      const original = chunkRow(db, hashes[0]!)!;
      const generation = counter(db).generation;
      const colliding = Uint8Array.from(original);
      colliding[100] ^= 0xff;
      db.prepare("UPDATE lineage_chunks SET data = ? WHERE chunk_hash = ?").run(
        colliding,
        hashes[0]!,
      );
      db.prepare("UPDATE snapshot_chunk_bytes SET generation = ? WHERE id = 1").run(generation);
      seedValidatedLineageChunk_TEST_ONLY(db, chunkHashHex(hashes[0]!), colliding, generation);
      expect(persistLineageChunks(db, packed, { manifest, lineCount: 1200 })).toEqual(manifest);
      expect(chunkRow(db, hashes[0]!)).toEqual(original);
      expect(counter(db).bytes).toBe(chunkBytes(db));
    } finally {
      db.close();
    }
  });

  it("throws on a self-consistent stored chunk whose bytes differ from the new chunk", () => {
    const db = new DatabaseSync(":memory:");
    createChunkedSchema(db);
    try {
      const count = 1200;
      const packed = packedFor(count);
      const manifest = persistLineageChunks(db, packed);
      const hashes = parseChunkManifest(manifest, count)!;
      const original = chunkRow(db, hashes[0]!)!;
      const changed = dirtyLine(packed, 500);
      const newChunk0 = changed.slice(0, SNAPSHOT_LINEAGE_CHUNK_BYTES);
      expect(chunkHashHex(lineageChunkHash(newChunk0))).not.toBe(chunkHashHex(hashes[0]!));
      seedValidatedLineageChunk_TEST_ONLY(db, chunkHashHex(hashes[0]!), newChunk0, null);
      expect(() => persistLineageChunks(db, changed, { manifest, lineCount: count })).toThrow(
        /hash collision/,
      );
      expect(chunkRow(db, hashes[0]!)).toEqual(original);
      expect(chunkCount(db)).toBe(2);
      expect(counter(db).bytes).toBe(chunkBytes(db));
      expect(validatedLineageChunkCacheStats(db).entries).toBe(0);
    } finally {
      db.close();
    }
  });

  it("rollback poisoning: healed-in-transaction stamps stay null across an ABA return", () => {
    const db = new DatabaseSync(":memory:");
    createChunkedSchema(db);
    try {
      const count = 1200;
      const packed = packedFor(count);
      const manifest = persistLineageChunks(db, packed);
      expect(assembleChunkedLineageBytes(db, manifest, count)).toEqual(packed);
      const hashes = parseChunkManifest(manifest, count)!;
      const original = chunkRow(db, hashes[0]!)!;
      const corrupt = Uint8Array.from(original);
      corrupt[100] ^= 0xff;
      db.prepare("UPDATE lineage_chunks SET data = ? WHERE chunk_hash = ?").run(
        corrupt,
        hashes[0]!,
      );
      db.exec("BEGIN IMMEDIATE");
      try {
        persistLineageChunks(db, packed, { manifest, lineCount: count });
      } finally {
        db.exec("ROLLBACK");
      }
      for (const fill of [9, 10]) {
        const dummy = new Uint8Array(16).fill(fill);
        db.prepare("INSERT OR IGNORE INTO lineage_chunks (chunk_hash, data) VALUES (?, ?)").run(
          lineageChunkHash(dummy),
          dummy,
        );
      }
      expect(persistLineageChunks(db, packed, { manifest, lineCount: count })).toEqual(manifest);
      expect(chunkRow(db, hashes[0]!)).toEqual(original);
      expect(assembleChunkedLineageBytes(db, manifest, count)).toEqual(packed);
    } finally {
      db.close();
    }
  });

  it("ABA high-water resets on a generation decrease so warm edits still skip-fetch after rollback", () => {
    const db = new DatabaseSync(":memory:");
    createChunkedSchema(db);
    const probe = installSqlProbe();
    try {
      const count = 5120;
      const packed = packedFor(count);
      const manifest = persistLineageChunks(db, packed);
      expect(assembleChunkedLineageBytes(db, manifest, count)).toEqual(packed);
      expect(validatedLineageChunkCacheStats(db).entries).toBe(5);
      const before = counter(db).generation;
      db.exec("BEGIN IMMEDIATE");
      try {
        const dummy = new Uint8Array(16).fill(9);
        db.prepare("INSERT OR IGNORE INTO lineage_chunks (chunk_hash, data) VALUES (?, ?)").run(
          lineageChunkHash(dummy),
          dummy,
        );
        expect(assembleChunkedLineageBytes(db, manifest, count)).toEqual(packed);
      } finally {
        db.exec("ROLLBACK");
      }
      expect(counter(db).generation).toBe(before);
      expect(assembleChunkedLineageBytes(db, manifest, count)).toEqual(packed);
      expect(validatedLineageChunkCacheStats(db).highestGenerationSeen).toBe(before);
      probe.chunkFetches.length = 0;
      expect(assembleChunkedLineageBytes(db, manifest, count)).toEqual(packed);
      expect(probe.chunkFetches).toEqual([]);
      const editOnce = (base: Uint8Array, baseManifest: Uint8Array, line: number) => {
        const changed = dirtyLine(base, line);
        probe.chunkFetches.length = 0;
        const changedManifest = persistLineageChunks(db, changed, {
          manifest: baseManifest,
          lineCount: count,
        });
        expect(probe.chunkFetches).toEqual([]);
        expect(assembleChunkedLineageBytes(db, changedManifest, count)).toEqual(changed);
        return { changed, changedManifest };
      };
      const first = editOnce(packed, manifest, 2500);
      editOnce(first.changed, first.changedManifest, 100);
    } finally {
      probe.restore();
      db.close();
    }
  });

  it("clearValidatedLineageChunkCache drops bytes, stamps, high-water and assembled entries", () => {
    const { db, packed, manifest } = seedChunked(1200);
    try {
      expect(assembleChunkedLineageBytes(db, manifest, 1200)).toEqual(packed);
      expect(validatedLineageChunkCacheStats(db)).toEqual({
        entries: 2,
        bytes: 1200 * SNAPSHOT_LINEAGE_BYTES_PER_LINE,
        highestGenerationSeen: 2,
      });
      const hashes = parseChunkManifest(manifest, 1200)!;
      expect(validatedLineageChunkCacheStamp(db, chunkHashHex(hashes[0]!))).toBe(2);
      clearValidatedLineageChunkCache(db);
      expect(validatedLineageChunkCacheStats(db)).toEqual({
        entries: 0,
        bytes: 0,
        highestGenerationSeen: null,
      });
      expect(validatedLineageChunkCacheStamp(db, chunkHashHex(hashes[0]!))).toBeNull();
      expect(assembleChunkedLineageBytes(db, manifest, 1200)).toEqual(packed);
    } finally {
      db.close();
    }
  });
});

describe("unreferenced chunk reclaim", () => {
  it("keeps shared chunks referenced by any snapshot, committed or not, and removes orphans", () => {
    const db = new DatabaseSync(":memory:");
    createChunkedSchema(db);
    try {
      const count = 3000;
      const packedA = packedFor(count);
      const packedB = dirtyLine(packedA, 1500);
      const manifestA = persistLineageChunks(db, packedA);
      const manifestB = persistLineageChunks(db, packedB, {
        manifest: manifestA,
        lineCount: count,
      });
      expect(chunkCount(db)).toBe(4);
      const snapshotId = insertChunkedSnapshot(db, "/b.ts", count, manifestB, 0);
      const hashesA = parseChunkManifest(manifestA, count)!;
      const hashesB = parseChunkManifest(manifestB, count)!;
      expect(chunkHashHex(hashesB[0]!)).toBe(chunkHashHex(hashesA[0]!));
      expect(chunkHashHex(hashesB[2]!)).toBe(chunkHashHex(hashesA[2]!));
      expect(chunkHashHex(hashesB[1]!)).not.toBe(chunkHashHex(hashesA[1]!));

      const orphans = findUnreferencedLineageChunkHashes(db);
      expect(orphans).toHaveLength(1);
      expect(chunkHashHex(orphans[0]!)).toBe(chunkHashHex(hashesA[1]!));
      const firstReclaim = reclaimUnreferencedLineageChunks(db);
      expect(firstReclaim).toEqual({ chunks: 1, bytes: SNAPSHOT_LINEAGE_CHUNK_BYTES });
      expect(chunkCount(db)).toBe(3);
      expect(counter(db).bytes).toBe(chunkBytes(db));

      db.prepare("DELETE FROM file_snapshots WHERE snapshot_id = ?").run(snapshotId);
      expect(findUnreferencedLineageChunkHashes(db)).toHaveLength(3);
      expect(deleteUnreferencedLineageChunks(db)).toBe(3);
      expect(chunkCount(db)).toBe(0);
      expect(counter(db).bytes).toBe(0);
    } finally {
      db.close();
    }
  });

  it("aborts the whole reclaim pass when any chunked manifest is malformed", () => {
    const db = new DatabaseSync(":memory:");
    createChunkedSchema(db);
    try {
      const count = 1200;
      const packed = packedFor(count);
      const manifest = persistLineageChunks(db, packed);
      const orphan = persistLineageChunks(db, dirtyLine(packed, 10));
      expect(orphan).not.toEqual(manifest);
      insertChunkedSnapshot(db, "/valid.ts", count, manifest);
      const badId = insertChunkedSnapshot(db, "/bad.ts", count, new Uint8Array([1, 2, 3]));
      const before = chunkCount(db);
      expect(before).toBe(3);
      expect(findUnreferencedLineageChunkHashes(db)).toEqual([]);
      expect(reclaimUnreferencedLineageChunks(db)).toEqual({ chunks: 0, bytes: 0 });
      expect(chunkCount(db)).toBe(before);
      db.prepare("DELETE FROM file_snapshots WHERE snapshot_id = ?").run(badId);
      insertChunkedSnapshot(db, "/oversized.ts", SERVED_MAX_LINES + 1, manifest);
      expect(findUnreferencedLineageChunkHashes(db)).toEqual([]);
      expect(reclaimUnreferencedLineageChunks(db)).toEqual({ chunks: 0, bytes: 0 });
      expect(chunkCount(db)).toBe(before);
    } finally {
      db.close();
    }
  });

  it("reclaim runs in one owned transaction and joins a caller transaction", () => {
    const db = new DatabaseSync(":memory:");
    createChunkedSchema(db);
    const execs: string[] = [];
    const dbProto = DatabaseSync.prototype as unknown as { exec: (sql: string) => unknown };
    const originalExec = dbProto.exec;
    try {
      const packed = packedFor(1500);
      persistLineageChunks(db, packed);
      expect(chunkCount(db)).toBe(2);
      dbProto.exec = function patchedExec(this: unknown, sql: string) {
        execs.push(sql);
        return originalExec.call(this, sql);
      };
      execs.length = 0;
      expect(reclaimUnreferencedLineageChunks(db)).toEqual({ chunks: 2, bytes: 1500 * 16 });
      expect(execs.some((sql) => sql.startsWith("BEGIN IMMEDIATE"))).toBe(true);
      expect(execs.some((sql) => sql.startsWith("COMMIT"))).toBe(true);
      expect(chunkCount(db)).toBe(0);

      persistLineageChunks(db, packed);
      execs.length = 0;
      db.exec("BEGIN IMMEDIATE");
      execs.length = 0;
      expect(reclaimUnreferencedLineageChunks(db).chunks).toBe(2);
      expect(execs.some((sql) => sql.startsWith("BEGIN IMMEDIATE"))).toBe(false);
      expect(inTransaction(db)).toBe(true);
      db.exec("ROLLBACK");
      expect(inTransaction(db)).toBe(false);
      expect(chunkCount(db)).toBe(2);
    } finally {
      dbProto.exec = originalExec;
      db.close();
    }
  });

  it("reclaim rolls back and clears the validated cache when a delete aborts", () => {
    const db = new DatabaseSync(":memory:");
    createChunkedSchema(db);
    try {
      const packed = packedFor(1200);
      const manifest = persistLineageChunks(db, packed);
      expect(assembleChunkedLineageBytes(db, manifest, 1200)).toEqual(packed);
      expect(validatedLineageChunkCacheStats(db).entries).toBe(2);
      db.exec(
        "CREATE TRIGGER abort_chunk_delete BEFORE DELETE ON lineage_chunks BEGIN SELECT RAISE(ABORT, 'no'); END",
      );
      expect(() => reclaimUnreferencedLineageChunks(db)).toThrow(/no/);
      expect(chunkCount(db)).toBe(2);
      expect(inTransaction(db)).toBe(false);
      expect(validatedLineageChunkCacheStats(db).entries).toBe(0);
    } finally {
      db.close();
    }
  });
});

describe("packed-to-chunked migration", () => {
  it("converts valid packed rows, skips invalid ones and is idempotent on re-run", () => {
    const db = new DatabaseSync(":memory:");
    createLegacySchema(db);
    try {
      const valid3000 = packedFor(3000);
      const valid1200 = packedFor(1200);
      const invalid = new Uint8Array(3 * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
      invalid[12] = 0x01;
      const empty = new Uint8Array(0);
      const id3000 = insertLegacySnapshot(db, "/a.ts", 3000, valid3000);
      const id1200 = insertLegacySnapshot(db, "/b.ts", 1200, valid1200);
      const idInvalid = insertLegacySnapshot(db, "/bad.ts", 3, invalid);
      const idZero = insertLegacySnapshot(db, "/zero.ts", 0, empty);
      migrateLineageToChunked(db);
      expect(columnExists(db, "file_snapshots", "lineage_mode")).toBe(true);
      expect(tableExists(db, "lineage_chunks")).toBe(true);
      expect(chunkCount(db)).toBe(4);
      const read = (id: number) =>
        db
          .prepare(
            "SELECT lineage, lineage_mode, typeof(lineage) AS kind, length(lineage) AS n FROM file_snapshots WHERE snapshot_id = ?",
          )
          .get(id) as {
          lineage: Uint8Array;
          lineage_mode: string | null;
          kind: string;
          n: number;
        };
      const row3000 = read(id3000);
      expect(row3000.lineage_mode).toBe(SNAPSHOT_LINEAGE_CHUNKED_MODE);
      expect(row3000.n).toBe(3 * 8);
      expect(resolveSnapshotLineageBytes(db, row3000.lineage_mode, row3000.lineage, 3000)).toEqual(
        valid3000,
      );
      const row1200 = read(id1200);
      expect(row1200.lineage_mode).toBe(SNAPSHOT_LINEAGE_CHUNKED_MODE);
      expect(row1200.n).toBe(2 * 8);
      expect(resolveSnapshotLineageBytes(db, row1200.lineage_mode, row1200.lineage, 1200)).toEqual(
        valid1200,
      );
      const rowInvalid = read(idInvalid);
      expect(rowInvalid.lineage_mode).toBeNull();
      expect(new Uint8Array(rowInvalid.lineage)).toEqual(invalid);
      const rowZero = read(idZero);
      expect(rowZero.lineage_mode).toBe(SNAPSHOT_LINEAGE_CHUNKED_MODE);
      expect(rowZero.kind).toBe("blob");
      expect(rowZero.n).toBe(0);
      expect(resolveSnapshotLineageBytes(db, rowZero.lineage_mode, rowZero.lineage, 0)).toEqual(
        new Uint8Array(0),
      );
      const changes = totalChanges(db);
      migrateLineageToChunked(db);
      expect(totalChanges(db)).toBe(changes);
      expect(chunkCount(db)).toBe(4);
    } finally {
      db.close();
    }
  });

  it("joins a caller transaction and rolls back its DDL and writes together", () => {
    const db = new DatabaseSync(":memory:");
    createLegacySchema(db);
    try {
      const packed = packedFor(1200);
      const id = insertLegacySnapshot(db, "/txn.ts", 1200, packed);
      db.exec("BEGIN IMMEDIATE");
      migrateLineageToChunked(db);
      expect(inTransaction(db)).toBe(true);
      db.exec("ROLLBACK");
      expect(inTransaction(db)).toBe(false);
      expect(columnExists(db, "file_snapshots", "lineage_mode")).toBe(false);
      expect(tableExists(db, "lineage_chunks")).toBe(false);
      const before = db
        .prepare("SELECT lineage FROM file_snapshots WHERE snapshot_id = ?")
        .get(id) as { lineage: Uint8Array };
      expect(new Uint8Array(before.lineage)).toEqual(packed);
      migrateLineageToChunked(db);
      expect(inTransaction(db)).toBe(false);
      expect(columnExists(db, "file_snapshots", "lineage_mode")).toBe(true);
      expect(chunkCount(db)).toBe(2);
    } finally {
      db.close();
    }
  });

  it("rolls back its own transaction when chunk persistence fails", () => {
    const db = new DatabaseSync(":memory:");
    createLegacySchema(db);
    try {
      db.exec("CREATE TABLE lineage_chunks (chunk_hash BLOB PRIMARY KEY, data BLOB NOT NULL)");
      db.exec(
        "CREATE TRIGGER abort_chunk_insert BEFORE INSERT ON lineage_chunks BEGIN SELECT RAISE(ABORT, 'boom'); END",
      );
      const packed = packedFor(1200);
      const id = insertLegacySnapshot(db, "/boom.ts", 1200, packed);
      expect(() => migrateLineageToChunked(db)).toThrow(/boom/);
      expect(columnExists(db, "file_snapshots", "lineage_mode")).toBe(false);
      expect(chunkCount(db)).toBe(0);
      const before = db
        .prepare("SELECT lineage FROM file_snapshots WHERE snapshot_id = ?")
        .get(id) as { lineage: Uint8Array };
      expect(new Uint8Array(before.lineage)).toEqual(packed);
      db.exec("DROP TRIGGER abort_chunk_insert");
      migrateLineageToChunked(db);
      expect(chunkCount(db)).toBe(2);
      expect(columnExists(db, "file_snapshots", "lineage_mode")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("reopen performs zero writes and returns silently when schema is absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "dsh-chunked-lineage-"));
    const path = join(dir, "store.sqlite");
    try {
      const packed = packedFor(1500);
      const first = new DatabaseSync(path);
      try {
        createLegacySchema(first);
        const id = insertLegacySnapshot(first, "/legacy.ts", 1500, packed);
        migrateLineageToChunked(first);
        const row = first
          .prepare("SELECT lineage, lineage_mode FROM file_snapshots WHERE snapshot_id = ?")
          .get(id) as { lineage: Uint8Array; lineage_mode: string };
        expect(row.lineage_mode).toBe(SNAPSHOT_LINEAGE_CHUNKED_MODE);
        expect(parseChunkManifest(row.lineage, 1500)).toHaveLength(2);
        expect(resolveSnapshotLineageBytes(first, row.lineage_mode, row.lineage, 1500)).toEqual(
          packed,
        );
        expect(chunkCount(first)).toBe(2);
      } finally {
        first.close();
      }
      const reopened = new DatabaseSync(path);
      try {
        expect(totalChanges(reopened)).toBe(0);
        migrateLineageToChunked(reopened);
        expect(totalChanges(reopened)).toBe(0);
        expect(chunkCount(reopened)).toBe(2);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const empty = new DatabaseSync(":memory:");
    try {
      migrateLineageToChunked(empty);
      empty.exec("CREATE TABLE file_snapshots (snapshot_id INTEGER PRIMARY KEY)");
      migrateLineageToChunked(empty);
      expect(tableExists(empty, "lineage_chunks")).toBe(false);
    } finally {
      empty.close();
    }
  });
});
