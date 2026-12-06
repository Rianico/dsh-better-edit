/**
 * Ticket #263 (E3, store schema only) — store version 11: `cut_intent` + `file_undo.transaction_id`.
 *
 * The v10 → v11 delta is purely additive (a nullable column, an empty table, an index), so the
 * migration rides the existing immediate transaction in `migrateForward`: `ensureSchema` backfills
 * the column and creates the table, the stamp moves 10 → 11 beside the one forward copy, and every
 * pre-existing undo row survives in place. No intent is written, no repair runs, and the E2
 * foreign-file/cut refusals are untouched — later workers own those.
 */
import { describe, expect, it, vi, beforeAll } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { loadHashStore, shutdownHashStore } from "../../src/hash-store.js";
import { HASH_STORE_VERSION } from "../../src/constants.js";
import { snapshotEpochKey } from "../../src/snapshot-store/epoch.js";
import { snapshotHashFor } from "../../src/snapshot-store/lineage-store.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import { getWritableTempRoot } from "../support/fixtures.js";
import { hashStorePath } from "../../src/store-tenancy.js";

beforeAll(async () => {
  await initHasher();
});

async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
  const tmpHome = await mkdtemp(join(await getWritableTempRoot(), "store-v11-migration-"));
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

/**
 * A stamp-10 store exactly as the previous build left it: `file_undo` keyed by `(session_id, path)`
 * WITHOUT `transaction_id`, no `cut_intent` table, and `meta.anchor_generation` on the current
 * epoch so the open's anchor-generation sweep is a no-op and the seeded rows cannot be mistaken
 * for foreign-epoch state. Every seeded row carries an epoch-current `snapshot_hash` for the same
 * reason — the sweep owns that retention call, not this migration.
 */
function seedStampTenStore(
  home: string,
  files: { path: string; sessionId: string | null }[],
): void {
  const db = new DatabaseSync(sqlitePath(home));
  try {
    db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.prepare("INSERT INTO meta (key, value) VALUES ('version', '10')").run();
    db.prepare("INSERT INTO meta (key, value) VALUES ('anchor_generation', ?)").run(
      snapshotEpochKey(),
    );
    db.exec(
      "CREATE TABLE file_undo (" +
        "path TEXT NOT NULL, " +
        "session_id TEXT, " +
        "content TEXT NOT NULL, " +
        "bom TEXT NOT NULL, " +
        "ending TEXT NOT NULL, " +
        "hashes TEXT NOT NULL, " +
        "result_content TEXT NOT NULL, " +
        "effective_ending TEXT, " +
        "pre_image_mixed INTEGER, " +
        "migrated_from TEXT, " +
        "migrated_from_bom INTEGER, " +
        "snapshot_hash TEXT, " +
        "updated_at INTEGER NOT NULL, " +
        "PRIMARY KEY (session_id, path)" +
        ")",
    );
    const insert = db.prepare(
      "INSERT INTO file_undo (path, session_id, content, bom, ending, hashes, result_content, " +
        "effective_ending, pre_image_mixed, migrated_from, migrated_from_bom, snapshot_hash, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const stamp = Date.now();
    const rows: {
      content: string;
      bom: string;
      ending: string;
      hashes: string;
      resultContent: string;
      effectiveEnding: string | null;
      preImageMixed: number | null;
      migratedFrom: string | null;
      migratedFromBOM: number | null;
    }[] = [
      {
        content: "modern\n",
        bom: "",
        ending: "\n",
        hashes: JSON.stringify(["abca", "defa"]),
        resultContent: "modern!\n",
        effectiveEnding: "\n",
        preImageMixed: 1,
        migratedFrom: "utf16le",
        migratedFromBOM: 1,
      },
      {
        content: "pre171\r\n",
        bom: "",
        ending: "\r\n",
        hashes: JSON.stringify(["bC4X", "cD5Y"]),
        resultContent: "pre171!\r\n",
        effectiveEnding: null,
        preImageMixed: null,
        migratedFrom: "utf16le",
        migratedFromBOM: 0,
      },
      {
        content: "pre191\n",
        bom: "﻿",
        ending: "\n",
        hashes: JSON.stringify(["xY7X"]),
        resultContent: "pre191!\n",
        effectiveEnding: "\n",
        preImageMixed: 0,
        migratedFrom: null,
        migratedFromBOM: null,
      },
      {
        content: "unowned\n",
        bom: "",
        ending: "\n",
        hashes: JSON.stringify(["eF6Z"]),
        resultContent: "unowned!\n",
        effectiveEnding: "\n",
        preImageMixed: 0,
        migratedFrom: null,
        migratedFromBOM: null,
      },
    ];
    files.forEach((file, index) => {
      const row = rows[index % rows.length]!;
      insert.run(
        file.path,
        file.sessionId,
        row["content"],
        row["bom"],
        row["ending"],
        row["hashes"],
        row["resultContent"],
        row["effectiveEnding"],
        row["preImageMixed"],
        row["migratedFrom"],
        row["migratedFromBOM"],
        snapshotHashFor(String(row["content"])),
        stamp + index,
      );
    });
  } finally {
    db.close();
  }
}

function legacyFileUndoDump(db: DatabaseSync): unknown[] {
  return db
    .prepare(
      "SELECT path, session_id, content, bom, ending, hashes, result_content, effective_ending, " +
        "pre_image_mixed, migrated_from, migrated_from_bom, snapshot_hash, updated_at " +
        "FROM file_undo ORDER BY path, session_id",
    )
    .all();
}

function fileUndoDump(db: DatabaseSync): unknown[] {
  return db
    .prepare(
      "SELECT path, session_id, content, bom, ending, hashes, result_content, effective_ending, " +
        "pre_image_mixed, migrated_from, migrated_from_bom, snapshot_hash, updated_at, transaction_id " +
        "FROM file_undo ORDER BY path, session_id",
    )
    .all();
}
describe("store v11 forward migration — cut_intent lands, file_undo gains transaction_id", () => {
  it("opens a stamp-10 file, stamps 11, and keeps every undo row byte-identical with NULL transaction_id", async () => {
    await withTempHome(async (home) => {
      await mkdir(configHome(home), { recursive: true });
      const aPath = join(home, "a.ts");
      const bPath = join(home, "b.ts");
      const cPath = join(home, "c.ts");
      await writeFile(aPath, "modern\n", "utf-8");
      await writeFile(bPath, "pre171\r\n", "utf-8");
      await writeFile(cPath, "unowned\n", "utf-8");
      const files = [
        { path: aPath, sessionId: "sessionA" },
        { path: bPath, sessionId: "sessionA" },
        { path: bPath, sessionId: "sessionB" },
        { path: cPath, sessionId: null },
      ];
      seedStampTenStore(home, files);

      const beforeDb = new DatabaseSync(sqlitePath(home));
      const undoBefore = legacyFileUndoDump(beforeDb);
      expect(undoBefore).toHaveLength(4);
      beforeDb.close();

      await loadHashStore();
      shutdownHashStore();

      const check = new DatabaseSync(sqlitePath(home));
      try {
        const version = check.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
          | { value?: string }
          | undefined;
        expect(version?.value).toBe("11");
        expect(version?.value).toBe(String(HASH_STORE_VERSION));
        expect(HASH_STORE_VERSION).toBe(11);

        const undoColumns = (
          check.prepare("SELECT name FROM pragma_table_info('file_undo')").all() as {
            name: string;
          }[]
        ).map((column) => column.name);
        expect(undoColumns).toContain("transaction_id");
        const undoInfo = check
          .prepare("SELECT name, pk, `notnull` FROM pragma_table_info('file_undo')")
          .all() as {
          name: string;
          pk: number;
          notnull: number;
        }[];
        const undoPk = undoInfo
          .filter((column) => column.pk > 0)
          .sort((a, b) => a.pk - b.pk)
          .map((column) => column.name);
        expect(undoPk).toEqual(["session_id", "path"]);
        const after = fileUndoDump(check);
        expect(after).toHaveLength(4);
        for (const [index, row] of after.entries()) {
          const before = undoBefore[index] as Record<string, unknown>;
          const current = row as Record<string, unknown>;
          expect(current).toMatchObject(before);
          expect(current["transaction_id"]).toBeNull();
        }

        const intentColumns = (
          check.prepare("SELECT name FROM pragma_table_info('cut_intent')").all() as {
            name: string;
          }[]
        ).map((column) => column.name);
        expect(new Set(intentColumns)).toEqual(
          new Set(["txn_id", "target_path", "direction", "created_at"]),
        );
        const intentInfo = check
          .prepare("SELECT name, `notnull` FROM pragma_table_info('cut_intent')")
          .all() as {
          name: string;
          notnull: number;
        }[];
        const intentNotNull = new Map(intentInfo.map((column) => [column.name, column.notnull]));
        expect(intentNotNull.get("txn_id")).toBe(1);
        expect(intentNotNull.get("target_path")).toBe(1);
        expect(intentNotNull.get("created_at")).toBe(1);
        expect(intentNotNull.get("direction")).toBe(0);
        const intents = check.prepare("SELECT * FROM cut_intent").all();
        expect(intents).toEqual([]);

        const indexNames = (
          check.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as {
            name: string;
          }[]
        ).map((index) => index.name);
        expect(indexNames).toContain("idx_file_undo_transaction_id");
      } finally {
        check.close();
      }
    });
  });

  it("keeps every prior undo shape readable through the domain getters", async () => {
    await withTempHome(async (home) => {
      await mkdir(configHome(home), { recursive: true });
      const aPath = join(home, "a.ts");
      const bPath = join(home, "b.ts");
      const cPath = join(home, "c.ts");
      await writeFile(aPath, "modern\n", "utf-8");
      await writeFile(bPath, "pre171\r\n", "utf-8");
      await writeFile(cPath, "unowned\n", "utf-8");
      seedStampTenStore(home, [
        { path: aPath, sessionId: "sessionA" },
        { path: bPath, sessionId: "sessionA" },
        { path: bPath, sessionId: "sessionB" },
        { path: cPath, sessionId: null },
      ]);

      const store = await loadHashStore();
      try {
        const modern = store.getUndo(aPath, "sessionA");
        expect(modern?.content).toBe("modern\n");
        expect(modern?.hashes).toEqual(["abca", "defa"]);
        expect(modern?.resultContent).toBe("modern!\n");
        expect(modern?.effectiveEnding).toBe("\n");
        expect(modern?.preImageMixed).toBe(1);
        expect(modern?.migratedFrom).toBe("utf16le");

        const pre171 = store.getUndo(bPath, "sessionA");
        expect(pre171?.content).toBe("pre171\r\n");
        expect(pre171?.effectiveEnding).toBeNull();
        expect(pre171?.preImageMixed).toBeNull();

        const pre191 = store.getUndo(bPath, "sessionB");
        expect(pre191?.content).toBe("pre191\n");
        expect(pre191?.migratedFrom).toBeNull();
        expect(pre191?.migratedFromBOM).toBeNull();

        const full = store.getFileUndo(aPath, "sessionA");
        expect(full?.snapshotHash).toBe(snapshotHashFor("modern\n"));
        expect(full?.sessionId).toBe("sessionA");

        expect(store.getUndo(aPath, "sessionB")).toBeUndefined();
        expect(store.getUndo(cPath, "sessionA")).toBeUndefined();
      } finally {
        shutdownHashStore();
      }
    });
  });

  it("is idempotent: a second open at stamp 11 copies nothing and rewrites nothing", async () => {
    await withTempHome(async (home) => {
      await mkdir(configHome(home), { recursive: true });
      const aPath = join(home, "a.ts");
      await writeFile(aPath, "modern\n", "utf-8");
      seedStampTenStore(home, [{ path: aPath, sessionId: "sessionA" }]);

      await loadHashStore();
      shutdownHashStore();

      const raw = new DatabaseSync(sqlitePath(home));
      const undoBefore = fileUndoDump(raw);
      const intentBefore = raw.prepare("SELECT * FROM cut_intent ORDER BY txn_id").all();
      raw.close();

      await loadHashStore();
      shutdownHashStore();

      const check = new DatabaseSync(sqlitePath(home));
      try {
        expect(fileUndoDump(check)).toEqual(undoBefore);
        expect(check.prepare("SELECT * FROM cut_intent ORDER BY txn_id").all()).toEqual(
          intentBefore,
        );
        const version = check.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
          | { value?: string }
          | undefined;
        expect(version?.value).toBe("11");
      } finally {
        check.close();
      }
    });
  });
});
