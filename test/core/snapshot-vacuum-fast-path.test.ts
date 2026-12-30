/**
 * Committed-byte counter and vacuum fast path (#446): triggers price every committed row exactly
 * like vacuum's packed-length or per-line fallback, the protected-id fast path avoids listing and
 * the pin probe under budget and within retention, and over-budget/over-retention sweeps stay
 * unchanged while full sweeps reconcile stale counters.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { initHasher } from "../../src/hashline/hash-assign.js";
import {
  clearVacuumReportForTests,
  reportVacuum,
  vacuumSnapshots,
  VACUUM_GLOBAL_BUDGET_BYTES,
  VACUUM_LINEAGE_BYTES_PER_LINE,
  VACUUM_SOFT_OVERFLOW_BYTES,
} from "../../src/snapshot-store/index.js";
import { ensureSnapshotCommittedBytesCounter } from "../../src/snapshot-store/committed-bytes.js";
import { ensureSnapshotChunkBytesCounter } from "../../src/snapshot-store/chunk-bytes.js";
import { createLineageStore, type LineageStore } from "../../src/snapshot-store/lineage-store.js";
import { validAnchorsFor } from "../support/packed-lineage.js";

beforeAll(async () => {
  await initHasher();
});

afterEach(() => {
  vi.restoreAllMocks();
});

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
  const lineage = createLineageStore(db);
  ensureSnapshotCommittedBytesCounter(db);
  ensureSnapshotChunkBytesCounter(db);
  return { db, lineage };
}

function counterBytes(db: DatabaseSync): number {
  return (
    db.prepare("SELECT bytes FROM snapshot_committed_bytes WHERE id = 1").get() as {
      bytes: number;
    }
  ).bytes;
}

function chunkCounterBytes(db: DatabaseSync): number {
  return (
    db.prepare("SELECT bytes FROM snapshot_chunk_bytes WHERE id = 1").get() as {
      bytes: number;
    }
  ).bytes;
}

function expectedCommittedBytes(db: DatabaseSync): number {
  const rows = db
    .prepare(
      "SELECT committed, line_count, lineage_mode, length(lineage) AS lineage_bytes FROM file_snapshots",
    )
    .all() as {
    committed: number;
    line_count: number;
    lineage_mode: string | null;
    lineage_bytes: number | null;
  }[];
  let total = 0;
  for (const row of rows) {
    if (row.committed !== 1) continue;
    const actual = Number(row.lineage_bytes ?? 0);
    if (row.lineage_mode === "chunked") {
      total += Number.isFinite(actual) && actual > 0 ? actual : 0;
      continue;
    }
    total +=
      Number.isFinite(actual) && actual > 0
        ? actual
        : VACUUM_LINEAGE_BYTES_PER_LINE * Math.max(1, row.line_count);
  }
  return total;
}

function insertSnapshot(
  db: DatabaseSync,
  path: string,
  hash: string,
  lineCount: number,
  createdAt: number,
  lineageBytes: number | null = null,
  committed = 1,
): number {
  const lineage = lineageBytes === null ? null : new Uint8Array(lineageBytes);
  const info = db
    .prepare(
      "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, lineage) " +
        "VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(path, hash, lineCount, createdAt, committed, lineage);
  return Number(info.lastInsertRowid);
}

function insertActiveLease(
  db: DatabaseSync,
  path: string,
  snapshotHash: string,
  anchor: string,
): void {
  db.prepare(
    "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, " +
      "served_snapshot_hash, served_line_number, updated_at, retired_at) " +
      "VALUES ('s', ?, ?, 1, 'canon', ?, 1, ?, NULL)",
  ).run(path, anchor, snapshotHash, Date.now());
}

function countRows(db: DatabaseSync, path?: string): number {
  const row =
    path === undefined
      ? (db.prepare("SELECT COUNT(*) AS n FROM file_snapshots").get() as { n: number })
      : (db.prepare("SELECT COUNT(*) AS n FROM file_snapshots WHERE path = ?").get(path) as {
          n: number;
        });
  return row.n;
}

interface ExecutedSql {
  sql: string;
  method: string;
}

function withSqlTrace(run: (events: ExecutedSql[]) => void): ExecutedSql[] {
  const events: ExecutedSql[] = [];
  const statementSql = new WeakMap<object, string>();
  const dbProto = DatabaseSync.prototype as unknown as { prepare: (sql: string) => unknown };
  const originalPrepare = dbProto.prepare;
  dbProto.prepare = function patchedPrepare(this: unknown, sql: string) {
    const statement = originalPrepare.call(this, sql);
    if (statement !== null && typeof statement === "object") {
      statementSql.set(statement, sql);
    }
    return statement;
  };
  const statementProto = StatementSync.prototype as unknown as Record<
    string,
    (...args: unknown[]) => unknown
  >;
  const originals = new Map<string, (...args: unknown[]) => unknown>();
  for (const method of ["all", "get", "run"] as const) {
    const original = statementProto[method]!;
    originals.set(method, original);
    statementProto[method] = function patchedMethod(this: object, ...args: unknown[]) {
      const value = original.apply(this, args);
      const sql = statementSql.get(this);
      if (sql !== undefined) events.push({ sql, method });
      return value;
    };
  }
  try {
    run(events);
  } finally {
    dbProto.prepare = originalPrepare;
    for (const [method, original] of originals) statementProto[method] = original;
  }
  return events;
}

function commitContent(lineage: LineageStore, path: string, content: string, tag: string): number {
  return lineage.commitSnapshot({ path, content, hashes: validAnchorsFor(content, tag) })
    .snapshotId;
}

describe("snapshot committed-byte counter (#446)", () => {
  it("maintains the counter across insert, update committed, update lineage, delete and rollback", () => {
    const { db } = open();
    expect(counterBytes(db)).toBe(0);

    const a = insertSnapshot(db, "/a.ts", "a", 2, 1, 32, 1);
    expect(counterBytes(db)).toBe(32);
    insertSnapshot(db, "/b.ts", "b", 3, 2, null, 1);
    expect(counterBytes(db)).toBe(80);
    insertSnapshot(db, "/c.ts", "c", 4, 3, 0, 1);
    expect(counterBytes(db)).toBe(144);
    const d = insertSnapshot(db, "/d.ts", "d", 5, 4, 80, 0);
    expect(counterBytes(db)).toBe(144);
    expect(counterBytes(db)).toBe(expectedCommittedBytes(db));

    db.prepare("UPDATE file_snapshots SET committed = 1 WHERE snapshot_id = ?").run(d);
    expect(counterBytes(db)).toBe(224);
    expect(counterBytes(db)).toBe(expectedCommittedBytes(db));

    db.prepare("UPDATE file_snapshots SET lineage = ? WHERE snapshot_id = ?").run(
      new Uint8Array(64),
      a,
    );
    expect(counterBytes(db)).toBe(256);
    expect(counterBytes(db)).toBe(expectedCommittedBytes(db));

    db.prepare("UPDATE file_snapshots SET lineage = ? WHERE snapshot_hash = 'b'").run(
      new Uint8Array(16),
    );
    expect(counterBytes(db)).toBe(224);
    expect(counterBytes(db)).toBe(expectedCommittedBytes(db));

    db.prepare("UPDATE file_snapshots SET lineage = ? WHERE snapshot_hash = 'c'").run(
      new Uint8Array(48),
    );
    expect(counterBytes(db)).toBe(208);
    expect(counterBytes(db)).toBe(expectedCommittedBytes(db));

    db.prepare("UPDATE file_snapshots SET committed = 0 WHERE snapshot_id = ?").run(d);
    expect(counterBytes(db)).toBe(128);
    expect(counterBytes(db)).toBe(expectedCommittedBytes(db));

    db.prepare("DELETE FROM file_snapshots WHERE snapshot_id = ?").run(a);
    expect(counterBytes(db)).toBe(64);
    db.prepare("DELETE FROM file_snapshots WHERE snapshot_hash = 'b'").run();
    expect(counterBytes(db)).toBe(48);
    db.prepare("DELETE FROM file_snapshots WHERE snapshot_id = ?").run(d);
    expect(counterBytes(db)).toBe(48);
    db.prepare("DELETE FROM file_snapshots WHERE snapshot_hash = 'c'").run();
    expect(counterBytes(db)).toBe(0);

    db.exec("BEGIN IMMEDIATE");
    insertSnapshot(db, "/rollback.ts", "r", 6, 5, null, 1);
    expect(counterBytes(db)).toBe(96);
    db.exec("ROLLBACK");
    expect(counterBytes(db)).toBe(0);
    expect(countRows(db)).toBe(0);
  });

  it("counts committed records produced by commitSnapshot materialization", () => {
    const { db, lineage } = open();
    const content = "alpha\nbravo\ncharlie";
    const hashes = validAnchorsFor(content, "materialize");
    const first = lineage.commitSnapshot({ path: "/mat.ts", content, hashes });
    expect(first.inserted).toBe(true);
    expect(counterBytes(db)).toBe(8);
    expect(counterBytes(db)).toBe(expectedCommittedBytes(db));

    const adopted = lineage.commitSnapshot({ path: "/mat.ts", content, hashes });
    expect(adopted.inserted).toBe(false);
    expect(counterBytes(db)).toBe(8);
    expect(counterBytes(db)).toBe(expectedCommittedBytes(db));

    const secondContent = "alpha\nbravo\ncharlie\ndelta";
    lineage.commitSnapshot({
      path: "/mat.ts",
      content: secondContent,
      hashes: validAnchorsFor(secondContent, "materialize-2"),
    });
    expect(counterBytes(db)).toBe(expectedCommittedBytes(db));
    expect(counterBytes(db)).toBe(16);
  });
});

describe("vacuum fast path (#446)", () => {
  it("skips the full snapshot listing and pin probe under budget and within retention", () => {
    const { db, lineage } = open();
    const path = "/fast.ts";
    commitContent(lineage, path, "alpha\nbravo\ncharlie", "fast-1");
    commitContent(lineage, path, "alpha\nbravo\ndelta", "fast-2");
    const newestId = commitContent(lineage, path, "alpha\nbravo\necho", "fast-3");
    const before = counterBytes(db);
    const chunkBefore = chunkCounterBytes(db);
    expect(before).toBe(24);
    expect(before).toBe(expectedCommittedBytes(db));
    expect(chunkBefore).toBe(3 * 48);

    let result: ReturnType<typeof vacuumSnapshots> | undefined;
    const events = withSqlTrace((trace) => {
      result = vacuumSnapshots(db, { protectSnapshotIds: [newestId] });
      expect(trace.every((event) => event.method === "get")).toBe(true);
    });

    expect(result).toEqual({
      evicted: 0,
      totalBytes: before + chunkBefore,
      pinnedBytes: 0,
      deferredBytes: 0,
      overSoftOverflow: false,
      skippedInTransaction: false,
    });
    const sql = events.map((event) => event.sql);
    expect(sql.some((text) => text.includes("snapshot_committed_bytes"))).toBe(true);
    expect(sql.some((text) => text.includes("snapshot_chunk_bytes"))).toBe(true);
    expect(
      sql.some((text) => text.includes("COUNT(*) AS n FROM file_snapshots WHERE path = ?")),
    ).toBe(true);
    expect(sql.some((text) => text.includes("SELECT snapshot_id, path, snapshot_hash"))).toBe(
      false,
    );
    expect(sql.some((text) => text.includes("SELECT DISTINCT fs.snapshot_id"))).toBe(false);
    expect(countRows(db, path)).toBe(3);
    expect(counterBytes(db)).toBe(before);
  });

  it("falls through an over-budget store and evicts oldest unpinned snapshots", () => {
    const { db } = open();
    const lines = 2_000_000;
    const perRow = VACUUM_LINEAGE_BYTES_PER_LINE * lines;
    const oldestId = insertSnapshot(db, "/oldest.ts", "oldest", lines, 1_000);
    const middleId = insertSnapshot(db, "/middle.ts", "middle", lines, 1_100);
    const newestId = insertSnapshot(db, "/newest.ts", "newest", lines, 1_200);
    expect(perRow * 3).toBeGreaterThan(VACUUM_GLOBAL_BUDGET_BYTES);
    expect(counterBytes(db)).toBe(perRow * 3);

    let result: ReturnType<typeof vacuumSnapshots> | undefined;
    const events = withSqlTrace(() => {
      result = vacuumSnapshots(db, { protectSnapshotIds: [newestId] });
    });

    expect(result).toEqual({
      evicted: 2,
      totalBytes: perRow,
      pinnedBytes: perRow,
      deferredBytes: 0,
      overSoftOverflow: false,
      skippedInTransaction: false,
    });
    expect(db.prepare("SELECT snapshot_id FROM file_snapshots ORDER BY snapshot_id").all()).toEqual(
      [{ snapshot_id: newestId }],
    );
    expect(
      db
        .prepare("SELECT snapshot_id FROM file_snapshots WHERE snapshot_id IN (?, ?)")
        .all(oldestId, middleId),
    ).toEqual([]);
    expect(counterBytes(db)).toBe(perRow);
    const sql = events.map((event) => event.sql);
    expect(sql.some((text) => text.includes("SELECT snapshot_id, path, snapshot_hash"))).toBe(true);
    expect(sql.some((text) => text.includes("SELECT DISTINCT fs.snapshot_id"))).toBe(true);
  });

  it("falls through an over-retention path under budget and keeps the newest window", () => {
    const { db } = open();
    const path = "/many.ts";
    const ids: number[] = [];
    for (let index = 0; index < 12; index++) {
      ids.push(insertSnapshot(db, path, `many-${index}`, 1, 1_000 + index));
    }
    const newestId = ids[11]!;
    expect(counterBytes(db)).toBe(12 * VACUUM_LINEAGE_BYTES_PER_LINE);
    expect(counterBytes(db)).toBeLessThan(VACUUM_GLOBAL_BUDGET_BYTES);

    const result = vacuumSnapshots(db, { protectSnapshotIds: [newestId] });

    expect(result.evicted).toBe(2);
    expect(result.totalBytes).toBe(10 * VACUUM_LINEAGE_BYTES_PER_LINE);
    expect(result.pinnedBytes).toBe(VACUUM_LINEAGE_BYTES_PER_LINE);
    expect(result.deferredBytes).toBe(0);
    expect(countRows(db, path)).toBe(10);
    const remaining = (
      db
        .prepare("SELECT snapshot_hash FROM file_snapshots WHERE path = ? ORDER BY created_at")
        .all(path) as { snapshot_hash: string }[]
    ).map((row) => row.snapshot_hash);
    expect(remaining).toEqual(Array.from({ length: 10 }, (_, index) => `many-${index + 2}`));
    expect(counterBytes(db)).toBe(result.totalBytes);
  });

  it("all-pinned over-budget store defers without evicting and reports the soft overflow", () => {
    const { db } = open();
    const lines = 2_000_000;
    const perRow = VACUUM_LINEAGE_BYTES_PER_LINE * lines;
    for (let index = 0; index < 4; index++) {
      const path = `/pinned-${index}.ts`;
      const hash = `pinned-${index}`;
      insertSnapshot(db, path, hash, lines, 1_000 + index);
      insertActiveLease(db, path, hash, `anchor-${index}`);
    }
    expect(counterBytes(db)).toBe(perRow * 4);

    const result = vacuumSnapshots(db);

    expect(result.evicted).toBe(0);
    expect(result.totalBytes).toBe(perRow * 4);
    expect(result.pinnedBytes).toBe(perRow * 4);
    expect(result.deferredBytes).toBe(perRow * 4 - VACUUM_GLOBAL_BUDGET_BYTES);
    expect(result.overSoftOverflow).toBe(
      result.deferredBytes > VACUUM_SOFT_OVERFLOW_BYTES - VACUUM_GLOBAL_BUDGET_BYTES,
    );
    expect(result.overSoftOverflow).toBe(true);
    expect(countRows(db)).toBe(4);
    expect(counterBytes(db)).toBe(result.totalBytes);

    clearVacuumReportForTests();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    reportVacuum(result, "fast-path-all-pinned");
    const calls = warn.mock.calls.map((call) => String(call[0])).join("\n");
    expect(calls).toContain("snapshot vacuum soft overflow (fast-path-all-pinned)");
    expect(calls).toContain(`totalBytes=${result.totalBytes}`);
    expect(calls).toContain(`pinnedBytes=${result.pinnedBytes}`);
    expect(calls).toContain(`deferredBytes=${result.deferredBytes}`);
  });

  it("full sweep under budget and within retention defers the pin probe", () => {
    const { db } = open();
    const firstId = insertSnapshot(db, "/under-a.ts", "under-a", 2, 1_000, 32);
    insertSnapshot(db, "/under-b.ts", "under-b", 1, 1_001, 16);
    insertActiveLease(db, "/under-a.ts", "under-a", "under-anchor");
    expect(counterBytes(db)).toBe(48);
    expect(firstId).toBeGreaterThan(0);

    let result: ReturnType<typeof vacuumSnapshots> | undefined;
    const events = withSqlTrace(() => {
      result = vacuumSnapshots(db);
    });

    expect(result).toEqual({
      evicted: 0,
      totalBytes: 48,
      pinnedBytes: 0,
      deferredBytes: 0,
      overSoftOverflow: false,
      skippedInTransaction: false,
    });
    const sql = events.map((event) => event.sql);
    expect(sql.some((text) => text.includes("SELECT snapshot_id, path, snapshot_hash"))).toBe(true);
    expect(sql.some((text) => text.includes("SELECT DISTINCT fs.snapshot_id"))).toBe(false);
    expect(countRows(db)).toBe(2);
  });

  it("full sweep reconciles a stale counter to the actual priced total", () => {
    const { db } = open();
    insertSnapshot(db, "/reconcile-a.ts", "reconcile-a", 2, 1_000, 32);
    const idB = insertSnapshot(db, "/reconcile-b.ts", "reconcile-b", 3, 1_001, null);
    const total = 32 + 3 * VACUUM_LINEAGE_BYTES_PER_LINE;
    expect(counterBytes(db)).toBe(total);

    db.prepare("UPDATE snapshot_committed_bytes SET bytes = 1 WHERE id = 1").run();
    const low = vacuumSnapshots(db);
    expect(low.totalBytes).toBe(total);
    expect(counterBytes(db)).toBe(total);

    db.prepare("UPDATE snapshot_committed_bytes SET bytes = ? WHERE id = 1").run(
      VACUUM_GLOBAL_BUDGET_BYTES + 1,
    );
    const staleHigh = vacuumSnapshots(db, { protectSnapshotIds: [idB] });
    expect(staleHigh.evicted).toBe(0);
    expect(staleHigh.totalBytes).toBe(total);
    expect(counterBytes(db)).toBe(total);
    expect(countRows(db)).toBe(2);

    const fast = vacuumSnapshots(db, { protectSnapshotIds: [idB] });
    expect(fast).toEqual({
      evicted: 0,
      totalBytes: total,
      pinnedBytes: 0,
      deferredBytes: 0,
      overSoftOverflow: false,
      skippedInTransaction: false,
    });
  });
});
