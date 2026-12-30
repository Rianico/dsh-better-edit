import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initHasher } from "../../src/hashline/hash-assign.js";
import { ensureLineageTables } from "../../src/snapshot-store/lineage-store.js";
import { packedLineageBlob } from "../support/packed-lineage.js";
import { snapshotEpochPrefix } from "../../src/snapshot-store/epoch.js";
import { activeLeaseCutoff } from "../../src/lease-expiry.js";
import { janitorNoticeMessage } from "../../src/notice-channel.js";
import {
  COMPACTION_BUSY_TIMEOUT_MS,
  COMPACTION_MIN_FREE_BYTES,
  createDbCompactionFace,
  compactStore,
  type CompactionStoreFace,
} from "../../src/store-compaction.js";
import {
  createDbJanitorStoreFace,
  runJanitorPass,
  type JanitorDeps,
  type JanitorSettings,
  type JanitorStoreFace,
} from "../../src/store-janitor.js";

beforeAll(async () => {
  await initHasher();
});

const NOW = 10_000_000_000;
const CURRENT = `${snapshotEpochPrefix()}cur`;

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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function newDb(): { db: DatabaseSync; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "janitor391-"));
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

function insertSnapshot(db: DatabaseSync, hash: string): void {
  db.prepare(
    "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, lineage) " +
      "VALUES (?, ?, 1, 1, 1, ?)",
  ).run("/file.ts", hash, packedLineageBlob(["AAAA"], [1], [0], [null]));
}

function insertLease(db: DatabaseSync, anchor: string, updatedAt: number): void {
  db.prepare(
    "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, " +
      "served_snapshot_hash, served_line_number, updated_at, retired_at) " +
      "VALUES ('s', '/file.ts', ?, 1, 'canon', ?, 1, ?, NULL)",
  ).run(anchor, CURRENT, updatedAt);
}

function busyTimeoutOf(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA busy_timeout").get() as Record<string, number>;
  return Number(Object.values(row)[0]);
}

function churnFreePages(db: DatabaseSync, chunks: number): void {
  db.exec("CREATE TABLE IF NOT EXISTS blob_churn (data BLOB NOT NULL)");
  const insert = db.prepare("INSERT INTO blob_churn VALUES (zeroblob(524288))");
  for (let i = 0; i < chunks; i++) insert.run();
  db.exec("DELETE FROM blob_churn");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
}

interface FakeState {
  pageSize: number;
  pageCount: number;
  freelistCount: number;
  inTransaction: boolean;
  timeout: number;
  vacuumCalls: number;
  timeoutDuringVacuum: number | undefined;
  vacuumError: Error | null;
  shrinkOnVacuum: boolean;
}

function fakeCompactionFace(patch: Partial<FakeState> = {}): {
  face: CompactionStoreFace;
  state: FakeState;
} {
  const state: FakeState = {
    pageSize: 4096,
    pageCount: 1024,
    freelistCount: 0,
    inTransaction: false,
    timeout: 5000,
    vacuumCalls: 0,
    timeoutDuringVacuum: undefined,
    vacuumError: null,
    shrinkOnVacuum: false,
    ...patch,
  };
  const face: CompactionStoreFace = {
    isInTransaction: () => state.inTransaction,
    pageSize: () => state.pageSize,
    pageCount: () => state.pageCount,
    freelistCount: () => state.freelistCount,
    getBusyTimeout: () => state.timeout,
    setBusyTimeout: (ms) => {
      state.timeout = ms;
    },
    vacuum: () => {
      state.vacuumCalls++;
      state.timeoutDuringVacuum = state.timeout;
      if (state.vacuumError) throw state.vacuumError;
      if (state.shrinkOnVacuum) {
        state.pageCount -= state.freelistCount;
        state.freelistCount = 0;
      }
    },
  };
  return { face, state };
}

describe("compaction gate matrix through the compaction face (#391)", () => {
  it("no free pages: reports no-free-pages and never vacuums", () => {
    const { face, state } = fakeCompactionFace({ freelistCount: 0 });
    const outcome = compactStore(face);
    expect(outcome.reason).toBe("no-free-pages");
    expect(outcome.reclaimedBytes).toBe(0);
    expect(state.vacuumCalls).toBe(0);
  });

  it("below 1 MiB free: below-threshold even at a 50% free share", () => {
    const { face, state } = fakeCompactionFace({ pageCount: 256, freelistCount: 128 });
    expect(state.freelistCount * state.pageSize).toBeLessThan(COMPACTION_MIN_FREE_BYTES);
    const outcome = compactStore(face);
    expect(outcome.reason).toBe("below-threshold");
    expect(outcome.bytesBefore).toBe(256 * 4096);
    expect(state.vacuumCalls).toBe(0);
  });

  it("below the 25% ratio: below-threshold even above 1 MiB free", () => {
    const { face, state } = fakeCompactionFace({ pageCount: 4096, freelistCount: 512 });
    const outcome = compactStore(face);
    expect(outcome.reason).toBe("below-threshold");
    expect(state.vacuumCalls).toBe(0);
  });

  it("at the exact boundary: vacuums, reports reclaimed bytes, restores the busy timeout", () => {
    const { face, state } = fakeCompactionFace({
      pageCount: 1024,
      freelistCount: 256,
      shrinkOnVacuum: true,
    });
    const outcome = compactStore(face);
    expect(outcome.reason).toBe("completed");
    expect(outcome.bytesBefore).toBe(1024 * 4096);
    expect(outcome.bytesAfter).toBe(768 * 4096);
    expect(outcome.reclaimedBytes).toBe(256 * 4096);
    expect(outcome.reclaimedBytes).toBeGreaterThanOrEqual(COMPACTION_MIN_FREE_BYTES);
    expect(state.vacuumCalls).toBe(1);
    expect(state.timeoutDuringVacuum).toBe(COMPACTION_BUSY_TIMEOUT_MS);
    expect(state.timeout).toBe(5000);
  });

  it("in transaction: defers without vacuuming or touching the timeout", () => {
    const { face, state } = fakeCompactionFace({ inTransaction: true, freelistCount: 512 });
    const outcome = compactStore(face);
    expect(outcome.reason).toBe("in-transaction");
    expect(state.vacuumCalls).toBe(0);
    expect(state.timeout).toBe(5000);
  });

  it("busy vacuum: reports busy, restores the timeout, and never throws", () => {
    const busy = new Error("database is locked") as Error & { errcode?: number };
    busy.errcode = 5;
    const { face, state } = fakeCompactionFace({
      pageCount: 1024,
      freelistCount: 512,
      vacuumError: busy,
    });
    let outcome: ReturnType<typeof compactStore> | undefined;
    expect(() => {
      outcome = compactStore(face);
    }).not.toThrow();
    expect(outcome?.reason).toBe("busy");
    expect(outcome?.reclaimedBytes).toBe(0);
    expect(state.timeoutDuringVacuum).toBe(COMPACTION_BUSY_TIMEOUT_MS);
    expect(state.timeout).toBe(5000);
  });

  it("busy-timeout restore failure after a successful vacuum downgrades the outcome to failed", () => {
    const { face, state } = fakeCompactionFace({
      pageCount: 1024,
      freelistCount: 256,
      shrinkOnVacuum: true,
    });
    const realSet = face.setBusyTimeout;
    face.setBusyTimeout = (ms) => {
      if (ms === 5000) throw new Error("restore exploded");
      realSet(ms);
    };
    const outcome = compactStore(face);
    expect(outcome.reason).toBe("failed");
    expect(state.vacuumCalls).toBe(1);
    // HACK: the vacuum physically ran; the store was observably left under the 250 ms budget
    expect(outcome.reclaimedBytes).toBe(256 * 4096);
    expect(state.timeout).toBe(COMPACTION_BUSY_TIMEOUT_MS);
  });

  it("busy-timeout restore failure on the vacuum-error path downgrades busy to failed", () => {
    const busy = new Error("database is locked") as Error & { errcode?: number };
    busy.errcode = 5;
    const { face, state } = fakeCompactionFace({
      pageCount: 1024,
      freelistCount: 256,
      vacuumError: busy,
    });
    const realSet = face.setBusyTimeout;
    face.setBusyTimeout = (ms) => {
      if (ms === 5000) throw new Error("restore exploded");
      realSet(ms);
    };
    const outcome = compactStore(face);
    expect(outcome.reason).toBe("failed");
    expect(state.vacuumCalls).toBe(1);
    expect(state.timeout).toBe(COMPACTION_BUSY_TIMEOUT_MS);
  });

  it("an explicit compaction floor raises the free-bytes gate", () => {
    const { face, state } = fakeCompactionFace({ pageCount: 1024, freelistCount: 256 });
    const outcome = compactStore(face, 2 * 1024 * 1024);
    expect(outcome.reason).toBe("below-threshold");
    expect(state.vacuumCalls).toBe(0);
  });

  it("runJanitorPass forwards deps.compactionFloor to the compaction face", async () => {
    const { db } = newDb();
    try {
      churnFreePages(db, 6);
      const real = createDbJanitorStoreFace(db);
      const floors: Array<number | undefined> = [];
      const wrapped: JanitorStoreFace = {
        ...real,
        compact: (floor) => {
          floors.push(floor);
          return real.compact!(floor);
        },
      };
      const outcome = await runJanitorPass(wrapped, clockAt(NOW), settings(), {
        compactionFloor: 1024 * 1024 * 1024,
      });
      expect(outcome.reason).toBe("ran");
      expect(floors).toEqual([1024 * 1024 * 1024]);
      expect(outcome.compaction.reason).toBe("below-threshold");
    } finally {
      db.close();
    }
  });

  it("failed vacuum: reports failed, restores the timeout, and never throws", () => {
    const { face, state } = fakeCompactionFace({
      pageCount: 1024,
      freelistCount: 512,
      vacuumError: new Error("disk I/O error"),
    });
    let outcome: ReturnType<typeof compactStore> | undefined;
    expect(() => {
      outcome = compactStore(face);
    }).not.toThrow();
    expect(outcome?.reason).toBe("failed");
    expect(state.timeout).toBe(5000);
  });
});

describe("compaction against a real sqlite file (#391)", () => {
  it("no free pages on a fresh store", () => {
    const { db } = newDb();
    try {
      const outcome = compactStore(createDbCompactionFace(db));
      expect(outcome.reason).toBe("no-free-pages");
      expect(outcome.freePages).toBe(0);
    } finally {
      db.close();
    }
  });

  it("in a real transaction: in-transaction deferral, file untouched", () => {
    const { db } = newDb();
    try {
      churnFreePages(db, 6);
      const pagesBefore = Number(
        (db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count,
      );
      db.exec("BEGIN");
      try {
        const outcome = compactStore(createDbCompactionFace(db));
        expect(outcome.reason).toBe("in-transaction");
        expect(outcome.bytesBefore).toBe(pagesBefore * 4096);
      } finally {
        db.exec("ROLLBACK");
      }
      expect(
        Number((db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count),
      ).toBe(pagesBefore);
    } finally {
      db.close();
    }
  });

  it("success: shrinks the file, reports reclaimed bytes, restores a custom busy timeout", () => {
    const { db } = newDb();
    try {
      churnFreePages(db, 6);
      db.exec("PRAGMA busy_timeout = 5000");
      const ff = db.prepare("PRAGMA freelist_count").get() as { freelist_count: number };
      expect(ff.freelist_count * 4096).toBeGreaterThanOrEqual(COMPACTION_MIN_FREE_BYTES);
      const outcome = compactStore(createDbCompactionFace(db));
      expect(outcome.reason).toBe("completed");
      expect(outcome.bytesBefore).toBeGreaterThan(0);
      expect(outcome.reclaimedBytes).toBeGreaterThan(0);
      expect(outcome.bytesAfter).toBe(outcome.bytesBefore - outcome.reclaimedBytes);
      expect(busyTimeoutOf(db)).toBe(5000);
      const pagesAfter = Number(
        (db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count,
      );
      expect(pagesAfter * 4096).toBe(outcome.bytesAfter);
    } finally {
      db.close();
    }
  });
});

describe("janitor pass composition (#391)", () => {
  it("off pass: compaction is skipped and the seam is never invoked", async () => {
    const { db } = newDb();
    try {
      const real = createDbJanitorStoreFace(db);
      let compactCalls = 0;
      const face: JanitorStoreFace = {
        ...real,
        compact: () => {
          compactCalls++;
          return real.compact!();
        },
      };
      const outcome = await runJanitorPass(face, clockAt(NOW), settings({ janitor: "off" }));
      expect(outcome.ran).toBe(false);
      expect(outcome.compaction.reason).toBe("skipped");
      expect(outcome.compaction.reclaimedBytes).toBe(0);
      expect(compactCalls).toBe(0);
    } finally {
      db.close();
    }
  });

  it("failed GC: compaction is skipped and the seam is never invoked", async () => {
    const { db } = newDb();
    try {
      const real = createDbJanitorStoreFace(db);
      let compactCalls = 0;
      const face: JanitorStoreFace = {
        ...real,
        deleteBatched: () => {
          throw new Error("boom");
        },
        compact: () => {
          compactCalls++;
          return real.compact!();
        },
      };
      const outcome = await runJanitorPass(face, clockAt(NOW), settings());
      expect(outcome).toMatchObject({ ran: false, reason: "failed" });
      expect(outcome.compaction.reason).toBe("skipped");
      expect(compactCalls).toBe(0);
    } finally {
      db.close();
    }
  });

  it("failed deep check: compaction does not run against an unhealthy store", async () => {
    const { db } = newDb();
    try {
      const real = createDbJanitorStoreFace(db);
      let compactCalls = 0;
      const face: JanitorStoreFace = {
        ...real,
        compact: () => {
          compactCalls++;
          return real.compact!();
        },
      };
      const outcome = await runJanitorPass(face, clockAt(NOW), settings(), {
        deepCheck: () => false,
        rebuild: () => true,
      });
      expect(outcome).toMatchObject({ ran: true, deepCheckFailed: true, rebuilt: true });
      expect(outcome.compaction.reason).toBe("skipped");
      expect(compactCalls).toBe(0);
    } finally {
      db.close();
    }
  });

  it("successful GC composes real compaction and emits exactly one notice", async () => {
    const { db } = newDb();
    try {
      churnFreePages(db, 6);
      insertLease(db, "expired", activeLeaseCutoff(NOW) - 1);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const outcome = await runJanitorPass(createDbJanitorStoreFace(db), clockAt(NOW), settings());
      expect(outcome.ran).toBe(true);
      expect(outcome.counts.expiredActiveLeases).toBe(1);
      expect(outcome.compaction.reason).toBe("completed");
      expect(outcome.compaction.reclaimedBytes).toBeGreaterThan(0);
      expect(outcome.compaction.bytesBefore).toBeGreaterThan(0);
      expect(warn).toHaveBeenCalledOnce();
      const line = String(warn.mock.calls[0]?.[0]);
      expect(line).toContain("expiredActiveLeases=1");
      expect(line).toContain("compaction=completed");
      expect(line).toContain(`reclaimedBytes=${outcome.compaction.reclaimedBytes}`);
    } finally {
      db.close();
    }
  });

  it("busy compaction through the pass is contained in the outcome", async () => {
    const { db } = newDb();
    try {
      insertLease(db, "expired", activeLeaseCutoff(NOW) - 1);
      const real = createDbJanitorStoreFace(db);
      const notices: string[] = [];
      const busy = new Error("database is locked") as Error & { errcode?: number };
      busy.errcode = 5;
      const { face: compactionFace } = fakeCompactionFace({
        pageCount: 1024,
        freelistCount: 512,
        vacuumError: busy,
      });
      const face: JanitorStoreFace = {
        ...real,
        compact: () => compactStore(compactionFace),
      };
      const deps: JanitorDeps = { notice: (m) => notices.push(m) };
      const outcome = await runJanitorPass(face, clockAt(NOW), settings(), deps);
      expect(outcome.ran).toBe(true);
      expect(outcome.compaction.reason).toBe("busy");
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain("compaction=busy");
    } finally {
      db.close();
    }
  });

  it("a throwing compaction seam folds into a failed outcome and never throws out of the pass", async () => {
    const { db } = newDb();
    try {
      const real = createDbJanitorStoreFace(db);
      const face: JanitorStoreFace = {
        ...real,
        compact: () => {
          throw new Error("compact boom");
        },
      };
      const outcome = await runJanitorPass(face, clockAt(NOW), settings());
      expect(outcome.ran).toBe(true);
      expect(outcome.reason).toBe("ran");
      expect(outcome.compaction.reason).toBe("failed");
    } finally {
      db.close();
    }
  });

  it("clean no-op: ran with zero deletions and no free pages emits no notice", async () => {
    const { db } = newDb();
    try {
      insertSnapshot(db, CURRENT);
      insertLease(db, "kept", NOW);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const outcome = await runJanitorPass(createDbJanitorStoreFace(db), clockAt(NOW), settings());
      expect(outcome.ran).toBe(true);
      expect(outcome.counts.expiredActiveLeases).toBe(0);
      expect(outcome.compaction.reason).toBe("no-free-pages");
      expect(warn).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it("heal-only work still emits one notice naming the rebuild", async () => {
    const { db } = newDb();
    try {
      const notices: string[] = [];
      const outcome = await runJanitorPass(createDbJanitorStoreFace(db), clockAt(NOW), settings(), {
        deepCheck: () => false,
        rebuild: () => true,
        notice: (m) => notices.push(m),
      });
      expect(outcome.rebuilt).toBe(true);
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain("heal=rebuilt");
    } finally {
      db.close();
    }
  });

  it("teardown-shaped pass with no live console still completes and compacts", async () => {
    const { db } = newDb();
    try {
      churnFreePages(db, 6);
      insertLease(db, "expired", activeLeaseCutoff(NOW) - 1);
      vi.stubGlobal("console", undefined);
      const outcome = await runJanitorPass(createDbJanitorStoreFace(db), clockAt(NOW), settings());
      expect(outcome.ran).toBe(true);
      expect(outcome.compaction.reason).toBe("completed");
    } finally {
      db.close();
    }
  });
});

describe("maintenance notice formatter (#391)", () => {
  const zeroCounts = {
    expiredActiveLeases: 0,
    retiredPastGraceLeases: 0,
    foreignGenerationLeases: 0,
    foreignGenerationSnapshots: 0,
    danglingLeases: 0,
    danglingSnapshots: 0,
    expiredUndo: 0,
    expiredServedMeta: 0,
  };

  it("returns undefined for a clean no-op summary", () => {
    expect(
      janitorNoticeMessage({
        counts: zeroCounts,
        compactionReason: "no-free-pages",
        reclaimedBytes: 0,
        bytesBefore: 8192,
        rebuilt: false,
        deepCheckFailed: false,
      }),
    ).toBeUndefined();
    expect(
      janitorNoticeMessage({
        counts: zeroCounts,
        compactionReason: "below-threshold",
        reclaimedBytes: 0,
        bytesBefore: 8192,
        rebuilt: false,
        deepCheckFailed: false,
      }),
    ).toBeUndefined();
  });

  it("summarizes deleted families, compaction, and heal in one line", () => {
    const line = janitorNoticeMessage({
      counts: { ...zeroCounts, expiredActiveLeases: 3, expiredUndo: 2 },
      compactionReason: "completed",
      reclaimedBytes: 2097152,
      bytesBefore: 8388608,
      rebuilt: true,
      deepCheckFailed: true,
    });
    expect(line).toBe(
      "dsh-better-edit: janitor pass deleted expiredActiveLeases=3, expiredUndo=2; " +
        "compaction=completed bytesBefore=8388608 reclaimedBytes=2097152; heal=rebuilt",
    );
  });

  it("reports reclaimed lineage bytes when non-zero and omits them at zero", () => {
    const omitted = janitorNoticeMessage({
      counts: zeroCounts,
      reclaimedLineageBytes: 0,
      compactionReason: "no-free-pages",
      reclaimedBytes: 0,
      bytesBefore: 8192,
      rebuilt: false,
      deepCheckFailed: false,
    });
    expect(omitted).toBeUndefined();
    const line = janitorNoticeMessage({
      counts: { ...zeroCounts, foreignGenerationSnapshots: 1 },
      reclaimedLineageBytes: 16384,
      compactionReason: "no-free-pages",
      reclaimedBytes: 0,
      bytesBefore: 8192,
      rebuilt: false,
      deepCheckFailed: false,
    });
    expect(line).toBe(
      "dsh-better-edit: janitor pass deleted foreignGenerationSnapshots=1; " +
        "reclaimedLineageBytes=16384; compaction=no-free-pages bytesBefore=8192",
    );
  });
});
