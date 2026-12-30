/**
 * Store v15 migration (#406): fresh nullable-hashes served mirror shape, v14 copy-forward with
 * legacy-row conversion (dense / spans / untouched legacy), preserved metadata columns,
 * byte-identical v14 source, idempotent reopen, corrupt legacy JSON readability, and downgraded
 * stamp replay.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, readFileSync } from "node:fs";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HASH_STORE_VERSION } from "../../src/constants.js";
import {
  loadHashStore,
  loadServedStore,
  shutdownHashStore,
  type InternalHashStore,
} from "../../src/hash-store.js";
import { loadServed } from "../../src/session-view.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import { snapshotHashFor } from "../../src/snapshot-store/lineage-store.js";
import { snapshotEpochKey } from "../../src/snapshot-store/epoch.js";
import { encodeSpansPayload } from "../../src/served-mirror-codec.js";
import { hashStorePath, storeFileNameFor } from "../../src/store-tenancy.js";
import { getWritableTempRoot } from "../support/fixtures.js";
import { packedLineageBlob } from "../support/packed-lineage.js";

beforeAll(async () => {
  await initHasher();
});

const SESSION_DENSE = "s-dense";
const SESSION_SPANS = "s-spans";
const SESSION_LEGACY = "s-legacy";
const SESSION_CORRUPT = "s-corrupt";
const DENSE_CONTENT = "alpha\nbravo\ncharlie";
const DENSE_ANCHORS = ["Ab12", "Cd34", "Ef56"];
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

async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
  const tmpHome = await mkdtemp(join(await getWritableTempRoot(), "store-v15-migration-"));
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

function v14Path(home: string): string {
  return join(configHome(home), storeFileNameFor(14));
}

const V14_DDL = `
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
CREATE TABLE served_session_meta (
  session_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  hashes TEXT NOT NULL,
  reported TEXT,
  retired TEXT,
  canons TEXT,
  cards TEXT,
  outline_folds TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, file_path)
);
`;

interface SeedPaths {
  dense: string;
  spans: string;
  legacy: string;
  corrupt: string;
}

interface SeededV14 {
  snapshotId: number;
  snapshotHash: string;
  now: number;
}

async function seedV14Store(home: string): Promise<{ paths: SeedPaths; seeded: SeededV14 }> {
  const paths: SeedPaths = {
    dense: join(home, "dense.ts"),
    spans: join(home, "spans.ts"),
    legacy: join(home, "legacy.ts"),
    corrupt: join(home, "corrupt.ts"),
  };
  for (const file of Object.values(paths)) await writeFile(file, "placeholder\n", "utf-8");
  const dbPath = v14Path(home);
  mkdirSync(dirname(dbPath), { recursive: true });
  const now = Date.now();
  const snapshotHash = snapshotHashFor(DENSE_CONTENT);
  const db = new DatabaseSync(dbPath);
  let snapshotId = 0;
  try {
    db.exec(V14_DDL);
    db.prepare("INSERT INTO meta (key, value) VALUES ('version', '14')").run();
    db.prepare("INSERT INTO meta (key, value) VALUES ('anchor_generation', ?)").run(
      snapshotEpochKey(),
    );
    const inserted = db
      .prepare(
        "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, lineage) " +
          "VALUES (?, ?, 3, ?, 1, ?)",
      )
      .run(
        paths.dense,
        snapshotHash,
        now - 1_000,
        packedLineageBlob(DENSE_ANCHORS, [1, 2, 3], [11, 22, 33], [null, null, null]),
      );
    snapshotId = Number(inserted.lastInsertRowid);
    const insertServed = db.prepare(
      "INSERT INTO served_session_meta (session_id, file_path, hashes, reported, retired, " +
        "canons, cards, outline_folds, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    insertServed.run(
      SESSION_DENSE,
      paths.dense,
      JSON.stringify(DENSE_ANCHORS),
      JSON.stringify([DENSE_ANCHORS[0]]),
      JSON.stringify([{ hash: "ZZZZ", deathPos: 2 }]),
      JSON.stringify(["ca", "cb", "cc"]),
      JSON.stringify([1, 3]),
      JSON.stringify([{ startLine: 2, endLine: 3 }]),
      now,
    );
    insertServed.run(
      SESSION_SPANS,
      paths.spans,
      JSON.stringify(SPANS_VALUES),
      null,
      null,
      null,
      null,
      null,
      now,
    );
    insertServed.run(
      SESSION_LEGACY,
      paths.legacy,
      JSON.stringify(["AAAA"]),
      null,
      null,
      null,
      null,
      null,
      now,
    );
    insertServed.run(SESSION_CORRUPT, paths.corrupt, "not json", null, null, null, null, null, now);
  } finally {
    db.close();
  }
  return { paths, seeded: { snapshotId, snapshotHash, now } };
}

function tableInfo(db: DatabaseSync, table: string): { name: string; notnull: number }[] {
  return db.prepare(`PRAGMA table_info(${table})`).all() as { name: string; notnull: number }[];
}

function metaVersion(db: DatabaseSync): string | undefined {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
    | { value?: string }
    | undefined;
  return row?.value;
}

function servedRows(db: DatabaseSync): Record<string, unknown>[] {
  return db
    .prepare("SELECT * FROM served_session_meta ORDER BY session_id, file_path")
    .all() as Record<string, unknown>[];
}

describe("store v15 — fresh target shape", () => {
  it("creates served_session_meta with nullable hashes and the three mirror columns", async () => {
    await withTempHome(async () => {
      await loadHashStore();
      shutdownHashStore();
      const db = new DatabaseSync(hashStorePath(), { readOnly: true });
      try {
        expect(metaVersion(db)).toBe(String(HASH_STORE_VERSION));
        expect(HASH_STORE_VERSION).toBe(15);
        const info = tableInfo(db, "served_session_meta");
        expect(info.map((column) => column.name)).toEqual([
          "session_id",
          "file_path",
          "hashes",
          "reported",
          "retired",
          "canons",
          "cards",
          "outline_folds",
          "mirror_mode",
          "mirror_snapshot_id",
          "mirror_snapshot_hash",
          "updated_at",
        ]);
        expect(info.find((column) => column.name === "hashes")?.notnull).toBe(0);
      } finally {
        db.close();
      }
    });
  });
});

describe("store v15 — v14 copy-forward migration", () => {
  it("converts legacy rows to dense/spans/legacy, preserves metadata and the v14 source", async () => {
    await withTempHome(async (home) => {
      const { paths, seeded } = await seedV14Store(home);
      const sourceBefore = readFileSync(v14Path(home));

      const store = (await loadHashStore()) as InternalHashStore;
      const served = await loadServedStore();
      expect(await loadServed(SESSION_DENSE, paths.dense)).toEqual(DENSE_ANCHORS);
      expect(await loadServed(SESSION_SPANS, paths.spans)).toEqual(SPANS_VALUES);
      expect(await loadServed(SESSION_LEGACY, paths.legacy)).toEqual(["AAAA"]);
      expect(served.getServedReported(SESSION_DENSE, paths.dense)).toEqual(new Set(["Ab12"]));
      expect(served.getServedCanons(SESSION_DENSE, paths.dense)).toEqual(["ca", "cb", "cc"]);
      expect(served.getCards(SESSION_DENSE, paths.dense)).toEqual(new Set([1, 3]));
      expect(served.getOutlineFolds(SESSION_DENSE, paths.dense)).toEqual([
        { startLine: 2, endLine: 3 },
      ]);
      expect(served.getRetiredEntries(SESSION_DENSE, paths.dense)).toEqual([
        { hash: "ZZZZ", deathPos: 2 },
      ]);
      expect(store.lineageFor(paths.dense, seeded.snapshotHash)).toHaveLength(3);

      const check = new DatabaseSync(hashStorePath());
      try {
        expect(metaVersion(check)).toBe("15");
        const info = tableInfo(check, "served_session_meta");
        expect(info.find((column) => column.name === "hashes")?.notnull).toBe(0);
        expect(info.map((column) => column.name)).toContain("mirror_mode");
        expect(info.map((column) => column.name)).toContain("mirror_snapshot_id");
        expect(info.map((column) => column.name)).toContain("mirror_snapshot_hash");
        const dense = check
          .prepare("SELECT * FROM served_session_meta WHERE session_id = ? AND file_path = ?")
          .get(SESSION_DENSE, paths.dense) as Record<string, unknown>;
        expect(dense["hashes"]).toBeNull();
        expect(dense["mirror_mode"]).toBe("dense");
        expect(dense["mirror_snapshot_id"]).toBe(seeded.snapshotId);
        expect(dense["mirror_snapshot_hash"]).toBe(seeded.snapshotHash);
        expect(dense["reported"]).toBe(JSON.stringify([DENSE_ANCHORS[0]]));
        expect(dense["retired"]).toBe(JSON.stringify([{ hash: "ZZZZ", deathPos: 2 }]));
        expect(dense["canons"]).toBe(JSON.stringify(["ca", "cb", "cc"]));
        expect(dense["cards"]).toBe(JSON.stringify([1, 3]));
        expect(dense["outline_folds"]).toBe(JSON.stringify([{ startLine: 2, endLine: 3 }]));
        expect(dense["updated_at"]).toBe(seeded.now);
        const spans = check
          .prepare("SELECT * FROM served_session_meta WHERE session_id = ? AND file_path = ?")
          .get(SESSION_SPANS, paths.spans) as Record<string, unknown>;
        expect(spans["mirror_mode"]).toBe("spans");
        expect(spans["hashes"]).toBe(encodeSpansPayload(SPANS_VALUES));
        expect(spans["mirror_snapshot_id"]).toBeNull();
        expect(spans["mirror_snapshot_hash"]).toBeNull();
        const legacy = check
          .prepare("SELECT * FROM served_session_meta WHERE session_id = ? AND file_path = ?")
          .get(SESSION_LEGACY, paths.legacy) as Record<string, unknown>;
        expect(legacy["mirror_mode"]).toBeNull();
        expect(legacy["hashes"]).toBe(JSON.stringify(["AAAA"]));
        const corrupt = check
          .prepare("SELECT * FROM served_session_meta WHERE session_id = ? AND file_path = ?")
          .get(SESSION_CORRUPT, paths.corrupt) as Record<string, unknown>;
        expect(corrupt["hashes"]).toBe("not json");
        expect(corrupt["mirror_mode"]).toBeNull();
      } finally {
        check.close();
      }

      expect(await loadServed(SESSION_CORRUPT, paths.corrupt)).toEqual([]);
      shutdownHashStore();
      const afterCorrupt = new DatabaseSync(hashStorePath());
      try {
        const remaining = afterCorrupt
          .prepare(
            "SELECT COUNT(*) AS n FROM served_session_meta WHERE session_id = ? AND file_path = ?",
          )
          .get(SESSION_CORRUPT, paths.corrupt) as { n: number };
        expect(remaining.n).toBe(0);
      } finally {
        afterCorrupt.close();
      }

      expect(readFileSync(v14Path(home)).equals(sourceBefore)).toBe(true);
      const source = new DatabaseSync(v14Path(home), { readOnly: true });
      try {
        expect(metaVersion(source)).toBe("14");
        expect(tableInfo(source, "served_session_meta").map((column) => column.name)).not.toContain(
          "mirror_mode",
        );
      } finally {
        source.close();
      }
    });
  });

  it("reopens idempotently and replays a downgraded stamp without changing rows", async () => {
    await withTempHome(async (home) => {
      const { paths, seeded } = await seedV14Store(home);
      const sourceBefore = readFileSync(v14Path(home));
      await loadHashStore();
      shutdownHashStore();
      const first = new DatabaseSync(hashStorePath(), { readOnly: true });
      let rowsBefore: Record<string, unknown>[];
      try {
        rowsBefore = servedRows(first);
      } finally {
        first.close();
      }
      expect(rowsBefore).toHaveLength(4);

      await loadHashStore();
      shutdownHashStore();
      const reopened = new DatabaseSync(hashStorePath(), { readOnly: true });
      let rowsAfter: Record<string, unknown>[];
      try {
        rowsAfter = servedRows(reopened);
        expect(metaVersion(reopened)).toBe("15");
      } finally {
        reopened.close();
      }
      expect(rowsAfter).toEqual(rowsBefore);

      const downgraded = new DatabaseSync(hashStorePath());
      try {
        downgraded.prepare("UPDATE meta SET value = '14' WHERE key = 'version'").run();
      } finally {
        downgraded.close();
      }
      const store = (await loadHashStore()) as InternalHashStore;
      expect(await loadServed(SESSION_DENSE, paths.dense)).toEqual(DENSE_ANCHORS);
      expect(await loadServed(SESSION_SPANS, paths.spans)).toEqual(SPANS_VALUES);
      expect(store.lineageFor(paths.dense, seeded.snapshotHash)).toHaveLength(3);
      shutdownHashStore();
      const replay = new DatabaseSync(hashStorePath(), { readOnly: true });
      try {
        expect(metaVersion(replay)).toBe("15");
        expect(servedRows(replay)).toEqual(rowsBefore);
      } finally {
        replay.close();
      }
      expect(readFileSync(v14Path(home)).equals(sourceBefore)).toBe(true);
    });
  });
});
