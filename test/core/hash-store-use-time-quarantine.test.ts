import { beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";

import { loadHashStore, openDatabaseAtPath, shutdownHashStore } from "../../src/hash-store.js";
import { hashStorePath } from "../../src/store-tenancy.js";
import { _resetConfigCache } from "../../src/store-config.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import { withTransaction } from "../../src/snapshot-store/txn.js";
import { withStoreScope } from "../../src/store-lifecycle-slot.js";
import { getWritableTempRoot } from "../support/fixtures.js";

type AnyFn = (...args: unknown[]) => unknown;
type StmtMethod = "get" | "all" | "run" | "iterate";

beforeAll(async () => {
  await initHasher();
});

function corruptError(): Error {
  return Object.assign(new Error("database disk image is malformed"), {
    code: "ERR_SQLITE_ERROR",
    errcode: 11,
  }) as Error;
}

function busyError(): Error {
  return Object.assign(new Error("database is locked"), {
    code: "ERR_SQLITE_ERROR",
    errcode: 5,
  }) as Error;
}

function captureThrow(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected function to throw");
}

async function withStoreDir(run: (dir: string, storePath: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(await getWritableTempRoot(), "usetime-"));
  vi.stubEnv("HOME", dir);
  vi.stubEnv("DSH_HOME", join(dir, ".dsh"));
  vi.stubEnv("XDG_CONFIG_HOME", "");
  _resetConfigCache();
  try {
    await run(dir, hashStorePath());
  } finally {
    shutdownHashStore();
    _resetConfigCache();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
}

async function quarantinedMain(storePath: string): Promise<string[]> {
  const dir = dirname(storePath);
  const prefix = `${basename(storePath)}.corrupt-`;
  return (await readdir(dir)).filter((name) => name.startsWith(prefix));
}

function seedProbe(db: DatabaseSync): void {
  db.exec("CREATE TABLE probe (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)");
  db.prepare("INSERT INTO probe (payload) VALUES (?)").run("seed");
}

function hasProbe(db: DatabaseSync): boolean {
  return (
    db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'probe'").get() !==
    undefined
  );
}

function probeRows(db: DatabaseSync): number {
  return (db.prepare("SELECT count(*) AS n FROM probe").get() as { n: number }).n;
}

describe("use-time corruption quarantine", () => {
  it("quarantines once on a guarded prepare corruption error and reopens fresh", async () => {
    await withStoreDir(async (_dir, storePath) => {
      const store = await loadHashStore();
      const db = openDatabaseAtPath(storePath)!;
      seedProbe(db);
      const corrupt = corruptError();
      const proto = DatabaseSync.prototype as unknown as Record<string, AnyFn>;
      const original = proto.prepare;
      proto.prepare = function patched(this: unknown, ...args: unknown[]) {
        if (args[0] === "SELECT 424242") throw corrupt;
        return original.apply(this, args);
      };
      try {
        expect(captureThrow(() => db.prepare("SELECT 424242"))).toBe(corrupt);
      } finally {
        proto.prepare = original;
      }
      const fresh = await loadHashStore();
      expect(fresh === store).toBe(false);
      const freshDb = openDatabaseAtPath(storePath)!;
      expect(freshDb === db).toBe(false);
      expect(await quarantinedMain(storePath)).toHaveLength(1);
      expect(hasProbe(freshDb)).toBe(false);
      expect(captureThrow(() => db.prepare("SELECT 1"))).toBeDefined();
      expect(await quarantinedMain(storePath)).toHaveLength(1);
    });
  });

  it("quarantines once on a guarded exec corruption error", async () => {
    await withStoreDir(async (_dir, storePath) => {
      await loadHashStore();
      const db = openDatabaseAtPath(storePath)!;
      seedProbe(db);
      const corrupt = corruptError();
      const proto = DatabaseSync.prototype as unknown as Record<string, AnyFn>;
      const original = proto.exec;
      proto.exec = function patched(this: unknown, ...args: unknown[]) {
        if (args[0] === "EXEC_CORRUPT") throw corrupt;
        return original.apply(this, args);
      };
      try {
        expect(captureThrow(() => db.exec("EXEC_CORRUPT"))).toBe(corrupt);
      } finally {
        proto.exec = original;
      }
      await loadHashStore();
      expect(await quarantinedMain(storePath)).toHaveLength(1);
      expect(hasProbe(openDatabaseAtPath(storePath)!)).toBe(false);
    });
  });

  it.each(["get", "all", "run"] as const)(
    "quarantines once on a guarded statement %s corruption error",
    async (method) => {
      await withStoreDir(async (_dir, storePath) => {
        await loadHashStore();
        const db = openDatabaseAtPath(storePath)!;
        seedProbe(db);
        const stmt = db.prepare(
          method === "run" ? "INSERT INTO probe (payload) VALUES (?)" : "SELECT 1 AS one",
        );
        const corrupt = corruptError();
        const proto = StatementSync.prototype as unknown as Record<string, AnyFn>;
        const original = proto[method];
        proto[method] = function patched() {
          throw corrupt;
        };
        try {
          const thrown = captureThrow(() =>
            method === "run"
              ? (stmt as unknown as Record<StmtMethod, AnyFn>)[method]("x")
              : (stmt as unknown as Record<StmtMethod, AnyFn>)[method](),
          );
          expect(thrown).toBe(corrupt);
        } finally {
          proto[method] = original;
        }
        await loadHashStore();
        expect(await quarantinedMain(storePath)).toHaveLength(1);
        expect(hasProbe(openDatabaseAtPath(storePath)!)).toBe(false);
      });
    },
  );

  it("quarantines once when guarded iteration throws during next()", async () => {
    await withStoreDir(async (_dir, storePath) => {
      await loadHashStore();
      const db = openDatabaseAtPath(storePath)!;
      seedProbe(db);
      const corrupt = corruptError();
      const proto = StatementSync.prototype as unknown as Record<string, AnyFn>;
      const originalIterate = proto.iterate;
      proto.iterate = function patched() {
        return Object.create({
          next() {
            throw corrupt;
          },
        }) as NodeJS.Iterator<Record<string, unknown>>;
      };
      try {
        const iterator = db.prepare("SELECT 1 AS one").iterate();
        expect(captureThrow(() => [...iterator])).toBe(corrupt);
      } finally {
        proto.iterate = originalIterate;
      }
      await loadHashStore();
      expect(await quarantinedMain(storePath)).toHaveLength(1);
      expect(hasProbe(openDatabaseAtPath(storePath)!)).toBe(false);
    });
  });

  it("two interleaved corruption failures arm one heal and both hear the original error", async () => {
    await withStoreDir(async (_dir, storePath) => {
      await loadHashStore();
      const db = openDatabaseAtPath(storePath)!;
      seedProbe(db);
      const first = db.prepare("SELECT count(*) AS n FROM probe");
      const second = db.prepare("SELECT count(*) AS n FROM probe");
      const corrupt = corruptError();
      const proto = StatementSync.prototype as unknown as Record<string, AnyFn>;
      const original = proto.get;
      proto.get = function patched() {
        throw corrupt;
      };
      let firstThrown: unknown;
      let secondThrown: unknown;
      try {
        firstThrown = captureThrow(() => first.get());
        secondThrown = captureThrow(() => second.get());
      } finally {
        proto.get = original;
      }
      expect(firstThrown).toBe(corrupt);
      expect(secondThrown).toBe(corrupt);
      await loadHashStore();
      expect(await quarantinedMain(storePath)).toHaveLength(1);
      expect(hasProbe(openDatabaseAtPath(storePath)!)).toBe(false);
    });
  });

  it("passes non-corruption SQL and busy failures through without quarantining", async () => {
    await withStoreDir(async (_dir, storePath) => {
      await loadHashStore();
      const db = openDatabaseAtPath(storePath)!;
      seedProbe(db);

      expect(captureThrow(() => db.prepare("SELECT * FROM missing_table_xyz").get())).toBeDefined();
      expect(captureThrow(() => db.exec("THIS IS NOT SQL"))).toBeDefined();
      db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("dup", "1");
      const constraint = captureThrow(() =>
        db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("dup", "1"),
      );
      expect(String((constraint as Error).message)).toMatch(/constraint/i);

      const busy = busyError();
      const proto = StatementSync.prototype as unknown as Record<string, AnyFn>;
      const original = proto.get;
      proto.get = function patched() {
        throw busy;
      };
      try {
        expect(captureThrow(() => db.prepare("SELECT 1 AS one").get())).toBe(busy);
      } finally {
        proto.get = original;
      }

      expect(await quarantinedMain(storePath)).toHaveLength(0);
      expect(probeRows(db)).toBe(1);
    });
  });

  it("a stale handle on a closed store never quarantines, and open/close still work", async () => {
    await withStoreDir(async (_dir, storePath) => {
      await loadHashStore();
      const stale = openDatabaseAtPath(storePath)!;
      seedProbe(stale);
      shutdownHashStore();
      expect(openDatabaseAtPath(storePath)).toBeUndefined();
      const thrown = captureThrow(() => stale.prepare("SELECT 1").get());
      expect(thrown).toBeDefined();
      expect(await quarantinedMain(storePath)).toHaveLength(0);
      const reopened = await loadHashStore();
      expect(openDatabaseAtPath(storePath)).toBeDefined();
      expect(hasProbe(openDatabaseAtPath(storePath)!)).toBe(true);
      expect(probeRows(openDatabaseAtPath(storePath)!)).toBe(1);
      expect(reopened).toBeDefined();
    });
  });

  it("heals inside an active store scope without deadlocking the slot", async () => {
    await withStoreDir(async (_dir, storePath) => {
      await loadHashStore();
      const db = openDatabaseAtPath(storePath)!;
      seedProbe(db);
      const corrupt = corruptError();
      const proto = StatementSync.prototype as unknown as Record<string, AnyFn>;
      const original = proto.get;
      proto.get = function patched() {
        throw corrupt;
      };
      try {
        await withStoreScope(storePath, async () => {
          expect(captureThrow(() => db.prepare("SELECT 1 AS one").get())).toBe(corrupt);
          proto.get = original;
          const fresh = await loadHashStore();
          expect(fresh).toBeDefined();
        });
      } finally {
        proto.get = original;
      }
      expect(await quarantinedMain(storePath)).toHaveLength(1);
      expect(hasProbe(openDatabaseAtPath(storePath)!)).toBe(false);
    });
  });

  it("keeps one guarded handle identity for cache keys and preserves transactions", async () => {
    await withStoreDir(async (_dir, storePath) => {
      const store = await loadHashStore();
      const db = openDatabaseAtPath(storePath)!;
      expect(openDatabaseAtPath(storePath) === db).toBe(true);
      expect((await loadHashStore()) === store).toBe(true);
      seedProbe(db);
      withTransaction(db, () => {
        db.prepare("INSERT INTO probe (payload) VALUES (?)").run("committed");
      });
      expect(probeRows(db)).toBe(2);
      expect(
        captureThrow(() =>
          withTransaction(db, () => {
            db.prepare("INSERT INTO probe (payload) VALUES (?)").run("rolled-back");
            throw new Error("rollback probe");
          }),
        ),
      ).toMatchObject({ message: "rollback probe" });
      expect(probeRows(db)).toBe(2);
      expect(db.isTransaction).toBe(false);
    });
  });
});
