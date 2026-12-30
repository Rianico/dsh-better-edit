import { describe, expect, it, vi, beforeAll } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile, stat, readdir } from "fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  loadHashStore,
  loadServedStore,
  shutdownHashStore,
  type HashStore,
  type InternalHashStore,
} from "../../src/hash-store.js";
import { loadServed, recordServed, recordServedTruncated } from "../../src/session-view.js";
import { snapshotHashFor } from "../../src/snapshot-store/lineage-store.js";
import { DomainError } from "../../src/domain-errors.js";
import { HASH_STORE_VERSION } from "../../src/constants.js";
import { initHasher, contentChecksum } from "../../src/hashline/hash-assign.js";
import { splitLines } from "../../src/utils.js";
import type { UndoEntry } from "../../src/undo-edit.js";
import { getWritableTempRoot } from "../support/fixtures.js";
import { hashStorePath } from "../../src/store-tenancy.js";
import { resolveSnapshotLineageBytes } from "../../src/snapshot-lineage.js";
import { packedLineageBlob } from "../support/packed-lineage.js";

const SESSION = "test-session";

/**
 * Per-table COUNT statements for the schema sweeps in this file. A table name is a SQL IDENTIFIER
 * (SQLite has no bind parameter for one), so every statement is a complete literal in this
 * allowlist and the callers select by key — no variable is ever interpolated into SQL.
 */
const COUNT_SQL = {
  snapshots: "SELECT COUNT(*) AS n FROM snapshots",
  undo: "SELECT COUNT(*) AS n FROM undo",
  served: "SELECT COUNT(*) AS n FROM served",
  file_undo: "SELECT COUNT(*) AS n FROM file_undo",
  file_snapshots: "SELECT COUNT(*) AS n FROM file_snapshots",
  line_id_counters: "SELECT COUNT(*) AS n FROM line_id_counters",
  served_leases: "SELECT COUNT(*) AS n FROM served_leases",
  served_session_meta: "SELECT COUNT(*) AS n FROM served_session_meta",
} as const;

type CountTable = keyof typeof COUNT_SQL;

/**
 * The released v6 `undo` column list. An open backfills the additive #171/#191 pair onto the
 * shell, so a "byte-identical v6 row" claim is made on exactly these columns.
 */
const V6_UNDO_SELECT = "SELECT path, content, bom, ending, hashes, result_content, updated_at";

/** The two undo-side tables that carry a `path` column. */
const COUNT_BY_PATH_SQL = {
  undo: COUNT_SQL.undo + " WHERE path = ?",
  file_undo: COUNT_SQL.file_undo + " WHERE path = ?",
} as const;

type CountByPathTable = keyof typeof COUNT_BY_PATH_SQL;

function countRows(db: DatabaseSync, table: CountTable): number {
  return (db.prepare(COUNT_SQL[table]).get() as { n: number }).n;
}

function countRowsByPath(db: DatabaseSync, table: CountByPathTable, path: string): number {
  return ((db.prepare(COUNT_BY_PATH_SQL[table]).get(path) as { n: number } | undefined)?.n ??
    0) as number;
}

function resolvedLineageLines(db: DatabaseSync, path: string): number {
  const rows = db
    .prepare("SELECT lineage, lineage_mode, line_count FROM file_snapshots WHERE path = ?")
    .all(path) as { lineage: Uint8Array | null; lineage_mode: string | null; line_count: number }[];
  let total = 0;
  for (const row of rows) {
    const bytes = resolveSnapshotLineageBytes(db, row.lineage_mode, row.lineage, row.line_count);
    if (bytes !== null) total += bytes.byteLength / 16;
  }
  return total;
}
let tmpHome: string;
beforeAll(async () => {
  await initHasher();
});

async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
  tmpHome = await mkdtemp(join(await getWritableTempRoot(), "pi-hashline-hashstore-test-"));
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

function sqlitePath(_home: string): string {
  return hashStorePath();
}

async function put(
  store: HashStore,
  path: string,
  content: string,
  hashes: string[],
): Promise<void> {
  store.upsertSnapshot(path, contentChecksum(content), splitLines(content).length, hashes, content);
}

describe("hash-store — loadHashStore", () => {
  it("opens a fresh sqlite database when none exists", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      expect(existsSync(sqlitePath(home))).toBe(true);
      expect(store.getSnapshot("/none.ts", "x\n")).toBeUndefined();
    });
  });

  it("creates only the generation file, never the unversioned one", async () => {
    await withTempHome(async (home) => {
      await loadHashStore();
      const names = await readdir(configHome(home));
      expect(names).toContain(`hash-store-v${HASH_STORE_VERSION}.sqlite`);
      expect(names).not.toContain("hash-store.sqlite");
    });
  });

  it("creates the config directory", async () => {
    await withTempHome(async () => {
      await loadHashStore();
      const s = await stat(configHome(tmpHome));
      expect(s.isDirectory()).toBe(true);
    });
  });
});

describe("hash-store — concurrency (issue #10)", () => {
  it("preserves snapshots written by a separately-opened connection", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      await put(store, "/a.ts", "alpha\n", ["AABX"]);

      const second = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      const ins = second.prepare(
        "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, lineage) VALUES (?, ?, ?, ?, 1, ?)",
      );
      second.exec("BEGIN IMMEDIATE");
      ins.run(
        "/b.ts",
        snapshotHashFor("beta\n"),
        splitLines("beta\n").length,
        Date.now(),
        packedLineageBlob(["BBCX"], [1], [0], [null]),
      );
      second.exec("COMMIT");
      second.close();
      shutdownHashStore();
      const reloaded = await loadHashStore();
      expect(reloaded.getSnapshot("/a.ts", "alpha\n")).toEqual(["AABX"]);
      expect(reloaded.getSnapshot("/b.ts", "beta\n")).toEqual(["BBCX"]);
    });
  });

  it("a fresh reopen sees snapshots written by a prior session", async () => {
    await withTempHome(async () => {
      const a = await loadHashStore();
      await put(a, "/first.ts", "one\n", ["1111"]);
      shutdownHashStore();

      const b = await loadHashStore();
      await put(b, "/second.ts", "two\n", ["2222"]);
      shutdownHashStore();

      const c = await loadHashStore();
      expect(c.getSnapshot("/first.ts", "one\n")).toEqual(["1111"]);
      expect(c.getSnapshot("/second.ts", "two\n")).toEqual(["2222"]);
    });
  });
});

describe("hash-store — incremental writes (issue #8)", () => {
  it("upserting a new path does not alter an existing path's stored hashes", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const bigContent = "x\n".repeat(2000);
      const bigHashes = splitLines(bigContent).map((_, i) => i.toString(16).padStart(4, "0"));
      await put(store, "/big.ts", bigContent, bigHashes);
      const before = store.getSnapshot("/big.ts", bigContent);

      await put(store, "/other.ts", "y\n", ["YYZX"]);

      expect(store.getSnapshot("/big.ts", bigContent)).toEqual(before);
    });
  });
});

describe("hash-store — WAL checkpoint on shutdown", () => {
  it("truncates the WAL file after shutdownHashStore", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      await put(store, "/p.ts", "x\n", ["XYZW"]);

      const walPath = sqlitePath(home) + "-wal";
      expect(existsSync(walPath)).toBe(true);

      shutdownHashStore();

      expect(existsSync(walPath)).toBe(false);
    });
  });
});

describe("hash-store — corrupt database recovery", () => {
  it("rebuilds the store when the database file is corrupt", async () => {
    await withTempHome(async (home) => {
      await mkdir(configHome(home), { recursive: true });
      await writeFile(sqlitePath(home), "this is not a sqlite database", "utf-8");

      const store = await loadHashStore();
      expect(store.getSnapshot("/x.ts", "a\n")).toBeUndefined();

      store.upsertSnapshot("/x.ts", contentChecksum("a\n"), 1, ["AAAA"], "a\n");
      expect(store.getSnapshot("/x.ts", "a\n")).toEqual(["AAAA"]);
    });
  });

  it("quarantines the corrupt file instead of deleting it", async () => {
    await withTempHome(async (home) => {
      await mkdir(configHome(home), { recursive: true });
      await writeFile(sqlitePath(home), "garbage bytes", "utf-8");

      await loadHashStore();

      const entries = await readdir(configHome(home));
      expect(entries.some((name) => name.includes(".corrupt-"))).toBe(true);
      expect(existsSync(sqlitePath(home))).toBe(true);
    });
  });

  it("keeps working when the store is healthy", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      store.upsertSnapshot("/p.ts", contentChecksum("b\n"), 1, ["BBBB"], "b\n");
      expect(store.getSnapshot("/p.ts", "b\n")).toEqual(["BBBB"]);
      const entries = await readdir(configHome(home));
      expect(entries.some((name) => name.includes(".corrupt-"))).toBe(false);
    });
  });
});

describe("hash-store — schema versioning", () => {
  it("writes the current version on first open", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      await put(store, "/p.ts", "x\n", ["XYZW"]);
      shutdownHashStore();

      const db = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      const row = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
        | { value?: string }
        | undefined;
      db.close();

      expect(row?.value).toBe(String(HASH_STORE_VERSION));
    });
  });

  it("creates the v14 tables, indices and packed lineage columns on a fresh store", async () => {
    await withTempHome(async (home) => {
      await loadHashStore();
      shutdownHashStore();

      const db = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
        name: string;
      }[];
      const tableNames = tables.map((table) => table.name);
      for (const expected of [
        "file_snapshots",
        "line_id_counters",
        "file_undo",
        "served_leases",
        "snapshot_committed_bytes",
      ]) {
        expect(tableNames).toContain(expected);
      }
      expect(tableNames).not.toContain("line_lineage");

      const snapshotColumns = db.prepare("PRAGMA table_info(file_snapshots)").all() as {
        name: string;
        type: string;
      }[];
      expect(snapshotColumns.find((column) => column.name === "lineage")?.type).toBe("BLOB");
      expect(snapshotColumns.find((column) => column.name === "stat_key")?.type).toBe("TEXT");

      const insertSnapshot = (): unknown =>
        db
          .prepare(
            "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at) " +
              "VALUES (?, ?, ?, ?)",
          )
          .run("/p.ts", "h1", 1, 1);
      insertSnapshot();
      expect(insertSnapshot).toThrow();
      db.prepare(
        "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at) " +
          "VALUES (?, ?, ?, ?)",
      ).run("/p.ts", "h2", 1, 3);

      const parent = db
        .prepare(
          "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, lineage) " +
            "VALUES (?, ?, ?, ?, ?)",
        )
        .run("/q.ts", "hp", 2, 4, packedLineageBlob(["AAAA", "AAAB"], [1, 2], [0, 0], null)) as {
        lastInsertRowid: number | bigint;
      };
      const parentId = Number(parent.lastInsertRowid);
      const stored = db
        .prepare("SELECT length(lineage) AS bytes FROM file_snapshots WHERE snapshot_id = ?")
        .get(parentId) as { bytes: number };
      expect(stored.bytes).toBe(2 * 16);
      db.prepare("DELETE FROM file_snapshots WHERE snapshot_id = ?").run(parentId);
      const orphans = db
        .prepare("SELECT COUNT(*) AS n FROM file_snapshots WHERE snapshot_id = ?")
        .get(parentId) as { n: number };
      expect(orphans.n).toBe(0);

      const indices = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as {
        name: string;
      }[];
      const indexNames = indices.map((index) => index.name);
      for (const expected of [
        "idx_snapshots_created",
        "idx_snapshots_path_stat",
        "idx_leases_line",
        "idx_leases_line_num",
        "idx_leases_file_retired",
        "idx_leases_file_snapshot",
        "idx_leases_session_anchor",
      ]) {
        expect(indexNames).toContain(expected);
      }
      expect(indexNames).not.toContain("idx_lineage_snapshot_line_id");
      const triggers = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
        .all() as {
        name: string;
      }[];
      const triggerNames = triggers.map((trigger) => trigger.name);
      for (const expected of [
        "trg_snapshot_committed_bytes_insert",
        "trg_snapshot_committed_bytes_delete",
        "trg_snapshot_committed_bytes_update",
      ]) {
        expect(triggerNames).toContain(expected);
      }
      const covering = (
        db.prepare("PRAGMA index_info('idx_leases_file_snapshot')").all() as { name: string }[]
      ).map((column) => column.name);
      expect(covering).toEqual(["file_path", "served_snapshot_hash", "retired_at", "updated_at"]);
      db.close();
    });
  });

  it("keeps the v6 shells complete with cards on a fresh store", async () => {
    await withTempHome(async (home) => {
      await loadHashStore();
      shutdownHashStore();

      const db = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      const columns = (table: string): string[] =>
        (db.prepare("SELECT name FROM pragma_table_info(?)").all(table) as { name: string }[]).map(
          (column) => column.name,
        );
      expect(columns("snapshots")).toEqual([
        "path",
        "checksum",
        "line_count",
        "hashes",
        "updated_at",
      ]);
      expect(columns("undo")).toEqual([
        "path",
        "content",
        "bom",
        "ending",
        "hashes",
        "result_content",
        "effective_ending",
        "pre_image_mixed",
        "migrated_from",
        "migrated_from_bom",
        "updated_at",
      ]);
      expect(columns("served")).toEqual([
        "session_id",
        "path",
        "hashes",
        "reported",
        "retired",
        "canons",
        "cards",
        "updated_at",
      ]);
      db.close();
    });
  });

  function insertV6Undo(
    home: string,
    path: string,
    entry: {
      content: string;
      bom: string;
      ending: string;
      hashes: string[];
      resultContent: string;
    },
  ): void {
    const db = new DatabaseSync(sqlitePath(home));
    db.prepare(
      "INSERT OR REPLACE INTO undo (path, content, bom, ending, hashes, result_content, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      path,
      entry.content,
      entry.bom,
      entry.ending,
      JSON.stringify(entry.hashes),
      entry.resultContent,
      Date.now(),
    );
    db.close();
  }

  it("replays the v6 statement set against a v7-created store", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      await put(store, "/p.ts", "x\n", ["XYZW"]);
      shutdownHashStore();

      const db = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      const now = Date.now();
      db.prepare(
        "INSERT INTO snapshots (path, checksum, line_count, hashes, updated_at) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT(path) DO UPDATE SET checksum = excluded.checksum, line_count = excluded.line_count, " +
          "hashes = excluded.hashes, updated_at = excluded.updated_at",
      ).run("/v.ts", "ck", 2, JSON.stringify(["AAAA", "BBBB"]), now);
      db.prepare(
        "INSERT INTO undo (path, content, bom, ending, hashes, result_content, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(path) DO UPDATE SET content = excluded.content, bom = excluded.bom, ending = excluded.ending, " +
          "hashes = excluded.hashes, result_content = excluded.result_content, updated_at = excluded.updated_at",
      ).run("/v2.ts", "c", "", "\n", JSON.stringify(["DDDD"]), "r", now);
      db.prepare(
        "INSERT INTO served (session_id, path, hashes, updated_at) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT(session_id, path) DO UPDATE SET hashes = excluded.hashes, updated_at = excluded.updated_at",
      ).run("sessionB", "/v.ts", JSON.stringify(["CCCC"]), now);

      const vSnap = db
        .prepare("SELECT hashes FROM snapshots WHERE path = ? AND checksum = ? AND line_count = ?")
        .get("/v.ts", "ck", 2) as { hashes: string };
      expect(JSON.parse(vSnap.hashes)).toEqual(["AAAA", "BBBB"]);
      const vUndo = db.prepare("SELECT hashes FROM undo WHERE path = ?").get("/v2.ts") as {
        hashes: string;
      };
      expect(JSON.parse(vUndo.hashes)).toEqual(["DDDD"]);
      const vServed = db
        .prepare(
          "SELECT hashes, reported, retired, canons, cards FROM served WHERE session_id = ? AND path = ?",
        )
        .get("sessionB", "/v.ts") as {
        hashes: string;
        reported: null;
        retired: null;
        canons: null;
        cards: null;
      };
      expect(JSON.parse(vServed.hashes)).toEqual(["CCCC"]);
      expect(vServed).toMatchObject({
        reported: null,
        retired: null,
        canons: null,
        cards: null,
      });

      db.prepare("DELETE FROM snapshots WHERE path = ?").run("/v.ts");
      db.prepare("DELETE FROM undo WHERE path = ?").run("/v2.ts");
      db.prepare("DELETE FROM served WHERE session_id = ?").run("sessionB");
      db.prepare("DELETE FROM served WHERE path = ?").run("/v.ts");
      expect((db.prepare("SELECT COUNT(*) AS n FROM snapshots").get() as { n: number }).n).toBe(0);
      expect((db.prepare("SELECT COUNT(*) AS n FROM undo").get() as { n: number }).n).toBe(0);
      expect((db.prepare("SELECT COUNT(*) AS n FROM served").get() as { n: number }).n).toBe(0);
      db.close();

      const reopened = await loadHashStore();
      expect(reopened.getSnapshot("/p.ts", "x\n")).toEqual(["XYZW"]);
      expect(reopened.getUndo("/v2.ts", SESSION)).toBeUndefined();
      shutdownHashStore();
    });
  });

  it("keeps every v6 row byte-identical through a v7 open and a v6 write cycle", async () => {
    await withTempHome(async (home) => {
      const rawConn = (): DatabaseSync =>
        new DatabaseSync(sqlitePath(home), { defensive: false } as any);
      const readAll = (): { snapshots: unknown[]; undo: unknown[]; served: unknown[] } => {
        const db = rawConn();
        const rows = {
          snapshots: db.prepare("SELECT * FROM snapshots ORDER BY path").all(),
          undo: db.prepare(`${V6_UNDO_SELECT} FROM undo ORDER BY path`).all(),
          served: db.prepare("SELECT * FROM served ORDER BY session_id, path").all(),
        };
        db.close();
        return rows;
      };
      await mkdir(configHome(home), { recursive: true });
      const now = Date.now();
      const fixture = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      fixture.exec(
        "CREATE TABLE snapshots (" +
          "path TEXT PRIMARY KEY, " +
          "checksum TEXT NOT NULL, " +
          "line_count INTEGER NOT NULL, " +
          "hashes TEXT NOT NULL, " +
          "updated_at INTEGER NOT NULL" +
          ")",
      );
      fixture.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      fixture.exec(
        "CREATE TABLE undo (" +
          "path TEXT PRIMARY KEY, " +
          "content TEXT NOT NULL, " +
          "bom TEXT NOT NULL, " +
          "ending TEXT NOT NULL, " +
          "hashes TEXT NOT NULL, " +
          "result_content TEXT NOT NULL, " +
          "updated_at INTEGER NOT NULL" +
          ")",
      );
      fixture.exec(
        "CREATE TABLE served (" +
          "session_id TEXT NOT NULL, " +
          "path TEXT NOT NULL, " +
          "hashes TEXT NOT NULL, " +
          "reported TEXT, " +
          "retired TEXT, " +
          "canons TEXT, " +
          "snapshotId TEXT, " +
          "cards TEXT, " +
          "updated_at INTEGER NOT NULL, " +
          "PRIMARY KEY (session_id, path)" +
          ")",
      );
      fixture.prepare("INSERT INTO meta (key, value) VALUES ('version', '6')").run();
      fixture
        .prepare(
          "INSERT INTO snapshots (path, checksum, line_count, hashes, updated_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run("/p.ts", "ck", 1, JSON.stringify(["XYZW"]), now);
      fixture
        .prepare(
          "INSERT INTO undo (path, content, bom, ending, hashes, result_content, updated_at) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run("/u.ts", "old", "", "\n", JSON.stringify(["UVWX"]), "new", now);
      fixture
        .prepare(
          "INSERT INTO served (session_id, path, hashes, reported, retired, canons, snapshotId, cards, updated_at) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          "sessionA",
          "/p.ts",
          JSON.stringify(["XYZW"]),
          null,
          null,
          null,
          null,
          JSON.stringify(["C1"]),
          now,
        );
      const before = {
        snapshots: fixture.prepare("SELECT * FROM snapshots ORDER BY path").all(),
        undo: fixture.prepare(`${V6_UNDO_SELECT} FROM undo ORDER BY path`).all(),
        served: fixture.prepare("SELECT * FROM served ORDER BY session_id, path").all(),
      };
      fixture.close();

      await loadHashStore();
      shutdownHashStore();

      expect(before.snapshots.length).toBeGreaterThan(0);
      expect(readAll()).toEqual(before);

      const db = rawConn();
      db.prepare(
        "INSERT INTO snapshots (path, checksum, line_count, hashes, updated_at) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT(path) DO UPDATE SET checksum = excluded.checksum, line_count = excluded.line_count, " +
          "hashes = excluded.hashes, updated_at = excluded.updated_at",
      ).run("/v.ts", "ck", 2, JSON.stringify(["AAAA"]), Date.now());
      db.prepare(
        "INSERT INTO undo (path, content, bom, ending, hashes, result_content, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(path) DO UPDATE SET content = excluded.content, bom = excluded.bom, ending = excluded.ending, " +
          "hashes = excluded.hashes, result_content = excluded.result_content, updated_at = excluded.updated_at",
      ).run("/v2.ts", "c", "", "\n", JSON.stringify(["DDDD"]), "r", Date.now());
      db.prepare(
        "INSERT INTO served (session_id, path, hashes, updated_at) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT(session_id, path) DO UPDATE SET hashes = excluded.hashes, updated_at = excluded.updated_at",
      ).run("sessionB", "/v.ts", JSON.stringify(["CCCC"]), Date.now());
      const cycleServed = db
        .prepare("SELECT hashes FROM served WHERE session_id = ? AND path = ?")
        .get("sessionB", "/v.ts") as { hashes: string };
      expect(JSON.parse(cycleServed.hashes)).toEqual(["CCCC"]);
      db.prepare("DELETE FROM snapshots WHERE path = ?").run("/v.ts");
      db.prepare("DELETE FROM undo WHERE path = ?").run("/v2.ts");
      db.prepare("DELETE FROM served WHERE session_id = ?").run("sessionB");
      db.prepare("DELETE FROM served WHERE path = ?").run("/v.ts");
      db.close();

      const after = readAll();
      expect(after).toEqual(before);
    });
  });

  it("migrates a real v6 store forward with every row and shell column intact", async () => {
    await withTempHome(async (home) => {
      await mkdir(configHome(home), { recursive: true });
      const now = Date.now();
      const fixture = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      fixture.exec(
        "CREATE TABLE snapshots (" +
          "path TEXT PRIMARY KEY, " +
          "checksum TEXT NOT NULL, " +
          "line_count INTEGER NOT NULL, " +
          "hashes TEXT NOT NULL, " +
          "updated_at INTEGER NOT NULL" +
          ")",
      );
      fixture.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      fixture.exec(
        "CREATE TABLE undo (" +
          "path TEXT PRIMARY KEY, " +
          "content TEXT NOT NULL, " +
          "bom TEXT NOT NULL, " +
          "ending TEXT NOT NULL, " +
          "hashes TEXT NOT NULL, " +
          "result_content TEXT NOT NULL, " +
          "updated_at INTEGER NOT NULL" +
          ")",
      );
      fixture.exec(
        "CREATE TABLE served (" +
          "session_id TEXT NOT NULL, " +
          "path TEXT NOT NULL, " +
          "hashes TEXT NOT NULL, " +
          "reported TEXT, " +
          "retired TEXT, " +
          "canons TEXT, " +
          "snapshotId TEXT, " +
          "cards TEXT, " +
          "updated_at INTEGER NOT NULL, " +
          "PRIMARY KEY (session_id, path)" +
          ")",
      );
      fixture.prepare("INSERT INTO meta (key, value) VALUES ('version', '6')").run();
      fixture
        .prepare(
          "INSERT INTO snapshots (path, checksum, line_count, hashes, updated_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run("/p.ts", contentChecksum("x\n"), 1, JSON.stringify(["XYZW"]), now);
      fixture
        .prepare(
          "INSERT INTO undo (path, content, bom, ending, hashes, result_content, updated_at) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run("/u.ts", "old", "", "\n", JSON.stringify(["UVWX"]), "new", now);
      fixture
        .prepare(
          "INSERT INTO served (session_id, path, hashes, reported, retired, canons, snapshotId, cards, updated_at) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          "sessionA",
          "/p.ts",
          JSON.stringify(["XYZW"]),
          null,
          null,
          null,
          null,
          JSON.stringify(["C1"]),
          now,
        );
      const before = {
        snapshots: fixture.prepare("SELECT * FROM snapshots ORDER BY path").all(),
        undo: fixture.prepare(`${V6_UNDO_SELECT} FROM undo ORDER BY path`).all(),
        served: fixture.prepare("SELECT * FROM served ORDER BY session_id, path").all(),
      };
      fixture.close();

      await loadHashStore();
      shutdownHashStore();

      const check = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      expect(before.snapshots.length).toBeGreaterThan(0);
      expect(check.prepare("SELECT * FROM snapshots ORDER BY path").all()).toEqual(
        before.snapshots,
      );
      expect(check.prepare(`${V6_UNDO_SELECT} FROM undo ORDER BY path`).all()).toEqual(before.undo);
      expect(check.prepare("SELECT * FROM served ORDER BY session_id, path").all()).toEqual(
        before.served,
      );
      for (const table of [
        "file_snapshots",
        "line_id_counters",
        "file_undo",
        "served_leases",
        "served_session_meta",
      ]) {
        expect(countRows(check, table as CountTable)).toBe(0);
      }
      expect(
        (
          check
            .prepare(
              "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'line_lineage'",
            )
            .get() as { n: number }
        ).n,
      ).toBe(0);
      expect(
        check.prepare("SELECT bytes FROM snapshot_committed_bytes WHERE id = 1").get(),
      ).toEqual({ bytes: 0 });
      const servedCols = (
        check.prepare("PRAGMA table_info(served)").all() as { name: string }[]
      ).map((column) => column.name);
      expect(servedCols).toEqual([
        "session_id",
        "path",
        "hashes",
        "reported",
        "retired",
        "canons",
        "snapshotId",
        "cards",
        "updated_at",
      ]);
      const version = check.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
        | { value?: string }
        | undefined;
      check.close();
      expect(version?.value).toBe(String(HASH_STORE_VERSION));
    });
  });

  it("accepts the current stamp without a migration write and refuses the next one", async () => {
    await withTempHome(async (home) => {
      const CURRENT = HASH_STORE_VERSION;
      const store = await loadHashStore();
      await put(store, "/p.ts", "x\n", ["XYZW"]);
      insertV6Undo(home, "/u.ts", {
        content: "old",
        bom: "",
        ending: "\n",
        hashes: ["UVWX"],
        resultContent: "new",
      });
      (await loadServedStore()).upsertServed("sessionA", "/p.ts", JSON.stringify(["XYZW"]));
      shutdownHashStore();

      const rawConn = (): DatabaseSync =>
        new DatabaseSync(sqlitePath(home), { defensive: false } as any);
      const armTrigger = (): void => {
        const db = rawConn();
        db.exec(
          "CREATE TRIGGER block_version_write BEFORE UPDATE OF value ON meta " +
            "WHEN OLD.key = 'version' BEGIN SELECT RAISE(ABORT, 'blocked'); END;",
        );
        db.close();
      };
      const dropTrigger = (): void => {
        const db = rawConn();
        db.exec("DROP TRIGGER block_version_write");
        db.close();
      };

      armTrigger();
      const current = await loadHashStore();
      expect(current.getSnapshot("/p.ts", "x\n")).toEqual(["XYZW"]);
      shutdownHashStore();
      dropTrigger();

      const stampDb = rawConn();
      stampDb.prepare("UPDATE meta SET value = ? WHERE key = 'version'").run(String(CURRENT + 1));
      stampDb.close();

      const before = await readFile(sqlitePath(home));
      const failure = await loadHashStore().then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(DomainError);
      expect((failure as DomainError).code).toBe("E_STORE_NEWER_VERSION");
      const after = await readFile(sqlitePath(home));
      expect(after.equals(before)).toBe(true);

      const check = rawConn();
      const version = check.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
        | { value?: string }
        | undefined;
      expect(version?.value).toBe(String(CURRENT + 1));
      expect(countRows(check, "file_snapshots")).toBe(1);
      expect(countRows(check, "undo")).toBe(1);
      expect(countRows(check, "served_session_meta")).toBe(1);
      expect(countRows(check, "snapshots")).toBe(0);
      expect(countRows(check, "served")).toBe(0);
      check.close();

      const entries = await readdir(configHome(home));
      expect(entries.some((name) => name.includes(".corrupt-"))).toBe(false);
    });
  });

  it("survives a v6 downgrade: v6 rows intact, live v7 rows kept, shell served copied", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      await put(store, "/p.ts", "x\n", ["XYZW"]);
      insertV6Undo(home, "/u.ts", {
        content: "old",
        bom: "",
        ending: "\n",
        hashes: ["UVWX"],
        resultContent: "new",
      });
      (await loadServedStore()).upsertServed("sessionA", "/p.ts", JSON.stringify(["XYZW"]));
      shutdownHashStore();

      const rawConn = (): DatabaseSync =>
        new DatabaseSync(sqlitePath(home), { defensive: false } as any);
      const TABLE_SQL = {
        snapshots: "SELECT * FROM snapshots",
        undo: "SELECT * FROM undo",
        served: "SELECT * FROM served",
      } as const;
      const rowsOf = (table: keyof typeof TABLE_SQL): unknown[] => {
        const db = rawConn();
        const rows = db.prepare(TABLE_SQL[table]).all();
        db.close();
        return rows;
      };

      const stampDb = rawConn();
      stampDb.prepare("UPDATE meta SET value = '6' WHERE key = 'version'").run();
      stampDb
        .prepare("INSERT INTO served (session_id, path, hashes, updated_at) VALUES (?, ?, ?, ?)")
        .run("v6-session", "/v6.ts", JSON.stringify(["V6AX"]), Date.now());
      stampDb.close();

      const beforeSnapshots = rowsOf("snapshots");
      const beforeUndo = rowsOf("undo");
      const beforeServed = rowsOf("served");

      await loadHashStore();
      shutdownHashStore();

      const check = rawConn();
      expect(check.prepare("SELECT * FROM snapshots ORDER BY path").all()).toEqual(beforeSnapshots);
      expect(check.prepare("SELECT * FROM undo ORDER BY path").all()).toEqual(beforeUndo);
      expect(check.prepare("SELECT * FROM served ORDER BY session_id, path").all()).toEqual(
        beforeServed,
      );
      expect(countRows(check, "file_snapshots")).toBe(1);
      expect(countRows(check, "served_session_meta")).toBe(2);
      expect(countRows(check, "file_undo")).toBe(0);
      const version = check.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
        | { value?: string }
        | undefined;
      check.close();
      expect(version?.value).toBe(String(HASH_STORE_VERSION));
    });
  });

  it("keeps snapshots when the stored version matches", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      await put(store, "/p.ts", "x\n", ["XYZW"]);
      shutdownHashStore();

      const reloaded = await loadHashStore();
      expect(reloaded.getSnapshot("/p.ts", "x\n")).toEqual(["XYZW"]);
    });
  });

  it("refuses to open a store written by a newer version and writes nothing", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      await put(store, "/p.ts", "x\n", ["XYZW"]);
      insertV6Undo(home, "/u.ts", {
        content: "old",
        bom: "",
        ending: "\n",
        hashes: ["UVWX"],
        resultContent: "new",
      });
      const served = await loadServedStore();
      served.upsertServed("sessionA", "/p.ts", JSON.stringify(["XYZW"]));
      shutdownHashStore();

      const db = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      db.prepare("UPDATE meta SET value = '999' WHERE key = 'version'").run();
      db.close();

      const before = await readFile(sqlitePath(home));
      const failure = await loadHashStore().then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(DomainError);
      expect((failure as DomainError).code).toBe("E_STORE_NEWER_VERSION");
      expect(String((failure as Error).message)).toContain("[TO MODEL] [E_STORE_NEWER_VERSION]");
      await expect(loadHashStore()).rejects.toThrow("[TO MODEL] [E_STORE_NEWER_VERSION]");

      const after = await readFile(sqlitePath(home));
      expect(after.equals(before)).toBe(true);

      const check = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      const version = check.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
        | { value?: string }
        | undefined;
      expect(version?.value).toBe("999");
      expect(countRows(check, "file_snapshots")).toBe(1);
      expect(countRows(check, "undo")).toBe(1);
      expect(countRows(check, "served_session_meta")).toBe(1);
      const metaRow = check
        .prepare("SELECT hashes FROM served_session_meta WHERE session_id = ? AND file_path = ?")
        .get("sessionA", "/p.ts") as { hashes: string };
      expect(JSON.parse(metaRow.hashes)).toEqual(["XYZW"]);
      check.close();

      const entries = await readdir(configHome(home));
      expect(entries.some((name) => name.includes(".corrupt-"))).toBe(false);
    });
  });

  it("migrates an older store forward and preserves every row family", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      await put(store, "/p.ts", "x\n", ["XYZW"]);
      const { saveUndo } = await import("../../src/undo-edit.js");
      await saveUndo(
        "/u.ts",
        {
          content: "old",
          bom: "",
          originalEnding: "\n",
          hashes: ["UVWX"],
          resultContent: "new",
        },
        SESSION,
      );
      const served = await loadServedStore();
      served.upsertServed("sessionA", "/p.ts", JSON.stringify(["XYZW"]));
      shutdownHashStore();

      const db = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      db.prepare("UPDATE meta SET value = '5' WHERE key = 'version'").run();
      db.close();

      const reloaded = await loadHashStore();
      expect(reloaded.getSnapshot("/p.ts", "x\n")).toEqual(["XYZW"]);
      expect(reloaded.getUndo("/u.ts", SESSION)?.hashes).toEqual(["UVWX"]);
      expect((await loadServedStore()).getServed("sessionA", "/p.ts")).toEqual(["XYZW"]);
      shutdownHashStore();

      const check = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      const row = check.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
        | { value?: string }
        | undefined;
      check.close();
      expect(row?.value).toBe(String(HASH_STORE_VERSION));
    });
  });

  it("treats a repeated forward migration as a no-op and leaves a current store untouched", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      await put(store, "/p.ts", "x\n", ["XYZW"]);
      const { saveUndo } = await import("../../src/undo-edit.js");
      await saveUndo(
        "/u.ts",
        {
          content: "old",
          bom: "",
          originalEnding: "\n",
          hashes: ["UVWX"],
          resultContent: "new",
        },
        SESSION,
      );
      (await loadServedStore()).upsertServed("sessionA", "/p.ts", JSON.stringify(["XYZW"]));
      shutdownHashStore();

      const raw = (): DatabaseSync =>
        new DatabaseSync(sqlitePath(home), { defensive: false } as any);
      const stamp = (): string | undefined => {
        const db = raw();
        const row = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
          | { value?: string }
          | undefined;
        db.close();
        return row?.value;
      };
      const count = (table: CountTable): number => {
        const db = raw();
        const n = countRows(db, table);
        db.close();
        return n;
      };
      const armTrigger = (): void => {
        const db = raw();
        db.exec(
          "CREATE TRIGGER block_version_write BEFORE UPDATE OF value ON meta " +
            "WHEN OLD.key = 'version' BEGIN SELECT RAISE(ABORT, 'blocked'); END;",
        );
        db.close();
      };
      const dropTrigger = (): void => {
        const db = raw();
        db.exec("DROP TRIGGER block_version_write");
        db.close();
      };
      const readAll = async (): Promise<{ snapshots: number; undo: boolean; served: unknown }> => {
        const current = await loadHashStore();
        return {
          snapshots: current.latestLineageFor("/p.ts")?.length ?? 0,
          undo: current.getUndo("/u.ts", SESSION) !== undefined,
          served: (await loadServedStore()).getServed("sessionA", "/p.ts"),
        };
      };

      const stampDb = raw();
      stampDb.prepare("UPDATE meta SET value = '5' WHERE key = 'version'").run();
      stampDb.close();

      armTrigger();
      await expect(loadHashStore()).rejects.toThrow(/blocked/);
      expect(stamp()).toBe("5");
      expect(count("file_snapshots")).toBe(1);
      expect(count("file_undo")).toBe(1);
      expect(count("snapshots")).toBe(0);
      expect(count("undo")).toBe(0);
      const blockedServed = raw();
      const blockedRow = blockedServed
        .prepare("SELECT hashes FROM served_session_meta WHERE session_id = ? AND file_path = ?")
        .get("sessionA", "/p.ts") as { hashes: string };
      blockedServed.close();
      expect(JSON.parse(blockedRow.hashes)).toEqual(["XYZW"]);
      const blockedEntries = await readdir(configHome(home));
      expect(blockedEntries.some((name) => name.includes(".corrupt-"))).toBe(false);

      dropTrigger();
      await loadHashStore();
      expect(await readAll()).toEqual({ snapshots: 1, undo: true, served: ["XYZW"] });
      shutdownHashStore();
      expect(stamp()).toBe(String(HASH_STORE_VERSION));

      armTrigger();
      const current = await loadHashStore();
      expect(current.getSnapshot("/p.ts", "x\n")).toEqual(["XYZW"]);
      shutdownHashStore();
      dropTrigger();

      const beforeBytes = await readFile(sqlitePath(home));
      await loadHashStore();
      shutdownHashStore();
      const afterBytes = await readFile(sqlitePath(home));
      expect(afterBytes.equals(beforeBytes)).toBe(true);
    });
  });

  it("treats a non-integer version stamp as unknown and migrates forward", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      await put(store, "/p.ts", "x\n", ["XYZW"]);
      shutdownHashStore();

      const db = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      db.prepare("UPDATE meta SET value = 'abc' WHERE key = 'version'").run();
      db.close();

      const reloaded = await loadHashStore();
      expect(reloaded.getSnapshot("/p.ts", "x\n")).toEqual(["XYZW"]);
      shutdownHashStore();

      const check = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      const row = check.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
        | { value?: string }
        | undefined;
      check.close();
      expect(row?.value).toBe(String(HASH_STORE_VERSION));
    });
  });

  it("keeps snapshots from a pre-versioning database and writes the version", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      await put(store, "/p.ts", "x\n", ["XYZW"]);
      shutdownHashStore();

      const db = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      db.exec("DROP TABLE meta");
      db.close();

      const reloaded = await loadHashStore();
      expect(reloaded.getSnapshot("/p.ts", "x\n")).toEqual(["XYZW"]);

      const check = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      const row = check.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
        | { value?: string }
        | undefined;
      check.close();
      expect(row?.value).toBe(String(HASH_STORE_VERSION));
    });
  });
});

describe("hash-store — pre-retired upgrade preserves rows", () => {
  it("adds the retired column without wiping snapshots or undo", async () => {
    await withTempHome(async (home) => {
      await mkdir(configHome(home), { recursive: true });
      const now = Date.now();
      const fixture = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      fixture.exec(
        "CREATE TABLE snapshots (" +
          "path TEXT PRIMARY KEY, " +
          "checksum TEXT NOT NULL, " +
          "line_count INTEGER NOT NULL, " +
          "hashes TEXT NOT NULL, " +
          "updated_at INTEGER NOT NULL" +
          ")",
      );
      fixture.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      fixture.exec(
        "CREATE TABLE undo (" +
          "path TEXT PRIMARY KEY, " +
          "content TEXT NOT NULL, " +
          "bom TEXT NOT NULL, " +
          "ending TEXT NOT NULL, " +
          "hashes TEXT NOT NULL, " +
          "result_content TEXT NOT NULL, " +
          "updated_at INTEGER NOT NULL" +
          ")",
      );
      fixture.exec(
        "CREATE TABLE served (" +
          "session_id TEXT NOT NULL, " +
          "path TEXT NOT NULL, " +
          "hashes TEXT NOT NULL, " +
          "reported TEXT, " +
          "canons TEXT, " +
          "snapshotId TEXT, " +
          "cards TEXT, " +
          "updated_at INTEGER NOT NULL, " +
          "PRIMARY KEY (session_id, path)" +
          ")",
      );
      fixture.prepare("INSERT INTO meta (key, value) VALUES ('version', '6')").run();
      fixture
        .prepare(
          "INSERT INTO snapshots (path, checksum, line_count, hashes, updated_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run("/p.ts", "ck", 1, JSON.stringify(["XYZW"]), now);
      fixture
        .prepare(
          "INSERT INTO undo (path, content, bom, ending, hashes, result_content, updated_at) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run("/u.ts", "old", "", "\n", JSON.stringify(["UVWX"]), "new", now);
      fixture
        .prepare(
          "INSERT INTO served (session_id, path, hashes, reported, canons, snapshotId, cards, updated_at) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run("sessionA", "/p.ts", JSON.stringify(["XYZW"]), null, null, null, null, now);
      const beforeSnapshots = fixture.prepare("SELECT * FROM snapshots ORDER BY path").all();
      const beforeUndo = fixture.prepare(`${V6_UNDO_SELECT} FROM undo ORDER BY path`).all();
      fixture.close();

      await loadHashStore();
      const served = await loadServedStore();
      served.upsertServed("sessionB", "/q.ts", JSON.stringify(["AAAA"]));
      expect(served.getServed("sessionB", "/q.ts")).toEqual(["AAAA"]);
      expect(served.getServed("sessionA", "/p.ts")).toEqual([]);
      shutdownHashStore();

      const check = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      const cols = (check.prepare("PRAGMA table_info(served)").all() as { name: string }[]).map(
        (column) => column.name,
      );
      expect(cols).toContain("retired");
      expect(beforeSnapshots.length).toBeGreaterThan(0);
      expect(beforeUndo.length).toBeGreaterThan(0);
      expect(check.prepare("SELECT * FROM snapshots ORDER BY path").all()).toEqual(beforeSnapshots);
      expect(check.prepare(`${V6_UNDO_SELECT} FROM undo ORDER BY path`).all()).toEqual(beforeUndo);
      check.close();
    });
  });
});

describe("hash-store — v7 snapshot materialization", () => {
  it("(a) lineage present, legacy absent returns lineage anchors", async () => {
    await withTempHome(async () => {
      const internal = (await loadHashStore()) as unknown as InternalHashStore;
      internal.commitSnapshot({
        path: "/a.ts",
        content: "alpha\nbeta\n",
        hashes: ["AAaX", "AAbX"],
      });
      expect(internal.getSnapshot("/a.ts", "alpha\nbeta\n")).toEqual(["AAaX", "AAbX"]);
    });
  });

  it("(b) legacy row present, no lineage returns legacy anchors", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      await put(store, "/b.ts", "x\n", ["XYZW"]);
      expect(store.getSnapshot("/b.ts", "x\n")).toEqual(["XYZW"]);
    });
  });

  it("(c) neither returns undefined", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      expect(store.getSnapshot("/nope.ts", "x\n")).toBeUndefined();
    });
  });

  it("(d-i) no-context serve of a legacy-only row grants no lease", async () => {
    await withTempHome(async () => {
      const internal = (await loadHashStore()) as unknown as InternalHashStore;
      await put(internal, "/d.ts", "x\n", ["XYZW"]);
      expect(internal.getSnapshot("/d.ts", "x\n")).toEqual(["XYZW"]);
      await recordServed("cp3-sess", "/d.ts", [{ position: 0, hash: "XYZW" }], 1);
      expect(internal.leaseFor("cp3-sess", "/d.ts", "XYZW")).toBeUndefined();
    });
  });

  it("(d-ii) content-present serve of a legacy-only row materializes lineage and grants", async () => {
    await withTempHome(async () => {
      const internal = (await loadHashStore()) as unknown as InternalHashStore;
      await put(internal, "/d2.ts", "x\n", ["XYZW"]);
      await recordServed("cp3-sess2", "/d2.ts", [{ position: 0, hash: "XYZW" }], 1, {
        hashes: ["XYZW"],
        content: "x\n",
        fullRead: true,
      });
      expect(internal.getSnapshot("/d2.ts", "x\n")).toEqual(["XYZW"]);
      const lease = internal.leaseFor("cp3-sess2", "/d2.ts", "XYZW");
      expect(lease).toBeDefined();
      expect(lease?.lineId).toBe(1);
      expect(lease?.lineNumber).toBe(1);
    });
  });

  it("(e) the v7 snapshot key names the current epoch and has no legacy mirror", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      store.upsertSnapshot("/e.ts", contentChecksum("x\n"), 1, ["XYZW"], "x\n");
      expect(store.getSnapshot("/e.ts", "x\n")).toEqual(["XYZW"]);
      const keyed = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      const snapHash = (
        keyed
          .prepare("SELECT snapshot_hash AS v FROM file_snapshots WHERE path = ?")
          .get("/e.ts") as {
          v: string;
        }
      ).v;
      expect(snapHash).toBe(snapshotHashFor("x\n"));
      expect(countRows(keyed, "snapshots")).toBe(0);
      const keyedLineage = keyed
        .prepare("SELECT length(lineage) AS bytes, lineage_mode FROM file_snapshots WHERE path = ?")
        .get("/e.ts") as { bytes: number; lineage_mode: string | null };
      expect(keyedLineage.bytes).toBe(8);
      expect(keyedLineage.lineage_mode).toBe("chunked");
      keyed.close();
      shutdownHashStore();
      const raw = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      raw.prepare("DELETE FROM file_snapshots WHERE path = ?").run("/e.ts");
      raw.close();
      const reopened = await loadHashStore();
      expect(reopened.getSnapshot("/e.ts", "x\n")).toBeUndefined();
    });
  });

  it("(f) both stores present and disagreeing returns the refreshed lineage", async () => {
    await withTempHome(async () => {
      const internal = (await loadHashStore()) as unknown as InternalHashStore;
      const content = "alpha\nbeta\n";
      const h1 = ["AAaX", "AAbX"];
      const h2 = ["BBaX", "BBbX"];
      internal.upsertSnapshot("/f.ts", contentChecksum(content), 2, h1, content);
      internal.commitSnapshot({ path: "/f.ts", content, hashes: h2 });
      expect(internal.getSnapshot("/f.ts", content)).toEqual(h2);
    });
  });

  it("partially-corrupt lineage repairs instead of serving a stale mix", async () => {
    await withTempHome(async (home) => {
      const internal = (await loadHashStore()) as unknown as InternalHashStore;
      const content = "alpha\nbeta\n";
      internal.commitSnapshot({ path: "/c.ts", content, hashes: ["AAaX", "AAbX"] });
      shutdownHashStore();
      const raw = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      raw
        .prepare(
          "UPDATE file_snapshots SET lineage = substr(lineage, 1, 16), line_count = 1 WHERE path = ?",
        )
        .run("/c.ts");
      raw.close();
      const reopened = (await loadHashStore()) as unknown as InternalHashStore;

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      reopened.commitSnapshot({ path: "/c.ts", content, hashes: ["AAaX", "AAbX"] });
      const warned = warn.mock.calls.map((call) => String(call[0])).join(" ");
      warn.mockRestore();

      expect({
        snapshot: reopened.getSnapshot("/c.ts", content),
        warned: /stored lineage has 1 lines for 2 lines/.test(warned),
      }).toEqual({ snapshot: ["AAaX", "AAbX"], warned: true });
    });
  });

  it("#5 a lineage fault rolls back the whole v7 family (there is no legacy row to pair with)", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const setup = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      setup.exec(
        "CREATE TRIGGER t2b_dual BEFORE UPDATE ON snapshot_committed_bytes " +
          "BEGIN SELECT RAISE(ABORT, 'injected'); END;",
      );
      setup.close();
      const content = "alpha\nbeta\n";
      const hashes = ["AAaX", "AAbX"];
      expect(() =>
        store.upsertSnapshot("/g.ts", contentChecksum(content), 2, hashes, content),
      ).toThrow("injected");
      const pairCheck = new DatabaseSync(sqlitePath(home), { defensive: false } as any);
      const v7Rows = (
        pairCheck
          .prepare("SELECT COUNT(*) AS n FROM file_snapshots WHERE path = ?")
          .get("/g.ts") as {
          n: number;
        }
      ).n;
      const lineageRows = (
        pairCheck
          .prepare(
            "SELECT COUNT(*) AS n FROM file_snapshots WHERE path = ? AND lineage IS NOT NULL",
          )
          .get("/g.ts") as { n: number }
      ).n;
      const committedBytes = (
        pairCheck.prepare("SELECT bytes FROM snapshot_committed_bytes WHERE id = 1").get() as {
          bytes: number;
        }
      ).bytes;
      pairCheck.close();
      expect(v7Rows).toBe(0);
      expect(lineageRows).toBe(0);
      expect(committedBytes).toBe(0);
      const drop = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      drop.exec("DROP TRIGGER t2b_dual");
      expect(() =>
        store.upsertSnapshot("/g.ts", contentChecksum(content), 2, hashes, content),
      ).not.toThrow();
      expect(store.getSnapshot("/g.ts", content)).toEqual(hashes);
      const snapCount = (
        drop.prepare("SELECT COUNT(*) AS n FROM file_snapshots WHERE path = ?").get("/g.ts") as {
          n: number;
        }
      ).n;
      const linCount = resolvedLineageLines(drop, "/g.ts");
      const committedBytesAfter = (
        drop.prepare("SELECT bytes FROM snapshot_committed_bytes WHERE id = 1").get() as {
          bytes: number;
        }
      ).bytes;
      expect(snapCount).toBe(1);
      expect(linCount).toBe(2);
      expect(committedBytesAfter).toBe(8);
      drop.close();
    });
  });
});

it("#6 served ↔ served_leases: a lease fault leaves the served row at its pre-write value", async () => {
  await withTempHome(async (home) => {
    const store = await loadServedStore();
    const sessionKey = "t3a-p6";
    const filePath = "/p6.ts";
    await recordServed(sessionKey, filePath, [{ position: 0, hash: "ZzZX" }], 1);
    expect(store.getServed(sessionKey, filePath)).toEqual(["ZzZX"]);

    const content = "alpha\nbeta\n";
    const hashes = ["AAaX", "AAbX"];
    const setup = new DatabaseSync(sqlitePath(home), { defensive: false } as any);
    setup.exec(
      "CREATE TRIGGER t3a_lease_fault BEFORE INSERT ON served_leases " +
        "BEGIN SELECT RAISE(ABORT, 'injected'); END;",
    );
    setup.close();

    await recordServed(
      sessionKey,
      filePath,
      [
        { position: 0, hash: hashes[0]! },
        { position: 1, hash: hashes[1]! },
      ],
      2,
      { hashes, content, fullRead: true },
    );

    expect(store.getServed(sessionKey, filePath)).toEqual(["ZzZX"]);
    const check = new DatabaseSync(sqlitePath(home), { defensive: false } as any);
    const leases = (
      check
        .prepare("SELECT COUNT(*) AS n FROM served_leases WHERE session_id = ? AND file_path = ?")
        .get(sessionKey, filePath) as { n: number }
    ).n;
    check.close();
    expect(leases).toBe(0);
  });
});

it("#6 truncated served ↔ served_leases: a lease fault leaves the served row at its pre-write value", async () => {
  await withTempHome(async (home) => {
    const store = await loadServedStore();
    const sessionKey = "t3a-p6t";
    const filePath = "/p6t.ts";
    await recordServed(sessionKey, filePath, [{ position: 0, hash: "ZzZX" }], 1);
    expect(store.getServed(sessionKey, filePath)).toEqual(["ZzZX"]);

    const content = "alpha\nbeta\n";
    const hashes = ["AAaX", "AAbX"];
    const setup = new DatabaseSync(sqlitePath(home), { defensive: false } as any);
    setup.exec(
      "CREATE TRIGGER t3a_lease_fault_trunc BEFORE INSERT ON served_leases " +
        "BEGIN SELECT RAISE(ABORT, 'injected'); END;",
    );
    setup.close();

    await recordServedTruncated(
      sessionKey,
      filePath,
      [
        { position: 0, hash: hashes[0]! },
        { position: 1, hash: hashes[1]! },
      ],
      2,
      0,
      undefined,
      { hashes, content },
    );

    expect(store.getServed(sessionKey, filePath)).toEqual(["ZzZX"]);
    const check = new DatabaseSync(sqlitePath(home), { defensive: false } as any);
    const leases = (
      check
        .prepare("SELECT COUNT(*) AS n FROM served_leases WHERE session_id = ? AND file_path = ?")
        .get(sessionKey, filePath) as { n: number }
    ).n;
    check.close();
    expect(leases).toBe(0);
  });
});

it("adopt on an orphan snapshot row repairs it; the serve path grants leases again", async () => {
  await withTempHome(async (home) => {
    const internal = (await loadHashStore()) as unknown as InternalHashStore;
    const content = "alpha\nbeta\n";
    const hashes = ["AAaX", "AAbX"];
    internal.commitSnapshot({ path: "/o.ts", content, hashes });
    shutdownHashStore();
    const cut = new DatabaseSync(sqlitePath(home), {
      defensive: false,
    } as any);
    cut.exec("UPDATE file_snapshots SET lineage = NULL");
    cut.close();

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await recordServed(
      "cp3-orphan",
      "/o.ts",
      [
        { position: 0, hash: "AAaX" },
        { position: 1, hash: "AAbX" },
      ],
      2,
      { hashes, content, fullRead: true },
    );
    const warned = warn.mock.calls.map((call) => String(call[0])).join(" ");
    warn.mockRestore();

    const reopened = (await loadHashStore()) as unknown as InternalHashStore;
    expect({
      served: reopened.getServed("cp3-orphan", "/o.ts"),
      lease: reopened.leaseFor("cp3-orphan", "/o.ts", "AAaX") !== undefined,
      lineage: reopened.lineageFor("/o.ts", snapshotHashFor(content)).length,
      warned: /repairing corrupt lineage/.test(warned) && /invalid packed lineage/.test(warned),
    }).toEqual({ served: ["AAaX", "AAbX"], lease: true, lineage: 2, warned: true });
  });
});

it("lineage with a corrupt anchor falls back instead of serving it", async () => {
  await withTempHome(async (home) => {
    const internal = (await loadHashStore()) as unknown as InternalHashStore;
    const content = "alpha\nbeta\n";
    const hashes = ["AAaX", "AAbX"];
    internal.commitSnapshot({ path: "/k.ts", content, hashes });
    shutdownHashStore();
    const cut = new DatabaseSync(sqlitePath(home), {
      defensive: false,
    } as any);
    cut.exec("UPDATE file_snapshots SET lineage = zeroblob(line_count * 16)");
    cut.close();
    const reopened = await loadHashStore();
    expect(reopened.getSnapshot("/k.ts", content)).toBeUndefined();
  });
});

it("file_undo row mirrors the legacy undo row with the snapshot pin", async () => {
  await withTempHome(async () => {
    const { saveUndo, clearUndo } = await import("../../src/undo-edit.js");
    const { snapshotHashFor } = await import("../../src/snapshot-store/lineage-store.js");
    const internal = (await loadHashStore()) as unknown as InternalHashStore;
    const entry: UndoEntry = {
      content: "old\n",
      bom: "",
      originalEnding: "\n",
      hashes: ["H01X"],
      resultContent: "new\n",
    };
    const saved = await saveUndo("/u4.ts", entry, SESSION);
    expect(saved.persisted).toBe(true);
    expect((await loadHashStore()).getUndo("/u4.ts", SESSION)).toBeDefined();
    const v7 = internal.getFileUndo("/u4.ts", SESSION);
    expect(v7).toBeDefined();
    expect(v7?.snapshotHash).toBe(snapshotHashFor("old\n"));
    expect(v7?.hashes).toEqual(["H01X"]);
    expect(v7?.resultContent).toBe("new\n");
    await clearUndo("/u4.ts", SESSION);
    expect(internal.getFileUndo("/u4.ts", SESSION)).toBeUndefined();
    expect((await loadHashStore()).getUndo("/u4.ts", SESSION)).toBeUndefined();
  });
});

it("getFileUndo maps updatedAt from the stored file_undo.updated_at", async () => {
  await withTempHome(async (home) => {
    const { saveUndo } = await import("../../src/undo-edit.js");
    await saveUndo(
      "/w.ts",
      {
        content: "a\n",
        bom: "",
        originalEnding: "\n",
        hashes: ["H01X"],
        resultContent: "b\n",
      },
      SESSION,
    );
    const internal = (await loadHashStore()) as unknown as InternalHashStore;
    const row = internal.getFileUndo("/w.ts", SESSION);
    expect(row).toBeDefined();
    const check = new DatabaseSync(sqlitePath(home));
    const storedRow = check
      .prepare("SELECT updated_at AS v FROM file_undo WHERE path = ?")
      .get("/w.ts");
    check.close();
    const stored = storedRow?.["v"];
    if (typeof stored !== "number") throw new Error("expected numeric file_undo.updated_at");
    expect(Number.isInteger(stored)).toBe(true);
    expect(stored).toBeGreaterThan(0);
    expect(row?.updatedAt).toBe(stored);
  });
});

it("getFileUndo heals a shape-corrupt row and deletes the pair", async () => {
  await withTempHome(async (home) => {
    const { saveUndo } = await import("../../src/undo-edit.js");
    await saveUndo(
      "/shape-corrupt.ts",
      {
        content: "a\n",
        bom: "",
        originalEnding: "\n",
        hashes: ["H01X"],
        resultContent: "b\n",
      },
      SESSION,
    );
    const internal = (await loadHashStore()) as unknown as InternalHashStore;
    expect(internal.getFileUndo("/shape-corrupt.ts", SESSION)).toBeDefined();

    const corrupt = new DatabaseSync(sqlitePath(home));
    corrupt
      .prepare("UPDATE file_undo SET updated_at = 'nope' WHERE path = ?")
      .run("/shape-corrupt.ts");
    corrupt.close();

    expect(internal.getFileUndo("/shape-corrupt.ts", SESSION)).toBeUndefined();

    const check = new DatabaseSync(sqlitePath(home));
    const count = (table: CountByPathTable) => countRowsByPath(check, table, "/shape-corrupt.ts");
    expect(count("file_undo")).toBe(0);
    expect(count("undo")).toBe(0);
    check.close();
  });
});

it("edits to a shape-corrupt path keep succeeding after the row heals", async () => {
  await withTempHome(async (home) => {
    const { saveUndo } = await import("../../src/undo-edit.js");
    const path = "/heal-repeat.ts";
    const edit = (content: string, resultContent: string, hashes: string[]) =>
      saveUndo(path, { content, bom: "", originalEnding: "\n", hashes, resultContent }, SESSION);

    expect((await edit("a\n", "b\n", ["H01X"])).persisted).toBe(true);

    const corrupt = new DatabaseSync(sqlitePath(home));
    corrupt.prepare("UPDATE file_undo SET updated_at = 'nope' WHERE path = ?").run(path);
    corrupt.close();

    expect((await edit("b\n", "c\n", ["H02X"])).persisted).toBe(true);
    expect((await edit("c\n", "d\n", ["H03X"])).persisted).toBe(true);

    const internal = (await loadHashStore()) as unknown as InternalHashStore;
    const final = internal.getFileUndo(path, SESSION);
    expect(final?.content).toBe("c\n");
    expect(final?.resultContent).toBe("d\n");
  });
});

it("getFileUndo propagates infrastructure failures instead of healing the pair away", async () => {
  await withTempHome(async (home) => {
    const { saveUndo } = await import("../../src/undo-edit.js");
    const path = "/busy-undone.ts";

    const realPrepare = DatabaseSync.prototype.prepare;
    const fileUndoGetSql =
      /^SELECT content, bom, ending, hashes, result_content, snapshot_hash, updated_at, effective_ending, pre_image_mixed, migrated_from, migrated_from_bom, session_id, transaction_id FROM file_undo WHERE session_id = \? AND path = \?$/;
    let failFileUndoGet = false;
    const busy = () => Object.assign(new Error("database is locked"), { errcode: 5 });
    const prepareSpy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      const stmt = realPrepare.call(this, sql);
      if (fileUndoGetSql.test(sql)) {
        const realGet = stmt.get.bind(stmt);
        stmt.get = ((...args: Parameters<typeof realGet>) => {
          if (failFileUndoGet) throw busy();
          return realGet(...args);
        }) as typeof stmt.get;
      }
      return stmt;
    });

    try {
      expect(
        (
          await saveUndo(
            path,
            {
              content: "a\n",
              bom: "",
              originalEnding: "\n",
              hashes: ["H01X"],
              resultContent: "b\n",
            },
            SESSION,
          )
        ).persisted,
      ).toBe(true);
      const internal = (await loadHashStore()) as unknown as InternalHashStore;
      expect(internal.getFileUndo(path, SESSION)).toBeDefined();

      failFileUndoGet = true;
      let threw = false;
      let value: unknown;
      try {
        value = internal.getFileUndo(path, SESSION);
      } catch {
        threw = true;
      }

      failFileUndoGet = false;
      const check = new DatabaseSync(sqlitePath(home));
      const pair = { fileUndo: countRowsByPath(check, "file_undo", path) };
      check.close();

      failFileUndoGet = true;
      const after = (
        await saveUndo(
          path,
          {
            content: "b\n",
            bom: "",
            originalEnding: "\n",
            hashes: ["H02X"],
            resultContent: "c\n",
          },
          SESSION,
        )
      ).persisted;

      expect({ threw, value, pair, after }).toEqual({
        threw: true,
        value: undefined,
        pair: { fileUndo: 1 },
        after: false,
      });
    } finally {
      failFileUndoGet = false;
      prepareSpy.mockRestore();
    }
  });
});

it("restore puts the prior v7 row back content-identical with a fresh pair stamp", async () => {
  await withTempHome(async (home) => {
    const { saveUndo } = await import("../../src/undo-edit.js");
    const internal = (await loadHashStore()) as unknown as InternalHashStore;
    const first = await saveUndo(
      "/r.ts",
      {
        content: "one\n",
        bom: "",
        originalEnding: "\n",
        hashes: ["H01X"],
        resultContent: "two\n",
      },
      SESSION,
    );
    expect(first.persisted).toBe(true);
    const before = internal.getFileUndo("/r.ts", SESSION);
    const second = await saveUndo(
      "/r.ts",
      {
        content: "two\n",
        bom: "",
        originalEnding: "\n",
        hashes: ["H02X"],
        resultContent: "three\n",
      },
      SESSION,
    );
    expect(second.persisted).toBe(true);
    await second.restore();
    const after = internal.getFileUndo("/r.ts", SESSION);
    expect({ ...after, updatedAt: 0 }).toEqual({ ...before, updatedAt: 0 });
    expect(after?.updatedAt ?? 0).toBeGreaterThanOrEqual(before?.updatedAt ?? 0);
    expect((await loadHashStore()).getUndo("/r.ts", SESSION)).toBeDefined();
    const check = new DatabaseSync(sqlitePath(home));
    const v7Ts = (
      check.prepare("SELECT updated_at AS v FROM file_undo WHERE path = ?").get("/r.ts") as {
        v: number;
      }
    ).v;
    check.close();
    expect(after?.updatedAt).toBe(v7Ts);
  });
});

it("v7 write fault leaves the previous undo readable and reports failure", async () => {
  await withTempHome(async (home) => {
    const { saveUndo } = await import("../../src/undo-edit.js");
    const internal = (await loadHashStore()) as unknown as InternalHashStore;
    const v1: UndoEntry = {
      content: "one\n",
      bom: "",
      originalEnding: "\n",
      hashes: ["H01X"],
      resultContent: "two\n",
    };
    const t0 = Date.now();
    expect((await saveUndo("/f.ts", v1, SESSION)).persisted).toBe(true);
    const before = internal.getFileUndo("/f.ts", SESSION);
    const setup = new DatabaseSync(sqlitePath(home), {
      defensive: false,
    } as any);
    setup.exec(
      "CREATE TRIGGER t2b_undo BEFORE UPDATE ON file_undo " +
        "BEGIN SELECT RAISE(ABORT, 'injected'); END;",
    );
    setup.close();
    const failed = await saveUndo(
      "/f.ts",
      {
        content: "two\n",
        bom: "",
        originalEnding: "\n",
        hashes: ["H02X"],
        resultContent: "three\n",
      },
      SESSION,
    );
    expect(failed.persisted).toBe(false);
    expect((await loadHashStore()).getUndo("/f.ts", SESSION)).toBeDefined();
    expect(internal.getFileUndo("/f.ts", SESSION)).toEqual(before);
    const check = new DatabaseSync(sqlitePath(home), {
      defensive: false,
    } as any);
    const v7Ts = (
      check.prepare("SELECT updated_at AS v FROM file_undo WHERE path = ?").get("/f.ts") as {
        v: number;
      }
    ).v;
    check.close();
    const now = Date.now();
    expect(typeof v7Ts).toBe("number");
    expect(v7Ts).toBeGreaterThanOrEqual(t0);
    expect(v7Ts).toBeLessThanOrEqual(now);
  });
});

it("pre-v7 NULL pin reads as null and is overwritten cleanly", async () => {
  await withTempHome(async (home) => {
    const internal = (await loadHashStore()) as unknown as InternalHashStore;
    const raw = new DatabaseSync(sqlitePath(home), {
      defensive: false,
    } as any);
    raw
      .prepare(
        "INSERT INTO file_undo (path, session_id, content, bom, ending, hashes, result_content, snapshot_hash, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "/n.ts",
        SESSION,
        "old\n",
        "",
        "\n",
        JSON.stringify(["H01X"]),
        "new\n",
        null,
        Date.now(),
      );
    raw.close();
    const row = internal.getFileUndo("/n.ts", SESSION);
    expect(row?.snapshotHash).toBeNull();
    expect(row?.hashes).toEqual(["H01X"]);
    const { saveUndo } = await import("../../src/undo-edit.js");
    const { snapshotHashFor } = await import("../../src/snapshot-store/lineage-store.js");
    await saveUndo(
      "/n.ts",
      {
        content: "a\n",
        bom: "",
        originalEnding: "\n",
        hashes: ["H02X"],
        resultContent: "b\n",
      },
      SESSION,
    );
    expect(internal.getFileUndo("/n.ts", SESSION)?.snapshotHash).toBe(snapshotHashFor("a\n"));
  });
});

it("a corrupt undo row heals (one row, one contract)", async () => {
  await withTempHome(async (home) => {
    const { saveUndo, getUndo } = await import("../../src/undo-edit.js");
    await saveUndo(
      "/h.ts",
      {
        content: "a\n",
        bom: "",
        originalEnding: "\n",
        hashes: ["H01X"],
        resultContent: "b\n",
      },
      SESSION,
    );
    const internal = (await loadHashStore()) as unknown as InternalHashStore;
    expect(internal.getFileUndo("/h.ts", SESSION)).toBeDefined();
    shutdownHashStore();
    const raw = new DatabaseSync(sqlitePath(home), {
      defensive: false,
    } as any);
    raw.prepare("UPDATE file_undo SET ending = ? WHERE path = ?").run("??", "/h.ts");
    raw.close();
    await loadHashStore();
    expect(await getUndo("/h.ts", SESSION)).toBeUndefined();
    const reopened = (await loadHashStore()) as unknown as InternalHashStore;
    expect(reopened.getFileUndo("/h.ts", SESSION)).toBeUndefined();
    expect(reopened.getUndo("/h.ts", SESSION)).toBeUndefined();
  });
});

it("pruneMissing deletes file_undo rows for missing paths", async () => {
  await withTempHome(async () => {
    const { saveUndo } = await import("../../src/undo-edit.js");
    const internal = (await loadHashStore()) as unknown as InternalHashStore;
    await saveUndo(
      "/gone.ts",
      {
        content: "a\n",
        bom: "",
        originalEnding: "\n",
        hashes: ["H01X"],
        resultContent: "b\n",
      },
      SESSION,
    );
    await recordServed("cp3-prune", "/gone.ts", [{ position: 0, hash: "H01X" }], 1);
    expect(internal.getFileUndo("/gone.ts", SESSION)).toBeDefined();
    await (await loadHashStore()).pruneMissing();
    expect(internal.getFileUndo("/gone.ts", SESSION)).toBeUndefined();
    expect((await loadHashStore()).getUndo("/gone.ts", SESSION)).toBeUndefined();
  });
});

it("store getUndo heals both rows on bad JSON", async () => {
  await withTempHome(async (home) => {
    const { saveUndo } = await import("../../src/undo-edit.js");
    await saveUndo(
      "/s1.ts",
      {
        content: "a\n",
        bom: "",
        originalEnding: "\n",
        hashes: ["H01X"],
        resultContent: "b\n",
      },
      SESSION,
    );
    const store = await loadHashStore();
    const raw = new DatabaseSync(sqlitePath(home));
    raw.prepare("UPDATE file_undo SET hashes = ? WHERE path = ?").run("{not json", "/s1.ts");
    raw.close();
    expect(store.getUndo("/s1.ts", SESSION)).toBeUndefined();
    const internal = store as unknown as InternalHashStore;
    expect(internal.getFileUndo("/s1.ts", SESSION)).toBeUndefined();
    const check = new DatabaseSync(sqlitePath(home));
    const v7 = check
      .prepare("SELECT COUNT(*) AS n FROM file_undo WHERE path = ?")
      .get("/s1.ts") as { n: number };
    check.close();
    expect(v7.n).toBe(0);
  });
});

it("store getUndo heals both rows on non-hashlist", async () => {
  await withTempHome(async (home) => {
    const { saveUndo } = await import("../../src/undo-edit.js");
    await saveUndo(
      "/s2.ts",
      {
        content: "a\n",
        bom: "",
        originalEnding: "\n",
        hashes: ["H01X"],
        resultContent: "b\n",
      },
      SESSION,
    );
    const store = await loadHashStore();
    const raw = new DatabaseSync(sqlitePath(home));
    raw.prepare("UPDATE file_undo SET hashes = ? WHERE path = ?").run('["ZZ"]', "/s2.ts");
    raw.close();
    expect(store.getUndo("/s2.ts", SESSION)).toBeUndefined();
    const internal = store as unknown as InternalHashStore;
    expect(internal.getFileUndo("/s2.ts", SESSION)).toBeUndefined();
    const check = new DatabaseSync(sqlitePath(home));
    const v7 = check
      .prepare("SELECT COUNT(*) AS n FROM file_undo WHERE path = ?")
      .get("/s2.ts") as { n: number };
    check.close();
    expect(v7.n).toBe(0);
  });
});

it("store getFileUndo heals both rows on bad JSON", async () => {
  await withTempHome(async (home) => {
    const { saveUndo } = await import("../../src/undo-edit.js");
    await saveUndo(
      "/s3.ts",
      {
        content: "a\n",
        bom: "",
        originalEnding: "\n",
        hashes: ["H01X"],
        resultContent: "b\n",
      },
      SESSION,
    );
    const store = await loadHashStore();
    const raw = new DatabaseSync(sqlitePath(home));
    raw.prepare("UPDATE file_undo SET hashes = ? WHERE path = ?").run("{not json", "/s3.ts");
    raw.close();
    const internal = store as unknown as InternalHashStore;
    expect(internal.getFileUndo("/s3.ts", SESSION)).toBeUndefined();
    expect(store.getUndo("/s3.ts", SESSION)).toBeUndefined();
    const check = new DatabaseSync(sqlitePath(home));
    const v7 = check
      .prepare("SELECT COUNT(*) AS n FROM file_undo WHERE path = ?")
      .get("/s3.ts") as { n: number };
    check.close();
    expect(v7.n).toBe(0);
  });
});

it("store getFileUndo heals both rows on non-hashlist", async () => {
  await withTempHome(async (home) => {
    const { saveUndo } = await import("../../src/undo-edit.js");
    await saveUndo(
      "/s4.ts",
      {
        content: "a\n",
        bom: "",
        originalEnding: "\n",
        hashes: ["H01X"],
        resultContent: "b\n",
      },
      SESSION,
    );
    const store = await loadHashStore();
    const raw = new DatabaseSync(sqlitePath(home));
    raw.prepare("UPDATE file_undo SET hashes = ? WHERE path = ?").run('["ZZ", "ZZZZ"]', "/s4.ts");
    raw.close();
    const internal = store as unknown as InternalHashStore;
    expect(internal.getFileUndo("/s4.ts", SESSION)).toBeUndefined();
    expect(store.getUndo("/s4.ts", SESSION)).toBeUndefined();
    const check = new DatabaseSync(sqlitePath(home));
    const v7 = check
      .prepare("SELECT COUNT(*) AS n FROM file_undo WHERE path = ?")
      .get("/s4.ts") as { n: number };
    check.close();
    expect(v7.n).toBe(0);
  });
});

it("prune keeps the undo row when its stamp is newer than the cutoff", async () => {
  await withTempHome(async (home) => {
    const store = await loadHashStore();
    const { saveUndo } = await import("../../src/undo-edit.js");
    await saveUndo(
      "/split.ts",
      {
        content: "a\n",
        bom: "",
        originalEnding: "\n",
        hashes: ["H01X"],
        resultContent: "b\n",
      },
      SESSION,
    );
    const raw = new DatabaseSync(sqlitePath(home));
    raw.prepare("UPDATE file_undo SET updated_at = ? WHERE path = ?").run(200, "/split.ts");
    raw.close();
    store.pruneUndoOlderThan(150);
    expect(store.getUndo("/split.ts", SESSION)).toBeDefined();
    const internal = store as unknown as InternalHashStore;
    expect(internal.getFileUndo("/split.ts", SESSION)).toBeDefined();
  });
});

it("prune deletes the undo row when its stamp is older than the cutoff", async () => {
  await withTempHome(async (home) => {
    const store = await loadHashStore();
    const { saveUndo } = await import("../../src/undo-edit.js");
    await saveUndo(
      "/old.ts",
      {
        content: "a\n",
        bom: "",
        originalEnding: "\n",
        hashes: ["H01X"],
        resultContent: "b\n",
      },
      SESSION,
    );
    const raw = new DatabaseSync(sqlitePath(home));
    raw.prepare("UPDATE file_undo SET updated_at = ? WHERE path = ?").run(1, "/old.ts");
    raw.close();
    store.pruneUndoOlderThan(150);
    expect(store.getUndo("/old.ts", SESSION)).toBeUndefined();
    const internal = store as unknown as InternalHashStore;
    expect(internal.getFileUndo("/old.ts", SESSION)).toBeUndefined();
    const check = new DatabaseSync(sqlitePath(home));
    const v7 = check
      .prepare("SELECT COUNT(*) AS n FROM file_undo WHERE path = ?")
      .get("/old.ts") as { n: number };
    check.close();
    expect(v7.n).toBe(0);
  });
});

it("pruneMissing deletes the whole v7 lineage family for missing paths", async () => {
  await withTempHome(async (home) => {
    const store = await loadHashStore();
    const { saveUndo } = await import("../../src/undo-edit.js");
    (store as unknown as InternalHashStore).commitSnapshot({
      path: "/gone-fam.ts",
      content: "a\nb\n",
      hashes: ["H01X", "H02X"],
      leases: {
        sessionKey: "s1",
        rows: [
          { position: 0, hash: "H01X" },
          { position: 1, hash: "H02X" },
        ],
      },
    });
    await saveUndo(
      "/gone-fam.ts",
      {
        content: "a\nb\n",
        bom: "",
        originalEnding: "\n",
        hashes: ["H01X", "H02X"],
        resultContent: "c\n",
      },
      SESSION,
    );
    await recordServed(
      "s1",
      "/gone-fam.ts",
      [
        { position: 0, hash: "H01X" },
        { position: 1, hash: "H02X" },
      ],
      2,
    );
    (store as unknown as InternalHashStore).commitSnapshot({
      path: "/gone-pure.ts",
      content: "p\n",
      hashes: ["P01X"],
      leases: { sessionKey: "s1", rows: [{ position: 0, hash: "P01X" }] },
    });
    const keep = join(home, "keep-fam.ts");
    await writeFile(keep, "x\ny\n", "utf-8");
    (store as unknown as InternalHashStore).commitSnapshot({
      path: keep,
      content: "x\ny\n",
      hashes: ["K01X", "K02X"],
      leases: { sessionKey: "s1", rows: [{ position: 0, hash: "K01X" }] },
    });
    await saveUndo(
      keep,
      {
        content: "x\ny\n",
        bom: "",
        originalEnding: "\n",
        hashes: ["K01X", "K02X"],
        resultContent: "z\n",
      },
      SESSION,
    );
    await store.pruneMissing();
    const check = new DatabaseSync(sqlitePath(home));
    const count = (sql: string, p: string) => (check.prepare(sql).get(p) as { n: number }).n;
    const lineageRows = (p: string) => resolvedLineageLines(check, p);
    for (const gone of ["/gone-fam.ts", "/gone-pure.ts"]) {
      expect(count("SELECT COUNT(*) AS n FROM file_snapshots WHERE path = ?", gone)).toBe(0);
      expect(lineageRows(gone)).toBe(0);
      expect(count("SELECT COUNT(*) AS n FROM line_id_counters WHERE path = ?", gone)).toBe(0);
      expect(count("SELECT COUNT(*) AS n FROM served_leases WHERE file_path = ?", gone)).toBe(0);
    }
    expect(count("SELECT COUNT(*) AS n FROM file_undo WHERE path = ?", "/gone-fam.ts")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM file_snapshots WHERE path = ?", keep)).toBe(1);
    expect(lineageRows(keep)).toBe(2);
    expect(count("SELECT COUNT(*) AS n FROM line_id_counters WHERE path = ?", keep)).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM served_leases WHERE file_path = ?", keep)).toBe(1);
    expect(store.getUndo(keep, SESSION)).toBeDefined();
    expect((store as unknown as InternalHashStore).getFileUndo(keep, SESSION)).toBeDefined();
    check.close();
  });
});

it("pruneMissing rolls back every table when a later delete faults", async () => {
  await withTempHome(async (home) => {
    const store = await loadHashStore();
    const { saveUndo } = await import("../../src/undo-edit.js");
    store.upsertSnapshot("/gone-rb.ts", contentChecksum("a\n"), 1, ["H01X"], "a\n");
    (store as unknown as InternalHashStore).commitSnapshot({
      path: "/gone-rb.ts",
      content: "a\n",
      hashes: ["H01X"],
      leases: { sessionKey: "s1", rows: [{ position: 0, hash: "H01X" }] },
    });
    await saveUndo(
      "/gone-rb.ts",
      {
        content: "a\n",
        bom: "",
        originalEnding: "\n",
        hashes: ["H01X"],
        resultContent: "b\n",
      },
      SESSION,
    );
    await recordServed("s1", "/gone-rb.ts", [{ position: 0, hash: "H01X" }], 1);
    const setup = new DatabaseSync(sqlitePath(home), {
      defensive: false,
    } as any);
    setup.exec(
      "CREATE TRIGGER t3a_served_fault BEFORE DELETE ON served_session_meta " +
        "BEGIN SELECT RAISE(ABORT, 'injected'); END;",
    );
    setup.close();
    await expect(store.pruneMissing()).rejects.toThrow("injected");
    const check = new DatabaseSync(sqlitePath(home));
    const count = (sql: string, p: string) => (check.prepare(sql).get(p) as { n: number }).n;
    expect(count("SELECT COUNT(*) AS n FROM file_snapshots WHERE path = ?", "/gone-rb.ts")).toBe(1);
    expect(resolvedLineageLines(check, "/gone-rb.ts")).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM line_id_counters WHERE path = ?", "/gone-rb.ts")).toBe(
      1,
    );
    expect(
      count("SELECT COUNT(*) AS n FROM served_leases WHERE file_path = ?", "/gone-rb.ts"),
    ).toBe(1);
    expect(
      count("SELECT COUNT(*) AS n FROM served_session_meta WHERE file_path = ?", "/gone-rb.ts"),
    ).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM file_undo WHERE path = ?", "/gone-rb.ts")).toBe(1);
    check.close();
  });
});

it("reopen janitor prunes the undo row when the TTL elapsed", async () => {
  await withTempHome(async (home) => {
    await mkdir(configHome(home), { recursive: true });
    await writeFile(
      join(configHome(home), "config.yaml"),
      "storeDir: central\nundo_ttl_s: 3600\n",
      "utf-8",
    );
    const oldPath = join(home, "j-old.ts");
    await writeFile(oldPath, "a\n", "utf-8");
    const { saveUndo } = await import("../../src/undo-edit.js");
    await saveUndo(
      oldPath,
      {
        content: "a\n",
        bom: "",
        originalEnding: "\n",
        hashes: ["H01X"],
        resultContent: "b\n",
      },
      SESSION,
    );
    const raw = new DatabaseSync(sqlitePath(home));
    raw.prepare("UPDATE file_undo SET updated_at = ? WHERE path = ?").run(1000, oldPath);
    raw.close();
    shutdownHashStore();
    const store = await loadHashStore();
    expect(store.getUndo(oldPath, SESSION)).toBeUndefined();
    const check = new DatabaseSync(sqlitePath(home));
    const v7 = check.prepare("SELECT COUNT(*) AS n FROM file_undo WHERE path = ?").get(oldPath) as {
      n: number;
    };
    check.close();
    expect(v7.n).toBe(0);
  });
});

it("reopen janitor keeps the undo row when its stamp is newer than the TTL", async () => {
  await withTempHome(async (home) => {
    await mkdir(configHome(home), { recursive: true });
    await writeFile(
      join(configHome(home), "config.yaml"),
      "storeDir: central\nundo_ttl_s: 3600\n",
      "utf-8",
    );
    const splitPath = join(home, "j-split.ts");
    await writeFile(splitPath, "a\n", "utf-8");
    const { saveUndo } = await import("../../src/undo-edit.js");
    await saveUndo(
      splitPath,
      {
        content: "a\n",
        bom: "",
        originalEnding: "\n",
        hashes: ["H01X"],
        resultContent: "b\n",
      },
      SESSION,
    );
    const raw = new DatabaseSync(sqlitePath(home));
    const youngStamp = Date.now();
    raw.prepare("UPDATE file_undo SET updated_at = ? WHERE path = ?").run(youngStamp, splitPath);
    raw.close();
    shutdownHashStore();
    const store = await loadHashStore();
    expect(store.getUndo(splitPath, SESSION)).toBeDefined();
    const { snapshotHashFor } = await import("../../src/snapshot-store/lineage-store.js");
    expect(store.getFileUndo(splitPath, SESSION)).toEqual({
      content: "a\n",
      bom: "",
      ending: "\n",
      hashes: ["H01X"],
      resultContent: "b\n",
      snapshotHash: snapshotHashFor("a\n"),
      updatedAt: youngStamp,
      effectiveEnding: "\n",
      preImageMixed: 0,
      migratedFrom: null,
      migratedFromBOM: null,
      sessionId: SESSION,
    });
  });
});

it("deleteByPath removes only the lineage family and leaves the other families intact", async () => {
  await withTempHome(async (_home) => {
    const internal = (await loadHashStore()) as unknown as InternalHashStore;
    const { saveUndo } = await import("../../src/undo-edit.js");
    const { snapshotHashFor } = await import("../../src/snapshot-store/lineage-store.js");
    const path = "/narrow.ts";
    const content = "alpha\nbeta\n";
    const hashes = ["AAAA", "AABX"];

    internal.upsertSnapshot(path, contentChecksum(content), 2, hashes, content);
    internal.commitSnapshot({ path, content, hashes });
    await saveUndo(
      path,
      {
        content: "old\n",
        bom: "",
        originalEnding: "\n",
        hashes: ["H01X"],
        resultContent: "new\n",
      },
      SESSION,
    );
    await recordServed("narrow-session", path, [{ position: 0, hash: "AAAA" }], 2);

    const beforeUndo = internal.getUndo(path, SESSION);
    const beforeV7 = internal.getFileUndo(path, SESSION);
    expect(internal.lineageFor(path, snapshotHashFor(content))).toHaveLength(2);
    expect(beforeUndo).toBeDefined();
    expect(beforeV7).toBeDefined();

    internal.deleteByPath(path);

    expect(internal.lineageFor(path, snapshotHashFor(content))).toEqual([]);
    expect(internal.getUndo(path, SESSION)).toEqual(beforeUndo);
    expect(internal.getFileUndo(path, SESSION)).toEqual(beforeV7);
    expect(await loadServed("narrow-session", path)).toEqual(["AAAA"]);
    expect(internal.getSnapshot(path, content)).toBeUndefined();
  });
});

it("getSnapshot is a miss when the lineage family is corrupt (no legacy fallback)", async () => {
  await withTempHome(async (home) => {
    const internal = (await loadHashStore()) as unknown as InternalHashStore;
    const path = "/fallback.ts";
    const content = "alpha\nbeta\n";
    const hashes = ["AAAA", "AABX"];
    internal.upsertSnapshot(path, contentChecksum(content), 2, hashes, content);

    const db = new DatabaseSync(sqlitePath(home));
    db.prepare("UPDATE file_snapshots SET lineage = zeroblob(line_count * 16) WHERE path = ?").run(
      path,
    );
    db.close();
    shutdownHashStore();

    const reopened = await loadHashStore();
    expect(reopened.getSnapshot(path, content)).toBeUndefined();
  });
});
