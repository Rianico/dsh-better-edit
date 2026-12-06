/**
 * Copy-forward from a source with an uncheckpointed WAL.
 *
 * The source's `-wal` holds a committed row that exists nowhere in the main file yet. A real
 * adopter must snapshot the WAL-inclusive view (`VACUUM INTO`) without checkpointing or
 * rewriting the source: the row arrives, and both the source DB and its WAL stay byte-identical
 * while the writer connection is still open.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";

import { loadHashStore, loadServedStore, shutdownHashStore } from "../../src/hash-store.js";
import { hashStoreDir, hashStorePath, storeFileNameFor } from "../../src/store-tenancy.js";
import { _resetConfigCache } from "../../src/store-config.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import { sha256 } from "../support/store-seed.js";

const SESSION = "hot-wal-session";
const HOT_SESSION = "hot-wal-writer";

beforeAll(async () => {
  await initHasher();
});

let workspace: string | undefined;

function makeWorkspace(prefix: string): string {
  workspace = mkdtempSync(join(tmpdir(), prefix));
  return workspace;
}

function withHome(home: string): void {
  vi.stubEnv("HOME", home);
  vi.stubEnv("DSH_HOME", join(home, ".dsh"));
  vi.stubEnv("XDG_CONFIG_HOME", "");
  vi.stubEnv("DSH_BETTER_EDIT_STORE_DIR", undefined);
  _resetConfigCache();
}

afterEach(() => {
  shutdownHashStore();
  vi.unstubAllEnvs();
  _resetConfigCache();
  if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true });
  workspace = undefined;
});

function restamp(path: string, stamp: number): void {
  const db = new DatabaseSync(path);
  try {
    db.prepare("UPDATE meta SET value = ? WHERE key = 'version'").run(String(stamp));
  } finally {
    db.close();
  }
}

describe("copy-forward from a hot WAL source", () => {
  it("adopts the uncheckpointed row and leaves the source DB and WAL byte-identical", async () => {
    const ws = makeWorkspace("store-hot-wal-");
    withHome(ws);
    const filePath = join(ws, "f.ts");
    writeFileSync(filePath, "a\n");

    const store = await loadHashStore(ws);
    store.writeUndo(filePath, {
      content: "a\n",
      bom: "",
      ending: "\n",
      hashes: ["a001"],
      resultContent: "b\n",
      snapshotHash: null,
      sessionId: SESSION,
    });
    await (await loadServedStore(ws)).upsertServed(SESSION, filePath, JSON.stringify(["a001"]));
    shutdownHashStore();

    const current = hashStorePath(ws);
    const source = join(hashStoreDir(ws), storeFileNameFor(10));
    renameSync(current, source);
    restamp(source, 10);

    const writer = new DatabaseSync(source);
    try {
      writer.exec("PRAGMA journal_mode = WAL");
      writer
        .prepare(
          "INSERT INTO served_session_meta (session_id, file_path, hashes, updated_at) " +
            "VALUES (?, ?, ?, ?) ON CONFLICT(session_id, file_path) DO UPDATE SET " +
            "hashes = excluded.hashes, updated_at = excluded.updated_at",
        )
        .run(HOT_SESSION, filePath, JSON.stringify(["hotA"]), Date.now());

      const wal = `${source}-wal`;
      expect(existsSync(wal)).toBe(true);
      expect(statSync(wal).size).toBeGreaterThan(0);
      const dbBefore = sha256(source);
      const walBefore = sha256(wal);

      await loadHashStore(ws);
      const served = await loadServedStore(ws);
      expect(served.getServed(SESSION, filePath)).toEqual(["a001"]);
      expect(served.getServed(HOT_SESSION, filePath)).toEqual(["hotA"]);
      const upgraded = await loadHashStore(ws);
      expect(upgraded.getFileUndo(filePath, SESSION)?.content).toBe("a\n");
      shutdownHashStore();

      expect(sha256(source)).toBe(dbBefore);
      expect(sha256(wal)).toBe(walBefore);
      expect(existsSync(wal)).toBe(true);
    } finally {
      writer.close();
    }
  });
});
