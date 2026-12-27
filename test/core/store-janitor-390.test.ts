import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initHasher } from "../../src/hashline/hash-assign.js";
import { ensureLineageTables } from "../../src/snapshot-store/lineage-store.js";
import { snapshotEpochPrefix } from "../../src/snapshot-store/epoch.js";
import { HASH_STORE_VERSION } from "../../src/constants.js";
import {
  activeLeaseCutoff,
  retiredGraceCutoff,
  LEASE_ACTIVE_TTL_MS,
} from "../../src/lease-expiry.js";
import {
  createDbJanitorStoreFace,
  runJanitorPass,
  JANITOR_LAST_RUN_META_KEY,
  type JanitorDeps,
  type JanitorSettings,
  type JanitorStoreFace,
} from "../../src/store-janitor.js";

beforeAll(async () => {
  await initHasher();
});

const NOW = 10_000_000_000;
const CURRENT = `${snapshotEpochPrefix()}cur`;
const FOREIGN = "0:0:foreign";

const settings = (patch: Partial<JanitorSettings> = {}): JanitorSettings => ({
  janitor: "on",
  janitorIntervalMs: 86_400_000,
  janitorBatchSize: 64,
  undo_ttl_s: 3600,
  ...patch,
});
const clockAt = (t: number) => ({ now: () => t });

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function newDb(): { db: DatabaseSync; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "janitor390-"));
  dirs.push(dir);
  const path = join(dir, "runtime", "ws-abc", "hash-store-v13.sqlite");
  mkdirSync(join(dir, "runtime", "ws-abc"), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  ensureLineageTables(db);
  db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  db.exec(
    "CREATE TABLE IF NOT EXISTS file_undo (" +
      "path TEXT NOT NULL, session_id TEXT NOT NULL, updated_at INTEGER NOT NULL, " +
      "PRIMARY KEY (session_id, path))",
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS served_session_meta (" +
      "session_id TEXT NOT NULL, file_path TEXT NOT NULL, hashes TEXT NOT NULL, " +
      "updated_at INTEGER NOT NULL, PRIMARY KEY (session_id, file_path))",
  );
  return { db, path };
}

function insertSnapshot(db: DatabaseSync, hash: string, lineage = true): void {
  const info = db
    .prepare(
      "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed) " +
        "VALUES (?, ?, 1, 1, 1)",
    )
    .run("/file.ts", hash);
  if (lineage) {
    db.prepare(
      "INSERT INTO line_lineage (snapshot_id, line_number, line_id, canon_hash, anchor) " +
        "VALUES (?, 1, 1, 'canon', 'AAAA')",
    ).run(Number(info.lastInsertRowid));
  }
}

function insertLease(
  db: DatabaseSync,
  anchor: string,
  snap: string,
  updatedAt: number,
  retiredAt: number | null = null,
): void {
  db.prepare(
    "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, " +
      "served_snapshot_hash, served_line_number, updated_at, retired_at) " +
      "VALUES ('s', '/file.ts', ?, 1, 'canon', ?, 1, ?, ?)",
  ).run(anchor, snap, updatedAt, retiredAt);
}

function count(db: DatabaseSync, sql: string): number {
  const row = db.prepare(sql).get() as { n: number };
  return Number(row.n);
}

function meta(db: DatabaseSync): string | undefined {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(JANITOR_LAST_RUN_META_KEY) as
    | { value: string }
    | undefined;
  return row?.value;
}

describe("janitor pass (#390)", () => {
  it("deletes each applicable family once and reports per-family counts", async () => {
    const { db } = newDb();
    try {
      insertSnapshot(db, CURRENT);
      insertSnapshot(db, FOREIGN);
      insertSnapshot(db, `${snapshotEpochPrefix()}dangling`, false);
      const cutoff = activeLeaseCutoff(NOW);
      insertLease(db, "expired-active", CURRENT, cutoff - 1);
      insertLease(db, "retired-old", CURRENT, cutoff, retiredGraceCutoff(NOW) - 1);
      insertLease(db, "foreign-lease", FOREIGN, NOW);
      insertLease(db, "dangling-lease", `${snapshotEpochPrefix()}missing`, NOW);
      insertLease(db, "kept-lease", CURRENT, NOW);
      db.prepare("INSERT INTO file_undo (path, session_id, updated_at) VALUES ('/a', 's', ?)").run(
        NOW - 3_600_000 - 1,
      );
      db.prepare("INSERT INTO file_undo (path, session_id, updated_at) VALUES ('/b', 's', ?)").run(
        NOW,
      );
      db.prepare(
        "INSERT INTO served_session_meta (session_id, file_path, hashes, updated_at) VALUES ('s','/old','[]',?)",
      ).run(cutoff - 1);
      db.prepare(
        "INSERT INTO served_session_meta (session_id, file_path, hashes, updated_at) VALUES ('s','/new','[]',?)",
      ).run(NOW);

      const outcome = await runJanitorPass(createDbJanitorStoreFace(db), clockAt(NOW), settings());
      expect(outcome.ran).toBe(true);
      expect(outcome.reason).toBe("ran");
      expect(outcome.deepCheckFailed).toBe(false);
      expect(outcome.rebuilt).toBe(false);
      expect(outcome.counts).toEqual({
        expiredActiveLeases: 1,
        retiredPastGraceLeases: 1,
        foreignGenerationLeases: 1,
        foreignGenerationSnapshots: 1,
        danglingLeases: 1,
        danglingSnapshots: 1,
        expiredUndo: 1,
        expiredServedMeta: 1,
      });
      expect(meta(db)).toBe(String(NOW));
      expect(count(db, "SELECT count(*) AS n FROM served_leases")).toBe(1);
      expect(count(db, "SELECT count(*) AS n FROM file_snapshots")).toBe(1);
      expect(count(db, "SELECT count(*) AS n FROM file_undo")).toBe(1);
      expect(count(db, "SELECT count(*) AS n FROM served_session_meta")).toBe(1);
    } finally {
      db.close();
    }
  });

  it("batch bounds: no delete statement removes more than janitorBatchSize rows", async () => {
    const { db } = newDb();
    try {
      insertSnapshot(db, CURRENT);
      const cutoff = activeLeaseCutoff(NOW);
      for (let i = 0; i < 150; i++) insertLease(db, `a${i}`, CURRENT, cutoff - 1);
      const face = createDbJanitorStoreFace(db);
      const batchReturns: number[] = [];
      const wrapped: JanitorStoreFace = {
        ...face,
        deleteBatched: (table, pred, size) => {
          const n = face.deleteBatched(table, pred, size);
          batchReturns.push(n);
          return n;
        },
      };
      const outcome = await runJanitorPass(
        wrapped,
        clockAt(NOW),
        settings({ janitorBatchSize: 64 }),
      );
      expect(outcome.reason).toBe("ran");
      expect(outcome.counts.expiredActiveLeases).toBe(150);
      expect(batchReturns.length).toBeGreaterThanOrEqual(3);
      expect(Math.max(...batchReturns)).toBeLessThanOrEqual(64);
      expect(count(db, "SELECT count(*) AS n FROM served_leases")).toBe(0);
    } finally {
      db.close();
    }
  });

  it("throttle persists across reopen (new connection/process face); due again after interval", async () => {
    const { db, path } = newDb();
    insertLease(db, "kept", CURRENT, NOW);
    let outcome = await runJanitorPass(createDbJanitorStoreFace(db), clockAt(NOW), settings());
    expect(outcome.reason).toBe("ran");
    db.close();

    const db2 = new DatabaseSync(path);
    try {
      expect(meta(db2)).toBe(String(NOW));
      outcome = await runJanitorPass(
        createDbJanitorStoreFace(db2),
        clockAt(NOW + 1000),
        settings(),
      );
      expect(outcome).toMatchObject({ ran: false, reason: "throttled" });
      expect(meta(db2)).toBe(String(NOW));
      outcome = await runJanitorPass(
        createDbJanitorStoreFace(db2),
        clockAt(NOW + 86_400_000),
        settings(),
      );
      expect(outcome.reason).toBe("ran");
      expect(meta(db2)).toBe(String(NOW + 86_400_000));
    } finally {
      db2.close();
    }
  });

  it("off does not delete and does not mark; reason is distinct from throttled/ran", async () => {
    const { db } = newDb();
    try {
      insertSnapshot(db, CURRENT);
      insertLease(db, "a", CURRENT, activeLeaseCutoff(NOW) - 1);
      const outcome = await runJanitorPass(
        createDbJanitorStoreFace(db),
        clockAt(NOW),
        settings({ janitor: "off" }),
      );
      expect(outcome).toMatchObject({ ran: false, reason: "off" });
      expect(meta(db)).toBeUndefined();
      expect(count(db, "SELECT count(*) AS n FROM served_leases")).toBe(1);
    } finally {
      db.close();
    }
  });

  it("a failed run does not mark the throttle stamp and never throws", async () => {
    const { db } = newDb();
    try {
      insertSnapshot(db, CURRENT);
      const real = createDbJanitorStoreFace(db);
      let calls = 0;
      const flaky: JanitorStoreFace = {
        ...real,
        deleteBatched: (t, p, s) => {
          calls++;
          if (calls === 2) throw new Error("boom");
          return real.deleteBatched(t, p, s);
        },
      };
      const outcome = await runJanitorPass(flaky, clockAt(NOW), settings());
      expect(outcome).toMatchObject({ ran: false, reason: "failed" });
      expect(meta(db)).toBeUndefined();
      const again = await runJanitorPass(createDbJanitorStoreFace(db), clockAt(NOW), settings());
      expect(again.reason).toBe("ran");
      expect(meta(db)).toBe(String(NOW));
    } finally {
      db.close();
    }
  });

  it("a throwing store face yields a failed outcome instead of throwing", async () => {
    const broken: JanitorStoreFace = {
      getMeta: () => {
        throw new Error("nope");
      },
      setMeta: () => {},
      deleteBatched: () => 0,
      deepCheck: () => true,
    };
    const outcome = await runJanitorPass(broken, clockAt(NOW), settings());
    expect(outcome).toMatchObject({ ran: false, reason: "failed" });
  });

  it("marks before the deep check; unhealthy deep check routes to rebuild and reports it", async () => {
    const { db } = newDb();
    try {
      const events: string[] = [];
      let metaAtRebuild: string | undefined;
      const deps: JanitorDeps = {
        deepCheck: () => {
          events.push("deep");
          return false;
        },
        rebuild: () => {
          events.push("rebuild");
          metaAtRebuild = meta(db);
          return true;
        },
      };
      const outcome = await runJanitorPass(
        createDbJanitorStoreFace(db),
        clockAt(NOW),
        settings(),
        deps,
      );
      expect(outcome).toMatchObject({
        ran: true,
        reason: "ran",
        deepCheckFailed: true,
        rebuilt: true,
      });
      expect(events).toEqual(["deep", "rebuild"]);
      expect(metaAtRebuild).toBe(String(NOW));
      expect(meta(db)).toBe(String(NOW));
    } finally {
      db.close();
    }
  });

  it("a throwing rebuild seam reads as not rebuilt and the pass still completes", async () => {
    const { db } = newDb();
    try {
      const outcome = await runJanitorPass(createDbJanitorStoreFace(db), clockAt(NOW), settings(), {
        deepCheck: () => false,
        rebuild: () => {
          throw new Error("rebuild exploded");
        },
      });
      expect(outcome).toMatchObject({ ran: true, deepCheckFailed: true, rebuilt: false });
    } finally {
      db.close();
    }
  });

  it("a non-finite throttle stamp is treated as never-run (due)", async () => {
    const { db } = newDb();
    try {
      db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run(
        JANITOR_LAST_RUN_META_KEY,
        "not-a-number",
      );
      const outcome = await runJanitorPass(
        createDbJanitorStoreFace(db),
        clockAt(NOW),
        settings({ janitorIntervalMs: 86_400_000 }),
      );
      expect(outcome).toMatchObject({ ran: true, reason: "ran" });
    } finally {
      db.close();
    }
  });

  it("a corruption-class throwing deep check is a failed check and routes to rebuild", async () => {
    const { db } = newDb();
    try {
      const corrupt = Object.assign(new Error("database disk image is malformed"), {
        errcode: 11,
      });
      const outcome = await runJanitorPass(createDbJanitorStoreFace(db), clockAt(NOW), settings(), {
        deepCheck: () => {
          throw corrupt;
        },
        rebuild: () => true,
      });
      expect(outcome).toMatchObject({
        ran: true,
        deepCheckFailed: true,
        deepCheckTransientError: false,
        rebuilt: true,
      });
    } finally {
      db.close();
    }
  });

  it("a transient throwing deep check is a distinct non-heal outcome: no rebuild, no compaction", async () => {
    const { db } = newDb();
    try {
      let rebuildCalls = 0;
      let compactCalls = 0;
      const face = createDbJanitorStoreFace(db);
      const wrapped: JanitorStoreFace = {
        ...face,
        compact: () => {
          compactCalls++;
          return face.compact!();
        },
      };
      const outcome = await runJanitorPass(wrapped, clockAt(NOW), settings(), {
        deepCheck: () => {
          throw new Error("database is locked");
        },
        rebuild: () => {
          rebuildCalls++;
          return true;
        },
      });
      expect(outcome).toMatchObject({
        ran: true,
        deepCheckFailed: false,
        deepCheckTransientError: true,
        rebuilt: false,
      });
      expect(outcome.compaction.reason).toBe("skipped");
      expect(rebuildCalls).toBe(0);
      expect(compactCalls).toBe(0);
    } finally {
      db.close();
    }
  });

  it("a failed pass reports a contained notice with the sanitized error and keeps it on the outcome", async () => {
    const { db } = newDb();
    try {
      const notices: string[] = [];
      const real = createDbJanitorStoreFace(db);
      const broken: JanitorStoreFace = {
        ...real,
        deleteBatched: () => {
          throw new Error("boom\nwith\tcontrols");
        },
      };
      const outcome = await runJanitorPass(broken, clockAt(NOW), settings(), {
        notice: (m) => notices.push(m),
      });
      expect(outcome).toMatchObject({ ran: false, reason: "failed", error: "boom with controls" });
      expect(notices).toEqual(["dsh-better-edit: janitor pass failed: boom with controls"]);
      expect(meta(db)).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("single-flight: a concurrent pass on the same store does not run", async () => {
    const { db } = newDb();
    try {
      let release!: (v: boolean) => void;
      const gate = new Promise<boolean>((resolve) => {
        release = resolve;
      });
      const face = createDbJanitorStoreFace(db);
      const first = runJanitorPass(face, clockAt(NOW), settings(), {
        deepCheck: () => false,
        rebuild: () => gate,
      });
      const second = await runJanitorPass(face, clockAt(NOW), settings());
      expect(second).toMatchObject({ ran: false, reason: "in-flight" });
      release(true);
      const firstOutcome = await first;
      expect(firstOutcome).toMatchObject({ ran: true, reason: "ran", rebuilt: true });
    } finally {
      db.close();
    }
  });

  it("no schema bump and the janitor stamp lands beside preserved identity meta", async () => {
    const { db } = newDb();
    try {
      expect(HASH_STORE_VERSION).toBe(13);
      // HACK: Seed the identity anchors the stamp must not disturb, then run a
      // HACK: real pass: anchor_generation and version survive byte-identical,
      // HACK: and the janitor stamp lands beside them under its own key.
      db.exec("INSERT INTO meta (key, value) VALUES ('anchor_generation', '7'), ('version', '13')");
      await runJanitorPass(createDbJanitorStoreFace(db), clockAt(NOW), settings());
      const anchor = db.prepare("SELECT value FROM meta WHERE key = 'anchor_generation'").get() as {
        value: string;
      };
      const version = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as {
        value: string;
      };
      expect(anchor.value).toBe("7");
      expect(version.value).toBe("13");
      expect(meta(db)).toBe(String(NOW));
      expect(JANITOR_LAST_RUN_META_KEY).not.toBe("anchor_generation");
      expect(JANITOR_LAST_RUN_META_KEY).not.toBe("version");
    } finally {
      db.close();
    }
  });

  it("undo_ttl_s=-1 keeps undo rows forever in the pass", async () => {
    const { db } = newDb();
    try {
      db.prepare("INSERT INTO file_undo (path, session_id, updated_at) VALUES ('/a','s',1)").run();
      const outcome = await runJanitorPass(
        createDbJanitorStoreFace(db),
        clockAt(NOW),
        settings({ undo_ttl_s: -1 }),
      );
      expect(outcome.counts.expiredUndo).toBe(0);
      expect(count(db, "SELECT count(*) AS n FROM file_undo")).toBe(1);
    } finally {
      db.close();
    }
  });

  it("exports the 7-day served-meta TTL constant consistency (LEASE_ACTIVE_TTL_MS used as cutoff)", () => {
    expect(activeLeaseCutoff(NOW)).toBe(NOW - LEASE_ACTIVE_TTL_MS);
  });
});
