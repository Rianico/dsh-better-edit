/**
 * Ticket #361 — store version 13: the covering lease pin index `idx_leases_file_snapshot`.
 *
 * The delta is one additive index, so the migration is `ensureLineageTables` recreating it on every
 * open (idempotent) beside the `migrateForward` stamp 12 → 13: no data step, and every snapshot and
 * lease row survives in place. A stamp newer than this build is still refused without touching the
 * file.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { HASH_STORE_VERSION } from "../../src/constants.js";
import { DomainError } from "../../src/domain-errors.js";
import { loadHashStore, shutdownHashStore, type InternalHashStore } from "../../src/hash-store.js";
import { initHasher, lineHashes } from "../../src/hashline/index.js";
import { snapshotHashFor } from "../../src/snapshot-store/lineage-store.js";
import { hashStorePath } from "../../src/store-tenancy.js";
import { getWritableTempRoot } from "../support/fixtures.js";

beforeAll(async () => {
  await initHasher();
});

async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
  const tmpHome = await mkdtemp(join(await getWritableTempRoot(), "store-v13-migration-"));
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

const SESSION = "session-v13";
const CONTENT = "alpha\nbravo\ncharlie";

describe("store v13 — covering lease pin index", () => {
  it("rebuilds the index on a stamp-12 store and keeps the snapshot and lease rows", async () => {
    await withTempHome(async (home) => {
      const file = join(home, "v13-check.ts");
      await writeFile(file, CONTENT, "utf-8");
      const hashes = await lineHashes(CONTENT, file);

      const store = (await loadHashStore()) as InternalHashStore;
      store.commitSnapshot({
        path: file,
        content: CONTENT,
        hashes: [...hashes],
        leases: {
          sessionKey: SESSION,
          rows: hashes.map((hash, position) => ({ position, hash })),
        },
      });
      expect(store.leaseFor(SESSION, file, hashes[0]!)).toBeDefined();
      shutdownHashStore();

      const old = rawConn();
      old.exec("DROP INDEX IF EXISTS idx_leases_file_snapshot");
      old.prepare("UPDATE meta SET value = '12' WHERE key = 'version'").run();
      old.close();

      const reopened = (await loadHashStore()) as InternalHashStore;
      const lease = reopened.leaseFor(SESSION, file, hashes[0]!);
      const lineage = reopened.lineageFor(file, snapshotHashFor(CONTENT));
      shutdownHashStore();

      const check = rawConn();
      const indexNames = (
        check.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as {
          name: string;
        }[]
      ).map((index) => index.name);
      const stamp = check.prepare("SELECT value FROM meta WHERE key = 'version'").get() as {
        value: string;
      };
      check.close();

      expect(indexNames).toContain("idx_leases_file_snapshot");
      expect(stamp.value).toBe(String(HASH_STORE_VERSION));
      expect(HASH_STORE_VERSION).toBe(13);
      expect(lease).toBeDefined();
      expect(lease?.retiredAt).toBeNull();
      expect(lineage.map((row) => row.anchor)).toEqual(hashes);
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
