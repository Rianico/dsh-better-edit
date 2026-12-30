/**
 * Store v14 migration and rollback (#441, #405): fresh v14 shape, copy-forward adoption of a
 * seeded v13 store with TEXT-decimal digests, fail-closed corrupt-digest rollback, open-path
 * quarantine/rebuild, and idempotent downgraded-stamp replay.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HASH_STORE_VERSION } from "../../src/constants.js";
import { loadHashStore, shutdownHashStore, type InternalHashStore } from "../../src/hash-store.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import {
  canonDigest,
  canonDigestU32,
  rawDigest,
  rawDigestU32,
} from "../../src/hashline/hash-assign.js";
import { splitLines } from "../../src/utils.js";
import { snapshotHashFor } from "../../src/snapshot-store/lineage-store.js";
import { snapshotEpochKey } from "../../src/snapshot-store/epoch.js";
import {
  decodeSnapshotLineage,
  migrateLineageToPackedColumns,
  resolveSnapshotLineageBytes,
} from "../../src/snapshot-lineage.js";
import { hashStorePath, storeFileNameFor, storeFileNameVersion } from "../../src/store-tenancy.js";
import { getWritableTempRoot } from "../support/fixtures.js";
import { validAnchorsFor } from "../support/packed-lineage.js";

beforeAll(async () => {
  await initHasher();
});

const CONTENT = "alpha\nbravo\ncharlie";
const ANCHORS = ["Ab12", "Cd34", "Ef56"];
const LINE_IDS = [42, 7, 99];
const SESSION = "session-v14-migration";

async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
  const tmpHome = await mkdtemp(join(await getWritableTempRoot(), "store-v14-migration-"));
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

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(await getWritableTempRoot(), "store-v14-corrupt-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function configHome(home: string): string {
  return join(home, ".dsh", "plugins", "dsh-better-edit");
}

function v13Path(home: string): string {
  return join(configHome(home), storeFileNameFor(13));
}

const V13_DDL = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE file_snapshots (
  snapshot_id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  snapshot_hash TEXT NOT NULL,
  line_count INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  committed INTEGER NOT NULL DEFAULT 1,
  UNIQUE (path, snapshot_hash)
);
CREATE INDEX idx_snapshots_created ON file_snapshots (created_at);
CREATE TABLE line_id_counters (path TEXT PRIMARY KEY, next_id INTEGER NOT NULL);
CREATE TABLE line_lineage (
  snapshot_id INTEGER NOT NULL,
  line_number INTEGER NOT NULL,
  line_id INTEGER NOT NULL,
  canon_hash TEXT NOT NULL,
  raw_hash TEXT,
  anchor TEXT NOT NULL,
  PRIMARY KEY (snapshot_id, line_number),
  FOREIGN KEY (snapshot_id) REFERENCES file_snapshots(snapshot_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX idx_lineage_snapshot_line_id ON line_lineage (snapshot_id, line_id);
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
CREATE INDEX idx_leases_line ON served_leases (session_id, file_path, line_id);
CREATE INDEX idx_leases_line_num ON served_leases (session_id, file_path, served_line_number);
CREATE INDEX idx_leases_file_retired ON served_leases (file_path, retired_at);
CREATE INDEX idx_leases_file_snapshot
  ON served_leases (file_path, served_snapshot_hash, retired_at, updated_at);
CREATE INDEX idx_leases_session_anchor ON served_leases (session_id, anchor);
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
CREATE INDEX idx_file_undo_path ON file_undo (path);
CREATE INDEX idx_file_undo_transaction_id ON file_undo (transaction_id);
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

interface SeedV13Options {
  path: string;
  content?: string;
  anchors?: string[];
  lineIds?: number[];
  rawHashes?: (string | null)[];
  canonHashes?: string[];
  now?: number;
}

interface SeededV13 {
  dbPath: string;
  snapshotId: number;
  path: string;
  content: string;
  snapshotHash: string;
  anchors: string[];
  lineIds: number[];
  canonHashes: string[];
  rawHashes: (string | null)[];
  now: number;
}

function seedV13Store(dbPath: string, options: SeedV13Options): SeededV13 {
  mkdirSync(dirname(dbPath), { recursive: true });
  const content = options.content ?? CONTENT;
  const lines = splitLines(content);
  const anchors = options.anchors ?? ANCHORS;
  const lineIds = options.lineIds ?? LINE_IDS;
  const canonHashes = options.canonHashes ?? lines.map((line) => canonDigest(line));
  const rawHashes =
    options.rawHashes ?? lines.map((line, index) => (index === 1 ? null : rawDigest(line)));
  const snapshotHash = snapshotHashFor(content);
  const now = options.now ?? Date.now();

  const db = new DatabaseSync(dbPath, { defensive: false } as never);
  let snapshotId = 0;
  try {
    db.exec(V13_DDL);
    db.prepare("INSERT INTO meta (key, value) VALUES ('version', '13')").run();
    db.prepare("INSERT INTO meta (key, value) VALUES ('anchor_generation', ?)").run(
      snapshotEpochKey(),
    );
    const inserted = db
      .prepare(
        "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at) " +
          "VALUES (?, ?, ?, ?)",
      )
      .run(options.path, snapshotHash, lines.length, now - 1_000);
    snapshotId = Number(inserted.lastInsertRowid);
    db.prepare("INSERT INTO line_id_counters (path, next_id) VALUES (?, ?)").run(options.path, 120);
    const insertLine = db.prepare(
      "INSERT INTO line_lineage " +
        "(snapshot_id, line_number, line_id, canon_hash, raw_hash, anchor) " +
        "VALUES (?, ?, ?, ?, ?, ?)",
    );
    for (let index = 0; index < lines.length; index++) {
      insertLine.run(
        snapshotId,
        index + 1,
        lineIds[index]!,
        canonHashes[index]!,
        rawHashes[index]!,
        anchors[index]!,
      );
    }
    db.prepare(
      "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, " +
        "served_snapshot_hash, served_line_number, updated_at, retired_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, 1, ?, NULL)",
    ).run(SESSION, options.path, anchors[0]!, lineIds[0]!, canonHashes[0]!, snapshotHash, now);
    db.prepare(
      "INSERT INTO file_undo (path, session_id, content, bom, ending, hashes, result_content, " +
        "effective_ending, pre_image_mixed, migrated_from, migrated_from_bom, snapshot_hash, " +
        "transaction_id, updated_at) VALUES (?, ?, ?, '', '\n', ?, ?, '\n', 0, NULL, NULL, ?, NULL, ?)",
    ).run(options.path, SESSION, content, JSON.stringify(anchors), "edited", snapshotHash, now);
    db.prepare(
      "INSERT INTO served_session_meta (session_id, file_path, hashes, reported, retired, " +
        "canons, cards, outline_folds, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)",
    ).run(
      SESSION,
      options.path,
      JSON.stringify(anchors),
      JSON.stringify([anchors[0]!]),
      JSON.stringify(canonHashes),
      JSON.stringify([2]),
      JSON.stringify([1]),
      now,
    );
  } finally {
    db.close();
  }
  return {
    dbPath,
    snapshotId,
    path: options.path,
    content,
    snapshotHash,
    anchors,
    lineIds,
    canonHashes,
    rawHashes,
    now,
  };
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

function indexNames(db: DatabaseSync): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]
  ).map((row) => row.name);
}

function triggerNames(db: DatabaseSync): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all() as {
      name: string;
    }[]
  ).map((row) => row.name);
}

function metaVersion(db: DatabaseSync): string | undefined {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
    | { value?: string }
    | undefined;
  return row?.value;
}

interface LegacyInspection {
  tables: string[];
  snapshotColumns: string[];
  indexes: string[];
  version: string | undefined;
  snapshots: Record<string, unknown>[];
  lineageRows: Record<string, unknown>[];
}

function inspectLegacyDatabase(dbPath: string): LegacyInspection {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return {
      tables: tableNames(db),
      snapshotColumns: columnNames(db, "file_snapshots"),
      indexes: indexNames(db),
      version: metaVersion(db),
      snapshots: db.prepare("SELECT * FROM file_snapshots ORDER BY snapshot_id").all() as Record<
        string,
        unknown
      >[],
      lineageRows: db
        .prepare("SELECT * FROM line_lineage ORDER BY snapshot_id, line_number")
        .all() as Record<string, unknown>[],
    };
  } finally {
    db.close();
  }
}

describe("store v14 — fresh schema", () => {
  it("creates the packed lineage columns, covering index and counter triggers without line_lineage", async () => {
    await withTempHome(async (home) => {
      expect(hashStorePath()).toBe(join(configHome(home), storeFileNameFor(HASH_STORE_VERSION)));
      await loadHashStore();
      shutdownHashStore();

      const db = new DatabaseSync(hashStorePath());
      try {
        expect(metaVersion(db)).toBe("16");
        expect(HASH_STORE_VERSION).toBe(16);
        const tables = tableNames(db);
        for (const expected of [
          "file_snapshots",
          "line_id_counters",
          "lineage_chunks",
          "served_leases",
          "snapshot_chunk_bytes",
          "snapshot_committed_bytes",
        ]) {
          expect(tables).toContain(expected);
        }
        expect(tables).not.toContain("line_lineage");
        const columns = db.prepare("PRAGMA table_info(file_snapshots)").all() as {
          name: string;
          type: string;
        }[];
        expect(columns.find((column) => column.name === "lineage")?.type).toBe("BLOB");
        expect(columns.find((column) => column.name === "stat_key")?.type).toBe("TEXT");
        expect(columnNames(db, "line_id_counters")).toEqual(["path", "next_id"]);
        expect(columnNames(db, "served_leases")).toEqual([
          "session_id",
          "file_path",
          "anchor",
          "line_id",
          "canon_hash",
          "served_snapshot_hash",
          "served_line_number",
          "updated_at",
          "retired_at",
        ]);
        expect(indexNames(db)).toContain("idx_snapshots_path_stat");
        expect(triggerNames(db)).toEqual([
          "trg_snapshot_chunk_bytes_delete",
          "trg_snapshot_chunk_bytes_insert",
          "trg_snapshot_chunk_generation_update",
          "trg_snapshot_committed_bytes_delete",
          "trg_snapshot_committed_bytes_insert",
          "trg_snapshot_committed_bytes_update",
        ]);
        expect(db.prepare("SELECT bytes FROM snapshot_committed_bytes WHERE id = 1").get()).toEqual(
          { bytes: 0 },
        );
      } finally {
        db.close();
      }
    });
  });
});

describe("store v14 — v13 copy-forward migration", () => {
  it("migrates packed lineage, preserves leases/undo/served meta and leaves the v13 source untouched", async () => {
    await withTempHome(async (home) => {
      const file = join(home, "alpha.ts");
      await writeFile(file, CONTENT, "utf-8");
      const seeded = seedV13Store(v13Path(home), { path: file });
      const sourceBefore = readFileSync(v13Path(home));

      const store = (await loadHashStore()) as InternalHashStore;
      const rows = store.lineageFor(file, seeded.snapshotHash);
      expect(rows).toHaveLength(3);
      expect(rows.map((row) => row.lineNumber)).toEqual([1, 2, 3]);
      expect(rows.map((row) => row.lineId)).toEqual(LINE_IDS);
      expect(rows.map((row) => row.anchor)).toEqual(ANCHORS);
      expect(rows.map((row) => row.canonHash)).toEqual(seeded.canonHashes);
      expect(rows.map((row) => row.rawHash)).toEqual([
        seeded.rawHashes[0],
        undefined,
        seeded.rawHashes[2],
      ]);

      const view = store.snapshotViewFor(file, seeded.snapshotHash);
      expect(view).toBeDefined();
      expect(view!.anchors()).toEqual(ANCHORS);
      expect(Array.from(view!.lineIds())).toEqual(LINE_IDS);
      expect(view!.rawHashAt(0)).toBe(rawDigestU32(splitLines(CONTENT)[0]!));
      expect(view!.rawHashAt(1)).toBeNull();
      expect(view!.rawHashAt(2)).toBe(rawDigestU32(splitLines(CONTENT)[2]!));
      expect(view!.digests().canonHashes).toEqual(
        Uint32Array.from(splitLines(CONTENT), (line) => canonDigestU32(line)),
      );

      const lease = store.leaseFor(SESSION, file, ANCHORS[0]!);
      expect(lease).toBeDefined();
      expect(lease!.lineId).toBe(LINE_IDS[0]);
      expect(lease!.canonHash).toBe(seeded.canonHashes[0]);
      expect(lease!.snapshotHash).toBe(seeded.snapshotHash);
      expect(lease!.lineNumber).toBe(1);
      expect(lease!.retiredAt).toBeNull();
      expect(lease!.updatedAt).toBe(seeded.now);
      shutdownHashStore();

      const v14 = new DatabaseSync(hashStorePath());
      let firstLineage: Uint8Array | undefined;
      let firstSnapshots: unknown[] | undefined;
      try {
        expect(metaVersion(v14)).toBe("16");
        const tables = tableNames(v14);
        expect(tables).not.toContain("line_lineage");
        expect(columnNames(v14, "file_snapshots")).toEqual(
          expect.arrayContaining(["lineage", "stat_key"]),
        );
        expect(indexNames(v14)).toContain("idx_snapshots_path_stat");

        const snapshotRows = v14
          .prepare(
            "SELECT snapshot_id, path, snapshot_hash, line_count, lineage, lineage_mode, stat_key " +
              "FROM file_snapshots ORDER BY snapshot_id",
          )
          .all() as {
          snapshot_id: number;
          path: string;
          snapshot_hash: string;
          line_count: number;
          lineage: Uint8Array;
          lineage_mode: string | null;
          stat_key: string | null;
        }[];
        expect(snapshotRows).toHaveLength(1);
        expect(snapshotRows[0]!.snapshot_id).toBe(seeded.snapshotId);
        expect(snapshotRows[0]!.path).toBe(file);
        expect(snapshotRows[0]!.snapshot_hash).toBe(seeded.snapshotHash);
        expect(snapshotRows[0]!.line_count).toBe(3);
        expect(snapshotRows[0]!.stat_key).toBeNull();
        expect(snapshotRows[0]!.lineage_mode).toBe("chunked");
        const resolvedLineage = resolveSnapshotLineageBytes(
          v14,
          snapshotRows[0]!.lineage_mode,
          snapshotRows[0]!.lineage,
          snapshotRows[0]!.line_count,
        );
        expect(resolvedLineage).not.toBeNull();
        expectedDecodedLineage(resolvedLineage!, seeded);
        firstLineage = Uint8Array.from(snapshotRows[0]!.lineage);
        firstSnapshots = snapshotRows.map((row) => ({
          snapshot_id: row.snapshot_id,
          path: row.path,
          snapshot_hash: row.snapshot_hash,
          line_count: row.line_count,
          stat_key: row.stat_key,
        }));
        expect(
          v14.prepare("SELECT bytes FROM snapshot_committed_bytes WHERE id = 1").get(),
        ).toEqual({ bytes: 8 });

        expect(
          v14
            .prepare(
              "SELECT session_id, file_path, anchor, line_id, canon_hash, served_snapshot_hash, " +
                "served_line_number, updated_at, retired_at FROM served_leases",
            )
            .get(),
        ).toEqual({
          session_id: SESSION,
          file_path: file,
          anchor: ANCHORS[0],
          line_id: LINE_IDS[0],
          canon_hash: seeded.canonHashes[0],
          served_snapshot_hash: seeded.snapshotHash,
          served_line_number: 1,
          updated_at: seeded.now,
          retired_at: null,
        });

        expect(
          v14
            .prepare(
              "SELECT path, session_id, content, bom, ending, hashes, result_content, " +
                "effective_ending, pre_image_mixed, snapshot_hash, transaction_id, updated_at " +
                "FROM file_undo",
            )
            .get(),
        ).toEqual({
          path: file,
          session_id: SESSION,
          content: CONTENT,
          bom: "",
          ending: "\n",
          hashes: JSON.stringify(ANCHORS),
          result_content: "edited",
          effective_ending: "\n",
          pre_image_mixed: 0,
          snapshot_hash: seeded.snapshotHash,
          transaction_id: null,
          updated_at: seeded.now,
        });

        expect(
          v14
            .prepare(
              "SELECT session_id, file_path, hashes, reported, retired, canons, cards, " +
                "outline_folds, mirror_mode, mirror_snapshot_id, mirror_snapshot_hash, " +
                "updated_at FROM served_session_meta",
            )
            .get(),
        ).toEqual({
          session_id: SESSION,
          file_path: file,
          hashes: null,
          reported: JSON.stringify([ANCHORS[0]]),
          retired: null,
          canons: JSON.stringify(seeded.canonHashes),
          cards: JSON.stringify([2]),
          outline_folds: JSON.stringify([1]),
          mirror_mode: "dense",
          mirror_snapshot_id: seeded.snapshotId,
          mirror_snapshot_hash: seeded.snapshotHash,
          updated_at: seeded.now,
        });
      } finally {
        v14.close();
      }

      expect(readFileSync(v13Path(home)).equals(sourceBefore)).toBe(true);
      const source = new DatabaseSync(v13Path(home), { readOnly: true });
      try {
        expect(metaVersion(source)).toBe("13");
        expect(tableNames(source)).toContain("line_lineage");
        expect(columnNames(source, "file_snapshots")).not.toContain("lineage");
      } finally {
        source.close();
      }

      const reopened = (await loadHashStore()) as InternalHashStore;
      expect(reopened.lineageFor(file, seeded.snapshotHash)).toHaveLength(3);
      shutdownHashStore();

      const after = new DatabaseSync(hashStorePath());
      try {
        expect(metaVersion(after)).toBe("16");
        expect(tableNames(after)).not.toContain("line_lineage");
        expect(indexNames(after)).toContain("idx_snapshots_path_stat");
        const snapshotRows = after
          .prepare(
            "SELECT snapshot_id, path, snapshot_hash, line_count, lineage, stat_key " +
              "FROM file_snapshots ORDER BY snapshot_id",
          )
          .all() as {
          snapshot_id: number;
          path: string;
          snapshot_hash: string;
          line_count: number;
          lineage: Uint8Array;
          stat_key: string | null;
        }[];
        expect(snapshotRows[0]!.lineage).toEqual(firstLineage);
        expect(
          snapshotRows.map((row) => ({
            snapshot_id: row.snapshot_id,
            path: row.path,
            snapshot_hash: row.snapshot_hash,
            line_count: row.line_count,
            stat_key: row.stat_key,
          })),
        ).toEqual(firstSnapshots);
        expect(
          (after.prepare("SELECT COUNT(*) AS n FROM file_undo").get() as { n: number }).n,
        ).toBe(1);
        expect(
          (after.prepare("SELECT COUNT(*) AS n FROM served_leases").get() as { n: number }).n,
        ).toBe(1);
        expect(
          (after.prepare("SELECT COUNT(*) AS n FROM served_session_meta").get() as { n: number }).n,
        ).toBe(1);
      } finally {
        after.close();
      }
    });
  });
});

function expectedDecodedLineage(blob: Uint8Array, seeded: SeededV13): void {
  const decoded = decodeSnapshotLineage(blob);
  const lines = splitLines(seeded.content);
  expect(decoded).toEqual(
    lines.map((line, index) => ({
      lineNumber: index + 1,
      lineId: seeded.lineIds[index]!,
      canonHash: canonDigestU32(line),
      rawHash: seeded.rawHashes[index] === null ? null : rawDigestU32(line),
      anchor: seeded.anchors[index]!,
    })),
  );
  expect(seeded.canonHashes).toEqual(lines.map((line) => canonDigest(line)));
}

describe("store v14 — corrupt v13 digests fail closed", () => {
  interface CorruptCase {
    name: string;
    corrupt: (db: DatabaseSync, seeded: SeededV13) => void;
    expected: RegExp;
  }

  const cases: CorruptCase[] = [
    {
      name: "canon_hash not-a-number",
      corrupt: (db, seeded) => {
        db.prepare(
          "UPDATE line_lineage SET canon_hash = 'not-a-number' " +
            "WHERE snapshot_id = ? AND line_number = 1",
        ).run(seeded.snapshotId);
      },
      expected: /invalid canon_hash not-a-number at line 1/,
    },
    {
      name: "canon_hash above uint32",
      corrupt: (db, seeded) => {
        db.prepare(
          "UPDATE line_lineage SET canon_hash = '4294967296' " +
            "WHERE snapshot_id = ? AND line_number = 1",
        ).run(seeded.snapshotId);
      },
      expected: /invalid canon_hash 4294967296 at line 1/,
    },
    {
      name: "canon_hash with leading zero",
      corrupt: (db, seeded) => {
        db.prepare(
          "UPDATE line_lineage SET canon_hash = '01' " +
            "WHERE snapshot_id = ? AND line_number = 1",
        ).run(seeded.snapshotId);
      },
      expected: /invalid canon_hash 01 at line 1/,
    },
    {
      name: "canon_hash negative",
      corrupt: (db, seeded) => {
        db.prepare(
          "UPDATE line_lineage SET canon_hash = '-1' " +
            "WHERE snapshot_id = ? AND line_number = 1",
        ).run(seeded.snapshotId);
      },
      expected: /invalid canon_hash -1 at line 1/,
    },
    {
      name: "canon_hash non-string blob",
      corrupt: (db, seeded) => {
        db.prepare(
          "UPDATE line_lineage SET canon_hash = zeroblob(2) " +
            "WHERE snapshot_id = ? AND line_number = 1",
        ).run(seeded.snapshotId);
      },
      expected: /invalid canon_hash .* at line 1/,
    },
    {
      name: "raw_hash not-a-number",
      corrupt: (db, seeded) => {
        db.prepare(
          "UPDATE line_lineage SET raw_hash = 'not-a-number' " +
            "WHERE snapshot_id = ? AND line_number = 2",
        ).run(seeded.snapshotId);
      },
      expected: /invalid raw_hash not-a-number at line 2/,
    },
    {
      name: "raw_hash above uint32",
      corrupt: (db, seeded) => {
        db.prepare(
          "UPDATE line_lineage SET raw_hash = '4294967296' " +
            "WHERE snapshot_id = ? AND line_number = 2",
        ).run(seeded.snapshotId);
      },
      expected: /invalid raw_hash 4294967296 at line 2/,
    },
    {
      name: "line_id non-integer text",
      corrupt: (db, seeded) => {
        db.prepare(
          "UPDATE line_lineage SET line_id = 'abc' " + "WHERE snapshot_id = ? AND line_number = 1",
        ).run(seeded.snapshotId);
      },
      expected: /invalid line_id abc at line 1/,
    },
    {
      name: "line_number out of order",
      corrupt: (db, seeded) => {
        db.prepare(
          "UPDATE line_lineage SET line_number = 9 " + "WHERE snapshot_id = ? AND line_number = 2",
        ).run(seeded.snapshotId);
      },
      expected: /line_number 3 at expected 2/,
    },
    {
      name: "anchor malformed",
      corrupt: (db, seeded) => {
        db.prepare(
          "UPDATE line_lineage SET anchor = 'ab-1' " + "WHERE snapshot_id = ? AND line_number = 1",
        ).run(seeded.snapshotId);
      },
      expected: /invalid anchor ab-1 at line 1/,
    },
    {
      name: "row count mismatch",
      corrupt: (db, seeded) => {
        db.prepare("DELETE FROM line_lineage WHERE snapshot_id = ? AND line_number = 3").run(
          seeded.snapshotId,
        );
      },
      expected: /2 rows for line_count 3/,
    },
    {
      name: "line_count negative",
      corrupt: (db, seeded) => {
        db.prepare("UPDATE file_snapshots SET line_count = -1 WHERE snapshot_id = ?").run(
          seeded.snapshotId,
        );
      },
      expected: /invalid line_count -1/,
    },
  ];

  for (const testCase of cases) {
    it(`rolls back the legacy schema and data on ${testCase.name}`, async () => {
      await withTempDir(async (dir) => {
        const dbPath = join(dir, "hash-store-v13.sqlite");
        const seeded = seedV13Store(dbPath, { path: "/legacy.ts" });
        const corrupt = new DatabaseSync(dbPath, { defensive: false } as never);
        try {
          testCase.corrupt(corrupt, seeded);
        } finally {
          corrupt.close();
        }
        const before = inspectLegacyDatabase(dbPath);

        const db = new DatabaseSync(dbPath, { defensive: false } as never);
        let failure: unknown;
        try {
          migrateLineageToPackedColumns(db);
        } catch (error) {
          failure = error;
        } finally {
          db.close();
        }

        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).toMatch(/corrupt legacy snapshot lineage/);
        expect((failure as Error).message).toMatch(testCase.expected);

        const after = inspectLegacyDatabase(dbPath);
        expect(after.tables).toContain("line_lineage");
        expect(after.snapshotColumns).not.toContain("lineage");
        expect(after.snapshotColumns).not.toContain("stat_key");
        expect(after.indexes).not.toContain("idx_snapshots_path_stat");
        expect(after.version).toBe("13");
        expect(after.lineageRows).toEqual(before.lineageRows);
        expect(after.snapshots).toEqual(before.snapshots);
        expect(after.tables).toEqual(before.tables);
        expect(after.snapshotColumns).toEqual(before.snapshotColumns);
      });
    });
  }

  it("quarantines and rebuilds the adopted v14 generation empty while keeping the corrupt v13 source", async () => {
    await withTempHome(async (home) => {
      const file = join(home, "corrupt.ts");
      await writeFile(file, CONTENT, "utf-8");
      const seeded = seedV13Store(v13Path(home), { path: file });
      const corrupt = new DatabaseSync(v13Path(home), { defensive: false } as never);
      try {
        corrupt
          .prepare(
            "UPDATE line_lineage SET canon_hash = 'not-a-number' " +
              "WHERE snapshot_id = ? AND line_number = 1",
          )
          .run(seeded.snapshotId);
      } finally {
        corrupt.close();
      }
      const sourceBefore = readFileSync(v13Path(home));

      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const store = (await loadHashStore()) as InternalHashStore;
        expect(store.getSnapshot(file, CONTENT)).toBeUndefined();
        expect(store.latestLineageFor(file)).toBeUndefined();
        shutdownHashStore();
      } finally {
        errorSpy.mockRestore();
      }

      expect(existsSync(v13Path(home))).toBe(true);
      expect(readFileSync(v13Path(home)).equals(sourceBefore)).toBe(true);
      const entries = readdirSync(configHome(home));
      const quarantine = entries.filter(
        (name) =>
          name.startsWith(`${storeFileNameFor(HASH_STORE_VERSION)}.corrupt-`) &&
          storeFileNameVersion(name) === undefined,
      );
      expect(quarantine.length).toBeGreaterThanOrEqual(1);

      const source = new DatabaseSync(v13Path(home), { readOnly: true });
      try {
        expect(metaVersion(source)).toBe("13");
        expect(tableNames(source)).toContain("line_lineage");
      } finally {
        source.close();
      }

      const active = new DatabaseSync(hashStorePath(), { readOnly: true });
      try {
        expect(metaVersion(active)).toBe("16");
        expect(tableNames(active)).not.toContain("line_lineage");
        expect(
          (active.prepare("SELECT COUNT(*) AS n FROM file_snapshots").get() as { n: number }).n,
        ).toBe(0);
        expect(
          active.prepare("SELECT bytes FROM snapshot_committed_bytes WHERE id = 1").get(),
        ).toEqual({ bytes: 0 });
      } finally {
        active.close();
      }
    });
  });
});

describe("store v14 — downgraded stamp replay", () => {
  it("re-migrates a stamp-13 v14 store without recreating line_lineage or touching data", async () => {
    await withTempHome(async (home) => {
      const file = join(home, "replay.ts");
      const contentA = CONTENT;
      const contentB = "alpha\nbravo\ncharlie\ndelta";
      await writeFile(file, contentB, "utf-8");
      const anchorsA = validAnchorsFor(contentA, "replay-a");
      const anchorsB = validAnchorsFor(contentB, "replay-b");

      const store = (await loadHashStore()) as InternalHashStore;
      store.commitSnapshot({ path: file, content: contentA, hashes: anchorsA });
      store.commitSnapshot({ path: file, content: contentB, hashes: anchorsB });
      shutdownHashStore();

      const capture = (): {
        version: string | undefined;
        tables: string[];
        snapshots: unknown[];
        lineageBytes: number;
        undoCount: number;
      } => {
        const db = new DatabaseSync(hashStorePath());
        try {
          return {
            version: metaVersion(db),
            tables: tableNames(db),
            snapshots: db
              .prepare(
                "SELECT snapshot_id, path, snapshot_hash, line_count, lineage, stat_key " +
                  "FROM file_snapshots ORDER BY snapshot_id",
              )
              .all(),
            lineageBytes: (
              db
                .prepare("SELECT COALESCE(SUM(length(lineage)), 0) AS bytes FROM file_snapshots")
                .get() as { bytes: number }
            ).bytes,
            undoCount: (db.prepare("SELECT COUNT(*) AS n FROM file_undo").get() as { n: number }).n,
          };
        } finally {
          db.close();
        }
      };

      const before = capture();
      expect(before.version).toBe("16");
      expect(before.tables).not.toContain("line_lineage");
      expect(before.lineageBytes).toBe(8 + 8);
      expect(before.snapshots).toHaveLength(2);

      const downgraded = new DatabaseSync(hashStorePath());
      try {
        downgraded.prepare("UPDATE meta SET value = '13' WHERE key = 'version'").run();
      } finally {
        downgraded.close();
      }

      const reopened = (await loadHashStore()) as InternalHashStore;
      expect(reopened.lineageFor(file, snapshotHashFor(contentA)).map((row) => row.anchor)).toEqual(
        anchorsA,
      );
      expect(reopened.lineageFor(file, snapshotHashFor(contentB)).map((row) => row.anchor)).toEqual(
        anchorsB,
      );
      shutdownHashStore();

      const after = capture();
      expect(after.version).toBe("16");
      expect(after.tables).not.toContain("line_lineage");
      expect(after.tables).toEqual(before.tables);
      expect(after.snapshots).toEqual(before.snapshots);
      expect(after.lineageBytes).toBe(before.lineageBytes);
      expect(after.undoCount).toBe(before.undoCount);
    });
  });
});
