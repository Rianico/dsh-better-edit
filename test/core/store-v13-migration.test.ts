/**
 * Store version 14 — packed lineage storage, the covering lease pin index and the version gate.
 *
 * The covering index is additive, so `ensureLineageTables` recreates it on every open (idempotent)
 * beside the `migrateForward` stamp chain ending at 14: the packed lineage rows stay in place and
 * every snapshot and lease row survives. A downgraded stamp re-enters `migrateForward` with no
 * legacy `line_lineage` table and changes nothing; a stamp newer than this build is still refused
 * without touching the file.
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

describe("store v15 — packed lineage migration and covering lease pin index", () => {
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
      expect(HASH_STORE_VERSION).toBe(16);
      expect(lease).toBeDefined();
      expect(lease?.retiredAt).toBeNull();
      expect(lineage.map((row) => row.anchor)).toEqual(hashes);
    });
  });

  it("re-runs the packed-lineage migration idempotently on a stamp-13 store", async () => {
    await withTempHome(async (home) => {
      const file = join(home, "v14-idempotent.ts");
      await writeFile(file, CONTENT, "utf-8");
      const hashes = await lineHashes(CONTENT, file);
      const store = (await loadHashStore()) as InternalHashStore;
      store.commitSnapshot({ path: file, content: CONTENT, hashes: [...hashes] });
      shutdownHashStore();

      const downgraded = rawConn();
      downgraded.prepare("UPDATE meta SET value = '13' WHERE key = 'version'").run();
      downgraded.close();

      for (let pass = 0; pass < 2; pass++) {
        const reopened = (await loadHashStore()) as InternalHashStore;
        expect(
          reopened.lineageFor(file, snapshotHashFor(CONTENT)).map((row) => row.anchor),
        ).toEqual(hashes);
        shutdownHashStore();
      }

      const check = rawConn();
      const stamp = check.prepare("SELECT value FROM meta WHERE key = 'version'").get() as {
        value: string;
      };
      const rows = check
        .prepare(
          "SELECT COUNT(*) AS n, COALESCE(SUM(length(lineage)), 0) AS bytes, MIN(lineage_mode) AS mode FROM file_snapshots WHERE path = ?",
        )
        .get(file) as { n: number; bytes: number; mode: string | null };
      const legacy = check
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'line_lineage'")
        .get();
      check.close();

      expect(stamp.value).toBe(String(HASH_STORE_VERSION));
      expect(rows).toEqual({ n: 1, bytes: 8, mode: "chunked" });
      expect(legacy).toBeUndefined();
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
