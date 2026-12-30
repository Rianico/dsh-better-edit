/**
 * Store v16 migration (#407): fresh chunked-lineage schema and chunk/committed counters, v15
 * copy-forward conversion of packed rows to content-addressed chunk manifests, mode-aware reads,
 * served-mirror dense binding through the resolver, range read seam, invalid-row fail-closed repair,
 * idempotent reopen, downgraded-stamp replay, and counter drift reconciliation.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HASH_STORE_VERSION } from "../../src/constants.js";
import {
  loadHashStore,
  loadServedStore,
  shutdownHashStore,
  type InternalHashStore,
} from "../../src/hash-store.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import {
  createLineageStore,
  snapshotHashFor,
  type LineageStore,
} from "../../src/snapshot-store/lineage-store.js";
import { snapshotEpochKey } from "../../src/snapshot-store/epoch.js";
import { readSnapshotChunkCounter } from "../../src/snapshot-store/chunk-bytes.js";
import {
  SNAPSHOT_LINEAGE_BYTES_PER_LINE,
  decodeSnapshotLineageRange,
  resolveSnapshotLineageBytes,
  type DecodedSnapshotLineageLine,
} from "../../src/snapshot-lineage.js";
import { encodeSpansPayload } from "../../src/served-mirror-codec.js";
import { hashStorePath, storeFileNameFor } from "../../src/store-tenancy.js";
import { getWritableTempRoot } from "../support/fixtures.js";
import { packedLineageBlob, validAnchorsFor } from "../support/packed-lineage.js";

beforeAll(async () => {
  await initHasher();
});

const SESSION_DENSE = "s-v16-dense";
const SESSION_SPANS = "s-v16-spans";
const SESSION_LEGACY = "s-v16-legacy";
const SESSION_CORRUPT = "s-v16-corrupt";
const SESSION_UNDO = "s-v16-undo";
const STAT_KEY = "stat-dense-16";
const DENSE_CONTENT = "alpha\nbravo\ncharlie";
const DENSE_ANCHORS = ["Ab12", "Cd34", "Ef56"];
const DENSE_LINE_IDS = [11, 22, 33];
const DENSE_CANONS = [101, 202, 303];
const DENSE_RAWS = [7, null, 9];
const BAD_CONTENT = "delta\necho\nfoxtrot";
const BAD_ANCHORS = ["Gh78", "Ij90", "Kl12"];
const SPANS_VALUES: (string | null)[] = [
  null,
  null,
  "AB12",
  null,
  null,
  null,
  null,
  null,
  null,
  "CD34",
  null,
  null,
];

const EXPECTED_DENSE_ROWS = [
  { lineNumber: 1, lineId: 11, canonHash: "101", rawHash: "7", anchor: "Ab12" },
  { lineNumber: 2, lineId: 22, canonHash: "202", rawHash: undefined, anchor: "Cd34" },
  { lineNumber: 3, lineId: 33, canonHash: "303", rawHash: "9", anchor: "Ef56" },
];

async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
  const tmpHome = await mkdtemp(join(await getWritableTempRoot(), "store-v16-migration-"));
  vi.stubEnv("HOME", tmpHome);
  vi.stubEnv("DSH_HOME", join(tmpHome, ".dsh"));
  vi.stubEnv("XDG_CONFIG_HOME", "");
  try {
    await run(tmpHome);
  } finally {
    shutdownHashStore();
    vi.unstubAllEnvs();
    await rm(tmpHome, { recursive: true, force: true });
  }
}

function configHome(home: string): string {
  return join(home, ".dsh", "plugins", "dsh-better-edit");
}

function v15Path(home: string): string {
  return join(configHome(home), storeFileNameFor(15));
}

const V15_DDL = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE file_snapshots (
  snapshot_id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  snapshot_hash TEXT NOT NULL,
  line_count INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  committed INTEGER NOT NULL DEFAULT 1,
  lineage BLOB,
  stat_key TEXT,
  UNIQUE (path, snapshot_hash)
);
CREATE INDEX idx_snapshots_created ON file_snapshots (created_at);
CREATE INDEX idx_snapshots_path_stat ON file_snapshots (path, stat_key);
CREATE TABLE line_id_counters (path TEXT PRIMARY KEY, next_id INTEGER NOT NULL);
CREATE TABLE served_leases (
  session_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  anchor TEXT NOT NULL,
  line_id INTEGER NOT NULL,
  canon_hash TEXT NOT NULL,
  served_snapshot_hash TEXT NOT NULL,
  served_line_number INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  retired_at INTEGER,
  PRIMARY KEY (session_id, file_path, anchor)
);
CREATE TABLE file_undo (
  path TEXT NOT NULL,
  session_id TEXT,
  content TEXT NOT NULL,
  bom TEXT NOT NULL,
  ending TEXT NOT NULL,
  hashes TEXT NOT NULL,
  result_content TEXT NOT NULL,
  effective_ending TEXT,
  pre_image_mixed INTEGER,
  migrated_from TEXT,
  migrated_from_bom INTEGER,
  snapshot_hash TEXT,
  transaction_id TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, path)
);
CREATE TABLE cut_intent (
  txn_id TEXT NOT NULL PRIMARY KEY,
  target_path TEXT NOT NULL,
  direction TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE served_session_meta (
  session_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  hashes TEXT,
  reported TEXT,
  retired TEXT,
  canons TEXT,
  cards TEXT,
  outline_folds TEXT,
  mirror_mode TEXT,
  mirror_snapshot_id INTEGER,
  mirror_snapshot_hash TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, file_path)
);
CREATE TABLE snapshot_committed_bytes (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  bytes INTEGER NOT NULL
);
`;

interface SeedPaths {
  dense: string;
  spans: string;
  corrupt: string;
  bad: string;
}

interface SeededV15 {
  snapshotId: number;
  snapshotHash: string;
  now: number;
}

async function seedV15Store(home: string): Promise<{ paths: SeedPaths; seeded: SeededV15 }> {
  const paths: SeedPaths = {
    dense: join(home, "dense.ts"),
    spans: join(home, "spans.ts"),
    corrupt: join(home, "corrupt.ts"),
    bad: join(home, "bad.ts"),
  };
  for (const file of Object.values(paths)) await writeFile(file, "placeholder\n", "utf-8");
  const dbPath = v15Path(home);
  mkdirSync(dirname(dbPath), { recursive: true });
  const now = Date.now();
  const snapshotHash = snapshotHashFor(DENSE_CONTENT);
  const badHash = snapshotHashFor(BAD_CONTENT);
  const db = new DatabaseSync(dbPath);
  let snapshotId = 0;
  try {
    db.exec(V15_DDL);
    db.prepare("INSERT INTO meta (key, value) VALUES ('version', '15')").run();
    db.prepare("INSERT INTO meta (key, value) VALUES ('anchor_generation', ?)").run(
      snapshotEpochKey(),
    );
    const inserted = db
      .prepare(
        "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, lineage, stat_key) " +
          "VALUES (?, ?, 3, ?, 1, ?, ?)",
      )
      .run(
        paths.dense,
        snapshotHash,
        now - 1_000,
        packedLineageBlob(DENSE_ANCHORS, DENSE_LINE_IDS, DENSE_CANONS, DENSE_RAWS),
        STAT_KEY,
      );
    snapshotId = Number(inserted.lastInsertRowid);
    db.prepare(
      "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, lineage, stat_key) " +
        "VALUES (?, ?, 3, ?, 1, ?, NULL)",
    ).run(paths.bad, badHash, now - 500, new Uint8Array(3 * SNAPSHOT_LINEAGE_BYTES_PER_LINE));
    db.prepare("INSERT INTO line_id_counters (path, next_id) VALUES (?, ?)").run(paths.dense, 34);
    db.prepare("INSERT INTO line_id_counters (path, next_id) VALUES (?, ?)").run(paths.bad, 100);
    db.prepare("INSERT INTO snapshot_committed_bytes (id, bytes) VALUES (1, 999)").run();
    const insertServed = db.prepare(
      "INSERT INTO served_session_meta (session_id, file_path, hashes, reported, retired, " +
        "canons, cards, outline_folds, mirror_mode, mirror_snapshot_id, mirror_snapshot_hash, " +
        "updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    insertServed.run(
      SESSION_DENSE,
      paths.dense,
      null,
      JSON.stringify([DENSE_ANCHORS[0]]),
      JSON.stringify([{ hash: "ZZZZ", deathPos: 2 }]),
      JSON.stringify(["ca", "cb", "cc"]),
      JSON.stringify([1, 3]),
      JSON.stringify([{ startLine: 2, endLine: 3 }]),
      "dense",
      snapshotId,
      snapshotHash,
      now,
    );
    insertServed.run(
      SESSION_SPANS,
      paths.spans,
      encodeSpansPayload(SPANS_VALUES),
      null,
      null,
      null,
      null,
      null,
      "spans",
      null,
      null,
      now,
    );
    insertServed.run(
      SESSION_LEGACY,
      paths.dense,
      JSON.stringify(DENSE_ANCHORS),
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      now,
    );
    insertServed.run(
      SESSION_CORRUPT,
      paths.corrupt,
      "not json",
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      now,
    );
    db.prepare(
      "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, " +
        "served_snapshot_hash, served_line_number, updated_at, retired_at) " +
        "VALUES (?, ?, ?, 11, '101', ?, 1, ?, NULL)",
    ).run(SESSION_DENSE, paths.dense, DENSE_ANCHORS[0], snapshotHash, now);
    db.prepare(
      "INSERT INTO file_undo (path, session_id, content, bom, ending, hashes, result_content, " +
        "effective_ending, pre_image_mixed, migrated_from, migrated_from_bom, snapshot_hash, " +
        "transaction_id, updated_at) " +
        "VALUES (?, ?, ?, '', ?, ?, ?, ?, 0, NULL, NULL, ?, NULL, ?)",
    ).run(
      paths.dense,
      SESSION_UNDO,
      "old\n",
      "\n",
      JSON.stringify([DENSE_ANCHORS[0]]),
      "new\n",
      "\n",
      snapshotHash,
      now,
    );
  } finally {
    db.close();
  }
  return { paths, seeded: { snapshotId, snapshotHash, now } };
}

function tableNames(db: DatabaseSync): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as {
      name: string;
    }[]
  ).map((row) => row.name);
}

function columnNames(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
    (column) => column.name,
  );
}

function triggerNames(db: DatabaseSync): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all() as {
      name: string;
    }[]
  ).map((row) => row.name);
}

function metaVersion(db: DatabaseSync): string | undefined {
  return (
    db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
      | { value?: string }
      | undefined
  )?.value;
}

function blobArray(value: unknown): number[] | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Uint8Array) return Array.from(value);
  if (ArrayBuffer.isView(value)) {
    return Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  if (value instanceof ArrayBuffer) return Array.from(new Uint8Array(value));
  return null;
}

function captureStore(dbPath: string): Record<string, unknown> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const snapshots = (
      db
        .prepare(
          "SELECT snapshot_id, path, snapshot_hash, line_count, committed, lineage, lineage_mode, stat_key " +
            "FROM file_snapshots ORDER BY snapshot_id",
        )
        .all() as Record<string, unknown>[]
    ).map((row) => ({ ...row, lineage: blobArray(row.lineage) }));
    const chunks = (
      db.prepare("SELECT chunk_hash, data FROM lineage_chunks").all() as Record<string, unknown>[]
    )
      .map((row) => ({ hash: blobArray(row.chunk_hash), data: blobArray(row.data) }))
      .sort((left, right) => JSON.stringify(left.hash).localeCompare(JSON.stringify(right.hash)));
    const metaRows = db
      .prepare(
        "SELECT session_id, file_path, hashes, reported, retired, canons, cards, outline_folds, mirror_mode, mirror_snapshot_id, mirror_snapshot_hash, updated_at FROM served_session_meta ORDER BY session_id, file_path",
      )
      .all();
    const counters = db.prepare("SELECT bytes FROM snapshot_committed_bytes WHERE id = 1").get() as
      | { bytes: number }
      | undefined;
    return {
      version: metaVersion(db),
      snapshots,
      chunks,
      metaRows,
      committedBytes: counters?.bytes ?? null,
      chunkCounter: readSnapshotChunkCounter(db) ?? null,
      counters: db.prepare("SELECT path, next_id FROM line_id_counters ORDER BY path").all(),
      leases: db
        .prepare("SELECT * FROM served_leases ORDER BY session_id, file_path, anchor")
        .all(),
      undo: db.prepare("SELECT * FROM file_undo ORDER BY path, session_id").all(),
    };
  } finally {
    db.close();
  }
}

describe("store v16 — fresh target shape", () => {
  it("creates chunked lineage tables, both counters and their triggers, and commits chunked rows", async () => {
    await withTempHome(async (home) => {
      const store = (await loadHashStore()) as InternalHashStore;
      const content = "alpha\nbravo\ncharlie";
      const hashes = validAnchorsFor(content, "v16-fresh");
      const path = join(home, "fresh.ts");
      const materialized = store.commitSnapshot({
        path,
        content,
        hashes,
        statKey: "stat-fresh-16",
      });
      expect(materialized.inserted).toBe(true);
      shutdownHashStore();

      const db = new DatabaseSync(hashStorePath(), { readOnly: true });
      try {
        expect(HASH_STORE_VERSION).toBe(16);
        expect(metaVersion(db)).toBe(String(HASH_STORE_VERSION));
        const tables = tableNames(db);
        for (const expected of [
          "file_snapshots",
          "lineage_chunks",
          "snapshot_chunk_bytes",
          "snapshot_committed_bytes",
        ]) {
          expect(tables).toContain(expected);
        }
        expect(tables).not.toContain("line_lineage");
        expect(columnNames(db, "file_snapshots")).toEqual(
          expect.arrayContaining(["lineage", "lineage_mode", "stat_key"]),
        );
        expect(columnNames(db, "lineage_chunks")).toEqual(["chunk_hash", "data"]);
        expect(triggerNames(db)).toEqual([
          "trg_snapshot_chunk_bytes_delete",
          "trg_snapshot_chunk_bytes_insert",
          "trg_snapshot_chunk_generation_update",
          "trg_snapshot_committed_bytes_delete",
          "trg_snapshot_committed_bytes_insert",
          "trg_snapshot_committed_bytes_update",
        ]);
        const row = db
          .prepare(
            "SELECT lineage, lineage_mode, stat_key, line_count FROM file_snapshots WHERE path = ?",
          )
          .get(path) as {
          lineage: Uint8Array;
          lineage_mode: string | null;
          stat_key: string | null;
          line_count: number;
        };
        expect(row.lineage_mode).toBe("chunked");
        expect(row.lineage.byteLength).toBe(8);
        expect(row.line_count).toBe(3);
        expect(row.stat_key).toBe("stat-fresh-16");
        const chunks = db.prepare("SELECT chunk_hash, data FROM lineage_chunks").all() as {
          chunk_hash: Uint8Array;
          data: Uint8Array;
        }[];
        expect(chunks).toHaveLength(1);
        expect(chunks[0]!.chunk_hash.byteLength).toBe(8);
        expect(chunks[0]!.data.byteLength).toBe(3 * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
        expect(readSnapshotChunkCounter(db)).toEqual({
          bytes: 3 * SNAPSHOT_LINEAGE_BYTES_PER_LINE,
          generation: 1,
        });
        expect(db.prepare("SELECT bytes FROM snapshot_committed_bytes WHERE id = 1").get()).toEqual(
          { bytes: 8 },
        );
      } finally {
        db.close();
      }
    });
  });
});

describe("store v16 — counters and mode-aware committed pricing", () => {
  it("prices chunked manifests, legacy packed rows and the per-line fallback through triggers", async () => {
    await withTempHome(async () => {
      await loadHashStore();
      shutdownHashStore();
      const db = new DatabaseSync(hashStorePath());
      try {
        expect(db.prepare("SELECT bytes FROM snapshot_committed_bytes WHERE id = 1").get()).toEqual(
          { bytes: 0 },
        );
        const insert = db.prepare(
          "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, lineage, lineage_mode) " +
            "VALUES (?, ?, ?, 1, ?, ?, ?)",
        );
        insert.run("/legacy-packed.ts", "h1", 2, 1, new Uint8Array(32), null);
        expect(db.prepare("SELECT bytes FROM snapshot_committed_bytes WHERE id = 1").get()).toEqual(
          { bytes: 32 },
        );
        insert.run("/chunked.ts", "h2", 2, 1, new Uint8Array(8), "chunked");
        expect(db.prepare("SELECT bytes FROM snapshot_committed_bytes WHERE id = 1").get()).toEqual(
          { bytes: 40 },
        );
        insert.run("/legacy-empty.ts", "h3", 3, 1, new Uint8Array(0), null);
        expect(db.prepare("SELECT bytes FROM snapshot_committed_bytes WHERE id = 1").get()).toEqual(
          { bytes: 88 },
        );
        insert.run("/uncommitted.ts", "h4", 3, 0, new Uint8Array(8), "chunked");
        expect(db.prepare("SELECT bytes FROM snapshot_committed_bytes WHERE id = 1").get()).toEqual(
          { bytes: 88 },
        );
        db.prepare(
          "UPDATE file_snapshots SET lineage = ?, lineage_mode = 'chunked' WHERE path = '/legacy-packed.ts'",
        ).run(new Uint8Array(8));
        expect(db.prepare("SELECT bytes FROM snapshot_committed_bytes WHERE id = 1").get()).toEqual(
          { bytes: 64 },
        );
        db.prepare(
          "UPDATE file_snapshots SET committed = 0 WHERE path = '/legacy-packed.ts'",
        ).run();
        expect(db.prepare("SELECT bytes FROM snapshot_committed_bytes WHERE id = 1").get()).toEqual(
          { bytes: 56 },
        );
        db.prepare("DELETE FROM file_snapshots WHERE path = '/chunked.ts'").run();
        expect(db.prepare("SELECT bytes FROM snapshot_committed_bytes WHERE id = 1").get()).toEqual(
          { bytes: 48 },
        );
      } finally {
        db.close();
      }
    });
  });

  it("maintains snapshot_chunk_bytes bytes and generation across chunk insert, update and delete", async () => {
    await withTempHome(async () => {
      await loadHashStore();
      shutdownHashStore();
      const db = new DatabaseSync(hashStorePath());
      try {
        expect(readSnapshotChunkCounter(db)).toEqual({ bytes: 0, generation: 0 });
        const hash = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
        db.prepare("INSERT INTO lineage_chunks (chunk_hash, data) VALUES (?, ?)").run(
          hash,
          new Uint8Array(32),
        );
        expect(readSnapshotChunkCounter(db)).toEqual({ bytes: 32, generation: 1 });
        db.prepare("UPDATE lineage_chunks SET data = ? WHERE chunk_hash = ?").run(
          new Uint8Array(16),
          hash,
        );
        expect(readSnapshotChunkCounter(db)).toEqual({ bytes: 16, generation: 2 });
        db.prepare("DELETE FROM lineage_chunks WHERE chunk_hash = ?").run(hash);
        expect(readSnapshotChunkCounter(db)).toEqual({ bytes: 0, generation: 3 });
      } finally {
        db.close();
      }
    });
  });
});

describe("store v16 — v15 copy-forward migration", () => {
  it("converts packed rows to chunked manifests, preserves data and mirrors, and is idempotent", async () => {
    await withTempHome(async (home) => {
      const { paths, seeded } = await seedV15Store(home);
      const sourceBefore = readFileSync(v15Path(home));

      const store = (await loadHashStore()) as InternalHashStore;
      const served = await loadServedStore();
      expect(store.lineageFor(paths.dense, seeded.snapshotHash)).toEqual(EXPECTED_DENSE_ROWS);
      expect(store.latestLineageFor(paths.dense)).toEqual(EXPECTED_DENSE_ROWS);
      expect(store.snapshotViewFor(paths.dense, seeded.snapshotHash)?.anchors()).toEqual(
        DENSE_ANCHORS,
      );
      expect(store.statSnapshotFor(paths.dense, STAT_KEY)?.anchors()).toEqual(DENSE_ANCHORS);
      const statRange = store.statSnapshotRangeFor(paths.dense, STAT_KEY, 2, 3);
      expect(statRange?.startLine).toBe(2);
      expect(decodeSnapshotLineageRange(statRange!.bytes, 1, 2).map((line) => line.anchor)).toEqual(
        [DENSE_ANCHORS[1], DENSE_ANCHORS[2]],
      );
      const snapshotRange = store.snapshotRangeFor(paths.dense, seeded.snapshotHash, 1, 2);
      expect(snapshotRange?.startLine).toBe(1);
      expect(snapshotRange?.bytes.byteLength).toBe(2 * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
      expect(store.leaseFor(SESSION_DENSE, paths.dense, DENSE_ANCHORS[0])).toEqual({
        lineId: 11,
        canonHash: "101",
        snapshotHash: seeded.snapshotHash,
        lineNumber: 1,
        retiredAt: null,
        updatedAt: seeded.now,
      });
      const undo = store.getFileUndo(paths.dense, SESSION_UNDO);
      expect(undo?.content).toBe("old\n");
      expect(undo?.snapshotHash).toBe(seeded.snapshotHash);
      expect(served.getServed(SESSION_DENSE, paths.dense)).toEqual(DENSE_ANCHORS);
      expect(served.getServed(SESSION_SPANS, paths.spans)).toEqual(SPANS_VALUES);
      expect(served.getServed(SESSION_LEGACY, paths.dense)).toEqual(DENSE_ANCHORS);
      expect(served.getServedReported(SESSION_DENSE, paths.dense)).toEqual(
        new Set([DENSE_ANCHORS[0]]),
      );
      expect(served.getRetiredEntries(SESSION_DENSE, paths.dense)).toEqual([
        { hash: "ZZZZ", deathPos: 2 },
      ]);
      expect(served.getServedCanons(SESSION_DENSE, paths.dense)).toEqual(["ca", "cb", "cc"]);
      expect(served.getCards(SESSION_DENSE, paths.dense)).toEqual(new Set([1, 3]));
      expect(served.getOutlineFolds(SESSION_DENSE, paths.dense)).toEqual([
        { startLine: 2, endLine: 3 },
      ]);

      expect(store.lineageFor(paths.bad, snapshotHashFor(BAD_CONTENT))).toEqual([]);
      expect(store.snapshotViewFor(paths.bad, snapshotHashFor(BAD_CONTENT))).toBeUndefined();

      const check = new DatabaseSync(hashStorePath());
      let denseManifest: number[];
      try {
        expect(metaVersion(check)).toBe("16");
        expect(tableNames(check)).toContain("lineage_chunks");
        expect(tableNames(check)).not.toContain("line_lineage");
        expect(columnNames(check, "file_snapshots")).toContain("lineage_mode");
        const denseRow = check
          .prepare(
            "SELECT snapshot_id, lineage, lineage_mode, stat_key, line_count FROM file_snapshots WHERE path = ?",
          )
          .get(paths.dense) as {
          snapshot_id: number;
          lineage: Uint8Array;
          lineage_mode: string | null;
          stat_key: string | null;
          line_count: number;
        };
        expect(denseRow.snapshot_id).toBe(seeded.snapshotId);
        expect(denseRow.lineage_mode).toBe("chunked");
        expect(denseRow.lineage.byteLength).toBe(8);
        expect(denseRow.stat_key).toBe(STAT_KEY);
        denseManifest = Array.from(denseRow.lineage);
        const badRow = check
          .prepare("SELECT lineage, lineage_mode FROM file_snapshots WHERE path = ?")
          .get(paths.bad) as { lineage: Uint8Array; lineage_mode: string | null };
        expect(badRow.lineage_mode).toBeNull();
        expect(badRow.lineage.byteLength).toBe(3 * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
        const chunkRows = check
          .prepare("SELECT chunk_hash, length(data) AS n FROM lineage_chunks")
          .all() as { chunk_hash: Uint8Array; n: number }[];
        expect(chunkRows).toHaveLength(1);
        expect(chunkRows[0]!.chunk_hash.byteLength).toBe(8);
        expect(chunkRows[0]!.n).toBe(3 * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
        expect(readSnapshotChunkCounter(check)).toEqual({
          bytes: 3 * SNAPSHOT_LINEAGE_BYTES_PER_LINE,
          generation: 0,
        });
        expect(
          check.prepare("SELECT bytes FROM snapshot_committed_bytes WHERE id = 1").get(),
        ).toEqual({ bytes: 8 + 3 * SNAPSHOT_LINEAGE_BYTES_PER_LINE });
        const denseMeta = check
          .prepare("SELECT * FROM served_session_meta WHERE session_id = ? AND file_path = ?")
          .get(SESSION_DENSE, paths.dense) as Record<string, unknown>;
        expect(denseMeta["mirror_mode"]).toBe("dense");
        expect(denseMeta["hashes"]).toBeNull();
        expect(denseMeta["mirror_snapshot_id"]).toBe(seeded.snapshotId);
        expect(denseMeta["mirror_snapshot_hash"]).toBe(seeded.snapshotHash);
        expect(denseMeta["reported"]).toBe(JSON.stringify([DENSE_ANCHORS[0]]));
        expect(denseMeta["retired"]).toBe(JSON.stringify([{ hash: "ZZZZ", deathPos: 2 }]));
        expect(denseMeta["canons"]).toBe(JSON.stringify(["ca", "cb", "cc"]));
        expect(denseMeta["cards"]).toBe(JSON.stringify([1, 3]));
        expect(denseMeta["outline_folds"]).toBe(JSON.stringify([{ startLine: 2, endLine: 3 }]));
        expect(denseMeta["updated_at"]).toBe(seeded.now);
        const legacyMeta = check
          .prepare("SELECT * FROM served_session_meta WHERE session_id = ? AND file_path = ?")
          .get(SESSION_LEGACY, paths.dense) as Record<string, unknown>;
        expect(legacyMeta["mirror_mode"]).toBe("dense");
        expect(legacyMeta["hashes"]).toBeNull();
        expect(legacyMeta["mirror_snapshot_id"]).toBe(seeded.snapshotId);
        expect(legacyMeta["mirror_snapshot_hash"]).toBe(seeded.snapshotHash);
        const corruptMeta = check
          .prepare("SELECT * FROM served_session_meta WHERE session_id = ? AND file_path = ?")
          .get(SESSION_CORRUPT, paths.corrupt) as Record<string, unknown>;
        expect(corruptMeta["hashes"]).toBe("not json");
        expect(corruptMeta["mirror_mode"]).toBeNull();
        expect(
          check.prepare("SELECT next_id FROM line_id_counters WHERE path = ?").get(paths.dense),
        ).toEqual({ next_id: 34 });
      } finally {
        check.close();
      }
      expect(served.getServed(SESSION_CORRUPT, paths.corrupt)).toEqual([]);

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      store.commitSnapshot({ path: paths.bad, content: BAD_CONTENT, hashes: BAD_ANCHORS });
      const warned = warn.mock.calls.map((call) => String(call[0])).join(" ");
      warn.mockRestore();
      expect(warned).toMatch(/repairing corrupt lineage/);
      expect(warned).toMatch(/invalid packed lineage/);
      const repairedRows = store.lineageFor(paths.bad, snapshotHashFor(BAD_CONTENT));
      expect(repairedRows.map((row) => row.lineId)).toEqual([100, 101, 102]);
      expect(repairedRows.map((row) => row.anchor)).toEqual(BAD_ANCHORS);
      const repairedRow = (() => {
        const raw = new DatabaseSync(hashStorePath());
        try {
          return raw
            .prepare(
              "SELECT lineage, lineage_mode FROM file_snapshots WHERE path = ? AND snapshot_hash = ?",
            )
            .get(paths.bad, snapshotHashFor(BAD_CONTENT)) as {
            lineage: Uint8Array;
            lineage_mode: string | null;
          };
        } finally {
          raw.close();
        }
      })();
      expect(repairedRow.lineage_mode).toBe("chunked");
      expect(repairedRow.lineage.byteLength).toBe(8);
      expect(Array.from(repairedRow.lineage)).not.toEqual(denseManifest);

      shutdownHashStore();
      const captured = captureStore(hashStorePath());
      expect(captured["version"]).toBe("16");
      expect(captured["chunkCounter"]).toEqual({
        bytes: 2 * 3 * SNAPSHOT_LINEAGE_BYTES_PER_LINE,
        generation: 1,
      });
      expect(captured["committedBytes"]).toBe(16);

      const reopened = (await loadHashStore()) as InternalHashStore;
      expect(reopened.lineageFor(paths.dense, seeded.snapshotHash)).toEqual(EXPECTED_DENSE_ROWS);
      expect(reopened.lineageFor(paths.bad, snapshotHashFor(BAD_CONTENT))).toHaveLength(3);
      shutdownHashStore();
      expect(captureStore(hashStorePath())).toEqual(captured);

      const downgraded = new DatabaseSync(hashStorePath());
      try {
        downgraded.prepare("UPDATE meta SET value = '15' WHERE key = 'version'").run();
      } finally {
        downgraded.close();
      }
      const replayed = (await loadHashStore()) as InternalHashStore;
      expect(replayed.lineageFor(paths.dense, seeded.snapshotHash)).toEqual(EXPECTED_DENSE_ROWS);
      expect(replayed.lineageFor(paths.bad, snapshotHashFor(BAD_CONTENT))).toHaveLength(3);
      shutdownHashStore();
      const afterReplay = captureStore(hashStorePath());
      expect(afterReplay["version"]).toBe("16");
      expect(afterReplay).toEqual(captured);

      expect(readFileSync(v15Path(home)).equals(sourceBefore)).toBe(true);
      const source = new DatabaseSync(v15Path(home), { readOnly: true });
      try {
        expect(metaVersion(source)).toBe("15");
        expect(columnNames(source, "file_snapshots")).not.toContain("lineage_mode");
        expect(tableNames(source)).not.toContain("lineage_chunks");
      } finally {
        source.close();
      }
    });
  });

  it("reconciles out-of-band lineage_chunks REPLACE drift and bumps the generation", async () => {
    await withTempHome(async (home) => {
      const store = (await loadHashStore()) as InternalHashStore;
      const path = join(home, "drift.ts");
      const content = "drift\nline\n";
      const hashes = validAnchorsFor(content, "drift");
      store.commitSnapshot({ path, content, hashes });
      shutdownHashStore();

      const raw = new DatabaseSync(hashStorePath());
      let driftedGeneration = 0;
      try {
        const before = readSnapshotChunkCounter(raw);
        expect(before?.bytes).toBe(2 * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
        raw
          .prepare(
            "INSERT OR REPLACE INTO lineage_chunks (chunk_hash, data) " +
              "SELECT chunk_hash, data FROM lineage_chunks LIMIT 1",
          )
          .run();
        const drifted = readSnapshotChunkCounter(raw);
        expect(drifted?.bytes).toBe(2 * before!.bytes);
        expect(drifted!.generation).toBe(before!.generation + 1);
        driftedGeneration = drifted!.generation;
      } finally {
        raw.close();
      }

      const reopened = (await loadHashStore()) as InternalHashStore;
      expect(reopened.lineageFor(path, snapshotHashFor(content)).map((row) => row.anchor)).toEqual(
        hashes,
      );
      shutdownHashStore();
      const check = new DatabaseSync(hashStorePath(), { readOnly: true });
      try {
        expect(readSnapshotChunkCounter(check)).toEqual({
          bytes: 2 * SNAPSHOT_LINEAGE_BYTES_PER_LINE,
          generation: driftedGeneration + 1,
        });
      } finally {
        check.close();
      }
    });
  });
});

describe("store v16 — chunked lineage fail-closed and lifecycle", () => {
  it("fails closed on a corrupted chunk and repairs a chunked row on commit", async () => {
    await withTempHome(async (home) => {
      const store = (await loadHashStore()) as InternalHashStore;
      const path = join(home, "corrupt-chunk.ts");
      const content = "alpha\nbravo\ncharlie";
      const hashes = validAnchorsFor(content, "chunk-corrupt");
      store.commitSnapshot({ path, content, hashes });
      shutdownHashStore();

      const raw = new DatabaseSync(hashStorePath());
      try {
        raw.exec("UPDATE lineage_chunks SET data = zeroblob(length(data))");
      } finally {
        raw.close();
      }
      const reopened = (await loadHashStore()) as InternalHashStore;
      expect(reopened.lineageFor(path, snapshotHashFor(content))).toEqual([]);
      expect(reopened.snapshotViewFor(path, snapshotHashFor(content))).toBeUndefined();

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      reopened.commitSnapshot({ path, content, hashes });
      const warned = warn.mock.calls.map((call) => String(call[0])).join(" ");
      warn.mockRestore();
      expect(warned).toMatch(/repairing corrupt lineage/);
      expect(reopened.lineageFor(path, snapshotHashFor(content)).map((row) => row.anchor)).toEqual(
        hashes,
      );
    });
  });

  it("reclaims orphan chunks on deleteByPath", async () => {
    await withTempHome(async (home) => {
      const store = (await loadHashStore()) as InternalHashStore;
      const pathA = join(home, "a.ts");
      const pathB = join(home, "b.ts");
      const contentA = "one\ntwo\n";
      const contentB = "three\nfour\n";
      store.commitSnapshot({
        path: pathA,
        content: contentA,
        hashes: validAnchorsFor(contentA, "del-a"),
      });
      store.commitSnapshot({
        path: pathB,
        content: contentB,
        hashes: validAnchorsFor(contentB, "del-b"),
      });
      const before = (() => {
        const raw = new DatabaseSync(hashStorePath());
        try {
          return {
            chunks: (raw.prepare("SELECT COUNT(*) AS n FROM lineage_chunks").get() as { n: number })
              .n,
            counter: readSnapshotChunkCounter(raw),
          };
        } finally {
          raw.close();
        }
      })();
      expect(before.chunks).toBe(2);
      expect(before.counter?.bytes).toBe(4 * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
      store.deleteByPath(pathA);
      shutdownHashStore();
      const check = new DatabaseSync(hashStorePath(), { readOnly: true });
      try {
        expect(
          (check.prepare("SELECT COUNT(*) AS n FROM lineage_chunks").get() as { n: number }).n,
        ).toBe(1);
        expect(readSnapshotChunkCounter(check)).toEqual({
          bytes: 2 * SNAPSHOT_LINEAGE_BYTES_PER_LINE,
          generation: 3,
        });
        expect(
          check.prepare("SELECT bytes FROM snapshot_committed_bytes WHERE id = 1").get(),
        ).toEqual({ bytes: 8 });
        expect(
          (check.prepare("SELECT COUNT(*) AS n FROM file_snapshots").get() as { n: number }).n,
        ).toBe(1);
      } finally {
        check.close();
      }
    });
  });
});

describe("v16 range read seam", () => {
  function decodeAnchors(bytes: Uint8Array, fromLine: number, count: number): string[] {
    return decodeSnapshotLineageRange(bytes, fromLine, fromLine + count - 1).map(
      (line: DecodedSnapshotLineageLine) => line.anchor,
    );
  }

  it("fetches only overlapping chunks for a chunked row and slices legacy packed rows", () => {
    const db = new DatabaseSync(":memory:");
    const lineage: LineageStore = createLineageStore(db);
    const content = Array.from({ length: 1500 }, (_, index) => `line ${index + 1}`).join("\n");
    const hashes = validAnchorsFor(content, "range-seam");
    lineage.commitSnapshot({ path: "/range.ts", content, hashes, statKey: "stat-range" });
    const snapshotHash = snapshotHashFor(content);

    const head = lineage.snapshotRangeFor("/range.ts", snapshotHash, 1, 20);
    expect(head).toBeDefined();
    expect(head!.snapshotId).toBe(1);
    expect(head!.snapshotHash).toBe(snapshotHash);
    expect(head!.lineCount).toBe(1500);
    expect(head!.startLine).toBe(1);
    expect(head!.bytes.byteLength).toBe(20 * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
    expect(decodeAnchors(head!.bytes, 1, 20)).toEqual(hashes.slice(0, 20));

    const tail = lineage.statSnapshotRangeFor("/range.ts", "stat-range", 1100, 1120);
    expect(tail?.startLine).toBe(1100);
    expect(tail?.bytes.byteLength).toBe(21 * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
    expect(decodeAnchors(tail!.bytes, 1, 21)).toEqual(hashes.slice(1099, 1120));

    db.prepare("DELETE FROM lineage_chunks WHERE length(data) < ?").run(
      1024 * SNAPSHOT_LINEAGE_BYTES_PER_LINE,
    );
    const headAfterTailLoss = lineage.snapshotRangeFor("/range.ts", snapshotHash, 1, 20);
    expect(headAfterTailLoss?.bytes.byteLength).toBe(20 * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
    expect(lineage.snapshotRangeFor("/range.ts", snapshotHash, 1100, 1120)).toBeUndefined();
    expect(lineage.snapshotRangeFor("/range.ts", snapshotHash, 1, 1500)).toBeUndefined();
    expect(lineage.snapshotRangeFor("/range.ts", snapshotHash, 0, 10)).toBeUndefined();
    expect(lineage.snapshotRangeFor("/range.ts", snapshotHash, 10, 5)).toBeUndefined();
    expect(lineage.snapshotRangeFor("/missing.ts", snapshotHash, 1, 10)).toBeUndefined();

    const legacyPacked = packedLineageBlob(
      ["Ab12", "Cd34", "Ef56"],
      [11, 22, 33],
      [101, 202, 303],
      [7, null, 9],
    );
    db.prepare(
      "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, lineage, lineage_mode) " +
        "VALUES ('/legacy.ts', 'legacy-hash', 3, 1, 1, ?, NULL)",
    ).run(legacyPacked);
    const legacyRange = lineage.snapshotRangeFor("/legacy.ts", "legacy-hash", 2, 3);
    expect(legacyRange?.startLine).toBe(2);
    expect(decodeAnchors(legacyRange!.bytes, 1, 2)).toEqual(["Cd34", "Ef56"]);
  });
});

describe("v16 finalize check", () => {
  it("resolveSnapshotLineageBytes reads migrated chunked rows", async () => {
    await withTempHome(async (home) => {
      const { paths, seeded } = await seedV15Store(home);
      await loadHashStore();
      const check = new DatabaseSync(hashStorePath(), { readOnly: true });
      try {
        const row = check
          .prepare("SELECT lineage, lineage_mode, line_count FROM file_snapshots WHERE path = ?")
          .get(paths.dense) as {
          lineage: Uint8Array;
          lineage_mode: string | null;
          line_count: number;
        };
        const resolved = resolveSnapshotLineageBytes(
          check,
          row.lineage_mode,
          row.lineage,
          row.line_count,
        );
        expect(resolved?.byteLength).toBe(3 * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
        expect(seeded.snapshotHash).toBe(snapshotHashFor(DENSE_CONTENT));
      } finally {
        check.close();
      }
    });
  });
});
