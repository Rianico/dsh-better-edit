/**
 * #257 acceptance: the store-open janitor deletes an undo row older than `undo_ttl_s`, a fresh row
 * survives the same pass, the default window is `SERVED_TTL_MS`, and a pruned row stops pinning its
 * snapshot. Every case names the acceptance bullet it pins.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { SERVED_TTL_MS } from "../../src/constants.js";
import { loadHashStore, shutdownHashStore } from "../../src/hash-store.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import {
  createLineageStore,
  snapshotHashFor,
  type LineageStore,
} from "../../src/snapshot-store/lineage-store.js";
import { VACUUM_MAX_SNAPSHOTS_PER_PATH, vacuumSnapshots } from "../../src/snapshot-store/index.js";
import { saveUndo, type UndoEntry } from "../../src/undo-edit.js";
import { splitLines } from "../../src/utils.js";
import { getWritableTempRoot } from "../support/fixtures.js";
import { hashStorePath } from "../../src/store-tenancy.js";

const SESSION = "test-session-257";

const ENTRY: UndoEntry = {
  content: "a\n",
  bom: "",
  originalEnding: "\n",
  hashes: ["a001"],
  resultContent: "b\n",
};

beforeAll(async () => {
  await initHasher();
});

async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(await getWritableTempRoot(), "dsh-undo-ttl-257-"));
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

function configHome(home: string): string {
  return join(home, ".dsh", "plugins", "dsh-better-edit");
}

function sqlitePath(_home: string): string {
  return hashStorePath();
}

async function writeConfig(home: string, yaml: string): Promise<void> {
  await mkdir(configHome(home), { recursive: true });
  await writeFile(join(configHome(home), "config.yaml"), yaml, "utf-8");
}

/** Seed one undo row per path through the production writer, so the row shape is the real one. */
async function seedUndo(...paths: string[]): Promise<void> {
  for (const path of paths) {
    await writeFile(path, "a\n", "utf-8");
    await saveUndo(path, ENTRY, SESSION);
  }
}

function backdate(home: string, path: string, updatedAt: number): void {
  const raw = new DatabaseSync(sqlitePath(home));
  raw.prepare("UPDATE file_undo SET updated_at = ? WHERE path = ?").run(updatedAt, path);
  raw.close();
}

function rawUndoCount(home: string, path: string): number {
  const raw = new DatabaseSync(sqlitePath(home));
  const row = raw.prepare("SELECT COUNT(*) AS n FROM file_undo WHERE path = ?").get(path) as {
    n: number;
  };
  raw.close();
  return row.n;
}

/** The v7 DDL lives in `hash-store`'s `ensureV7Tables`; the vacuum reads only the pin columns. */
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
  return { db, lineage: createLineageStore(db) };
}

function hashesFor(content: string, tag: string): string[] {
  return splitLines(content).map((_, index) => `${tag}${index}`);
}

function commit(lineage: LineageStore, path: string, content: string, tag: string): string[] {
  const hashes = hashesFor(content, tag);
  lineage.commitSnapshot({ path, content, hashes });
  return hashes;
}

function snapshotHashes(db: DatabaseSync, path: string): string[] {
  return (
    db
      .prepare(
        "SELECT snapshot_hash FROM file_snapshots WHERE path = ? ORDER BY created_at ASC, snapshot_id ASC",
      )
      .all(path) as { snapshot_hash: string }[]
  ).map((row) => row.snapshot_hash);
}

function fileUndoCount(db: DatabaseSync, path: string): number {
  return (
    db.prepare("SELECT COUNT(*) AS n FROM file_undo WHERE path = ?").get(path) as { n: number }
  ).n;
}

describe("undo row TTL prune #257", () => {
  it("the janitor pass deletes an expired undo row and keeps a fresh one", async () => {
    await withTempHome(async (home) => {
      await writeConfig(home, "storeDir: central\nundo_ttl_s: 3600\n");
      const expired = join(home, "expired.ts");
      const fresh = join(home, "fresh.ts");
      await seedUndo(expired, fresh);
      backdate(home, expired, 1_000);
      shutdownHashStore();

      const store = await loadHashStore();

      expect(store.getUndo(expired, SESSION)).toBeUndefined();
      expect(rawUndoCount(home, expired)).toBe(0);
      expect(store.getUndo(fresh, SESSION)).toBeDefined();
      expect(rawUndoCount(home, fresh)).toBe(1);
    });
  });

  it("the default window is SERVED_TTL_MS", async () => {
    await withTempHome(async (home) => {
      await writeConfig(home, "storeDir: central\n");
      const expired = join(home, "ttl-expired.ts");
      const fresh = join(home, "ttl-fresh.ts");
      await seedUndo(expired, fresh);
      const now = Date.now();
      backdate(home, expired, now - SERVED_TTL_MS - 1_000);
      backdate(home, fresh, now - 1_000);
      shutdownHashStore();

      const store = await loadHashStore();

      expect(store.getUndo(expired, SESSION)).toBeUndefined();
      expect(rawUndoCount(home, expired)).toBe(0);
      expect(store.getUndo(fresh, SESSION)).toBeDefined();
      expect(rawUndoCount(home, fresh)).toBe(1);
    });
  });

  it("a pruned undo row no longer pins its snapshot", () => {
    const { db, lineage } = open();
    const path = "/undo-ttl.ts";
    const v1 = "one\ntwo\nthree";
    commit(lineage, path, v1, "U");
    for (let index = 2; index <= 12; index++) {
      commit(lineage, path, `one\ntwo\nthree\nversion ${index}`, `V${index}`);
    }
    db.prepare(
      "INSERT INTO file_undo (path, content, bom, ending, hashes, result_content, snapshot_hash, " +
        "updated_at) VALUES (?, 'x', '', '\\n', '[]', 'x', ?, ?)",
    ).run(path, snapshotHashFor(v1), Date.now());

    const pinnedPass = vacuumSnapshots(db);
    expect(pinnedPass.pinnedBytes).toBeGreaterThan(0);
    expect(snapshotHashes(db, path)).toContain(snapshotHashFor(v1));
    expect(snapshotHashes(db, path)).toHaveLength(VACUUM_MAX_SNAPSHOTS_PER_PATH);
    expect(fileUndoCount(db, path)).toBe(1);

    db.prepare("DELETE FROM file_undo WHERE path = ?").run(path);
    expect(fileUndoCount(db, path)).toBe(0);
    commit(lineage, path, "one\ntwo\nthree\nversion 13", "V13");

    const prunedPass = vacuumSnapshots(db);
    expect(prunedPass.pinnedBytes).toBe(0);
    expect(snapshotHashes(db, path)).not.toContain(snapshotHashFor(v1));
    expect(snapshotHashes(db, path)).toContain(snapshotHashFor("one\ntwo\nthree\nversion 13"));
    expect(snapshotHashes(db, path)).toHaveLength(VACUUM_MAX_SNAPSHOTS_PER_PATH);
    expect(lineage.lineageFor(path, snapshotHashFor(v1))).toEqual([]);
  });
});
