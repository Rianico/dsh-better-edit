/**
 * Ticket #340 — store version 12: the `outline_folds` column on `served_session_meta`.
 *
 * The delta is one nullable column, so the migration is additive: `ensureSchema` backfills it,
 * `migrateForward` stamps 11 → 12, and every served row survives in place. A stamp newer than this
 * build is still refused without touching the file.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { HASH_STORE_VERSION } from "../../src/constants.js";
import { DomainError } from "../../src/domain-errors.js";
import { loadHashStore, loadServedStore, shutdownHashStore } from "../../src/hash-store.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import { hashStorePath } from "../../src/store-tenancy.js";
import { getWritableTempRoot } from "../support/fixtures.js";

beforeAll(async () => {
  await initHasher();
});

async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
  const tmpHome = await mkdtemp(join(await getWritableTempRoot(), "store-v12-migration-"));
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

function rawConn(): DatabaseSync {
  const db = new DatabaseSync(hashStorePath(), { defensive: false } as never);
  db.exec("PRAGMA busy_timeout = 1000");
  return db;
}

const SESSION = "session-v12";
const FILE = "/tmp/v12-check.ts";

describe("store v12 — outline_folds migration", () => {
  it("migrates a stamp-11 store and keeps the served row, cards and stamps 12", async () => {
    await withTempHome(async () => {
      const store = await loadServedStore();
      store.upsertServed(SESSION, FILE, JSON.stringify(["AAAA", "BBBB"]));
      store.upsertCards(SESSION, FILE, JSON.stringify([1]));
      store.upsertOutlineFolds(SESSION, FILE, JSON.stringify([{ startLine: 2, endLine: 2 }]));
      shutdownHashStore();

      const old = rawConn();
      old.exec("ALTER TABLE served_session_meta DROP COLUMN outline_folds");
      old.prepare("UPDATE meta SET value = '11' WHERE key = 'version'").run();
      old.close();

      const reopened = await loadServedStore();
      expect(reopened.getServed(SESSION, FILE)).toEqual(["AAAA", "BBBB"]);
      expect([...reopened.getCards(SESSION, FILE)]).toEqual([1]);
      expect(reopened.getOutlineFolds(SESSION, FILE)).toEqual([]);
      shutdownHashStore();

      const check = rawConn();
      const columns = check.prepare("PRAGMA table_info(served_session_meta)").all() as {
        name: string;
      }[];
      const stamp = check.prepare("SELECT value FROM meta WHERE key = 'version'").get() as {
        value: string;
      };
      check.close();

      expect(columns.some((column) => column.name === "outline_folds")).toBe(true);
      expect(stamp.value).toBe(String(HASH_STORE_VERSION));
      expect(HASH_STORE_VERSION).toBeGreaterThanOrEqual(12);
    });
  });

  it("refuses a store stamped newer than this build without writing", async () => {
    await withTempHome(async () => {
      await loadHashStore();
      shutdownHashStore();

      const raw = rawConn();
      raw
        .prepare("UPDATE meta SET value = ? WHERE key = 'version'")
        .run(String(HASH_STORE_VERSION + 1));
      raw.close();

      const failure = await loadHashStore().then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(DomainError);
      expect((failure as DomainError).code).toBe("E_STORE_NEWER_VERSION");
    });
  });
});
