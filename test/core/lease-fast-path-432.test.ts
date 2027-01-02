/**
 * Ticket #432: lease exact-equality refresh fast path. Proves operation counts for identical
 * and stale reads, differential parity with the legacy per-row upsert path across mixed fixtures,
 * and warm-read statement counts through the real read tool and stat-window adoption seam.
 */
import { DatabaseSync } from "node:sqlite";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { SERVED_LEASE_REFRESH_INTERVAL_MS } from "../../src/constants.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import {
  createLineageStore,
  snapshotHashFor,
  type CommitLeases,
  type LineageStore,
} from "../../src/snapshot-store/lineage-store.js";
import { withWorkspace } from "../../src/workspace-context.js";
import { hashStorePath } from "../../src/store-tenancy.js";
import { readAndServe } from "../../src/read-and-serve.js";
import { localIO } from "../../src/fs-bridge.js";
import { getText, setupIntegrationTest, withTempFile } from "../support/fixtures.js";
import { validAnchorsFor } from "../support/packed-lineage.js";

beforeAll(async () => {
  await initHasher();
});

const UPSERT_PREFIX = "INSERT INTO served_leases";
const REFRESH_PREFIX = "UPDATE served_leases SET served_snapshot_hash";
const RETIRE_PREFIX = "UPDATE served_leases SET retired_at";

function isLeaseWrite(sql: string): boolean {
  return (
    sql.startsWith(UPSERT_PREFIX) || sql.startsWith(REFRESH_PREFIX) || sql.startsWith(RETIRE_PREFIX)
  );
}

function leaseWritesOf(runs: readonly string[]): string[] {
  return runs.filter(isLeaseWrite);
}

function installStatementRunSpy(): { runs: string[]; restore: () => void } {
  const runs: string[] = [];
  const realPrepare = DatabaseSync.prototype.prepare;
  const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
    this: DatabaseSync,
    sql: string,
  ) {
    const statement = realPrepare.call(this, sql);
    const realRun = statement.run.bind(statement);
    statement.run = ((...args: Parameters<typeof realRun>) => {
      runs.push(sql);
      return realRun(...args);
    }) as typeof statement.run;
    return statement;
  });
  return { runs, restore: () => spy.mockRestore() };
}

function open(): { db: DatabaseSync; lineage: LineageStore } {
  const db = new DatabaseSync(":memory:");
  return { db, lineage: createLineageStore(db) };
}

function rowsFor(
  content: string,
  tag: string,
): {
  hashes: string[];
  positions: number[];
} {
  const hashes = validAnchorsFor(content, tag);
  return { hashes, positions: hashes.map((_, index) => index) };
}

const FAST_CONTENT = `alpha\nbeta\ngamma\ndelta\n`;

describe("lease fast path — operation counts (#432)", () => {
  it("second identical commit writes nothing; stale identical set issues exactly one refresh statement", () => {
    const instrument = installStatementRunSpy();
    try {
      const { db, lineage } = open();
      const path = "/fast.ts";
      const { hashes, positions } = rowsFor(FAST_CONTENT, "fast-432");
      const leases: CommitLeases = {
        sessionKey: "s1",
        rows: positions.map((position) => ({ position, hash: hashes[position]! })),
      };

      lineage.commitSnapshot({ path, content: FAST_CONTENT, hashes, leases });
      instrument.runs.length = 0;

      lineage.commitSnapshot({ path, content: FAST_CONTENT, hashes, leases });
      expect(leaseWritesOf(instrument.runs)).toEqual([]);

      const staleAt = Date.now() - SERVED_LEASE_REFRESH_INTERVAL_MS - 5_000;
      db.prepare(
        "UPDATE served_leases SET updated_at = ? WHERE session_id = ? AND file_path = ?",
      ).run(staleAt, "s1", path);
      instrument.runs.length = 0;

      lineage.commitSnapshot({ path, content: FAST_CONTENT, hashes, leases });
      const staleWrites = leaseWritesOf(instrument.runs);
      expect(staleWrites.filter((sql) => sql.startsWith(UPSERT_PREFIX))).toEqual([]);
      expect(staleWrites.filter((sql) => sql.startsWith(REFRESH_PREFIX))).toHaveLength(1);
      expect(staleWrites.filter((sql) => sql.startsWith(RETIRE_PREFIX))).toEqual([]);
      for (const position of positions) {
        const lease = lineage.leaseFor("s1", path, hashes[position]!)!;
        expect(lease.updatedAt).toBeGreaterThan(staleAt);
        expect(lease.retiredAt).toBeNull();
      }
    } finally {
      instrument.restore();
    }
  });

  it("mixed fresh/stale identical set rewrites only stale rows in one refresh statement", () => {
    const instrument = installStatementRunSpy();
    try {
      const { db, lineage } = open();
      const path = "/mixed.ts";
      const { hashes, positions } = rowsFor(FAST_CONTENT, "mixed-432");
      const leases: CommitLeases = {
        sessionKey: "s1",
        rows: positions.map((position) => ({ position, hash: hashes[position]! })),
      };
      lineage.commitSnapshot({ path, content: FAST_CONTENT, hashes, leases });
      const freshStamp = Date.now() - 5_000;
      const staleStamp = Date.now() - SERVED_LEASE_REFRESH_INTERVAL_MS - 5_000;
      const setUpdated = db.prepare(
        "UPDATE served_leases SET updated_at = ? WHERE session_id = ? AND file_path = ? AND anchor = ?",
      );
      setUpdated.run(staleStamp, "s1", path, hashes[0]!);
      for (const position of positions.slice(1)) {
        setUpdated.run(freshStamp, "s1", path, hashes[position]!);
      }
      instrument.runs.length = 0;

      lineage.commitSnapshot({ path, content: FAST_CONTENT, hashes, leases });

      const writes = leaseWritesOf(instrument.runs);
      expect(writes.filter((sql) => sql.startsWith(UPSERT_PREFIX))).toEqual([]);
      expect(writes.filter((sql) => sql.startsWith(REFRESH_PREFIX))).toHaveLength(1);
      expect(lineage.leaseFor("s1", path, hashes[0]!)!.updatedAt).toBeGreaterThan(staleStamp);
      for (const position of positions.slice(1)) {
        expect(lineage.leaseFor("s1", path, hashes[position]!)!.updatedAt).toBe(freshStamp);
      }
    } finally {
      instrument.restore();
    }
  });

  it("an identical stale set with refreshRemaining still issues exactly one refresh statement", () => {
    const instrument = installStatementRunSpy();
    try {
      const { db, lineage } = open();
      const path = "/refresh.ts";
      const { hashes, positions } = rowsFor(FAST_CONTENT, "refresh-432");
      const leases: CommitLeases = {
        sessionKey: "s1",
        rows: positions.map((position) => ({ position, hash: hashes[position]! })),
        refreshRemaining: true,
      };
      lineage.commitSnapshot({ path, content: FAST_CONTENT, hashes, leases });
      const staleAt = Date.now() - SERVED_LEASE_REFRESH_INTERVAL_MS - 5_000;
      db.prepare(
        "UPDATE served_leases SET updated_at = ? WHERE session_id = ? AND file_path = ?",
      ).run(staleAt, "s1", path);
      instrument.runs.length = 0;

      lineage.commitSnapshot({ path, content: FAST_CONTENT, hashes, leases });

      const writes = leaseWritesOf(instrument.runs);
      expect(writes.filter((sql) => sql.startsWith(UPSERT_PREFIX))).toEqual([]);
      expect(writes.filter((sql) => sql.startsWith(REFRESH_PREFIX))).toHaveLength(1);
      for (const position of positions) {
        expect(lineage.leaseFor("s1", path, hashes[position]!)!.updatedAt).toBeGreaterThan(staleAt);
      }
    } finally {
      instrument.restore();
    }
  });

  it("a changed grant set still falls back to per-row upserts", () => {
    const instrument = installStatementRunSpy();
    try {
      const { lineage } = open();
      const path = "/changed.ts";
      const first = rowsFor("alpha\nbeta\ngamma\n", "changed-a");
      const second = rowsFor("alpha\nbeta\ngamma\n", "changed-b");
      lineage.commitSnapshot({
        path,
        content: "alpha\nbeta\ngamma\n",
        hashes: first.hashes,
        leases: {
          sessionKey: "s1",
          rows: first.positions.map((position) => ({
            position,
            hash: first.hashes[position]!,
          })),
        },
      });
      instrument.runs.length = 0;

      lineage.commitSnapshot({
        path,
        content: "alpha\nbeta\ngamma\n",
        hashes: second.hashes,
        leases: {
          sessionKey: "s1",
          rows: second.positions.map((position) => ({
            position,
            hash: second.hashes[position]!,
          })),
        },
      });

      const upserts = instrument.runs.filter((sql) => sql.startsWith(UPSERT_PREFIX));
      expect(upserts).toHaveLength(second.hashes.length);
    } finally {
      instrument.restore();
    }
  });
});

interface LeaseSnapshotRow {
  session_id: string;
  file_path: string;
  anchor: string;
  line_id: number;
  canon_hash: string;
  served_snapshot_hash: string;
  served_line_number: number;
  retired_at: number | null;
  updated_at: number | null;
}

function leaseState(db: DatabaseSync, includeUpdatedAt: boolean): LeaseSnapshotRow[] {
  const rows = db
    .prepare(
      "SELECT session_id, file_path, anchor, line_id, canon_hash, served_snapshot_hash, " +
        "served_line_number, retired_at, updated_at FROM served_leases " +
        "ORDER BY session_id, file_path, anchor",
    )
    .all() as unknown as LeaseSnapshotRow[];
  if (includeUpdatedAt) return rows;
  return rows.map((row) => ({ ...row, updated_at: null }));
}

const LEGACY_UPSERT_SQL =
  "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, " +
  "served_snapshot_hash, served_line_number, updated_at, retired_at) " +
  "VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL) " +
  "ON CONFLICT(session_id, file_path, anchor) DO UPDATE SET line_id = excluded.line_id, " +
  "canon_hash = excluded.canon_hash, served_snapshot_hash = excluded.served_snapshot_hash, " +
  "served_line_number = excluded.served_line_number, updated_at = excluded.updated_at, " +
  "retired_at = NULL";

function applyLegacyLeases(
  db: DatabaseSync,
  lineage: LineageStore,
  path: string,
  content: string,
  hashes: readonly string[],
  leases: CommitLeases,
  now: number,
): void {
  const snapshotHash = snapshotHashFor(content);
  const lineageRows = lineage.lineageFor(path, snapshotHash);
  const byAnchor = new Map<string, { lineId: number; canonHash: string }>();
  for (let index = 0; index < hashes.length; index++) {
    const anchor = hashes[index]!;
    if (byAnchor.has(anchor)) continue;
    const row = lineageRows[index]!;
    byAnchor.set(anchor, { lineId: row.lineId, canonHash: row.canonHash });
  }
  const upsert = db.prepare(LEGACY_UPSERT_SQL);
  for (const row of leases.rows) {
    if (row.hash === null) continue;
    const hit = byAnchor.get(row.hash);
    if (!hit) continue;
    upsert.run(
      leases.sessionKey,
      path,
      row.hash,
      hit.lineId,
      hit.canonHash,
      snapshotHash,
      row.position + 1,
      now,
    );
  }
  const lineIdSet = new Set(lineageRows.map((row) => row.lineId));
  const active = db
    .prepare(
      "SELECT rowid AS lease_rowid, line_id FROM served_leases WHERE file_path = ? AND retired_at IS NULL",
    )
    .all(path) as unknown as { lease_rowid: number; line_id: number }[];
  const retire = db.prepare("UPDATE served_leases SET retired_at = ? WHERE rowid = ?");
  for (const row of active) {
    if (!lineIdSet.has(row.line_id)) retire.run(now, row.lease_rowid);
  }
  if (leases.refreshRemaining === true) {
    db.prepare(
      "UPDATE served_leases SET served_snapshot_hash = ?, updated_at = ? " +
        "WHERE session_id = ? AND file_path = ? AND retired_at IS NULL AND updated_at < ?",
    ).run(snapshotHash, now, leases.sessionKey, path, now - SERVED_LEASE_REFRESH_INTERVAL_MS);
  }
}

interface OracleStep {
  path: string;
  content: string;
  tag: string;
  sessionKey: string;
  positions: number[];
  refreshRemaining?: boolean;
  now: number;
  compareUpdatedAt: boolean;
}

describe("lease fast path — differential oracle vs legacy per-row upsert (#432)", () => {
  it("matches legacy lease state across identical, changed, retired, foreign-session and multi-snapshot steps", () => {
    const nowSpy = vi.spyOn(Date, "now");
    try {
      const fresh = open();
      const legacy = open();
      const contentA = "alpha\nbeta\ngamma\ndelta\n";
      const contentB = "alpha\nbeta\ngamma\n";
      const contentC = "one\ntwo\nthree\n";
      const contentD = "one\nTWO\nthree\n";
      const t0 = 1_000_000_000_000;
      const t1 = t0 + 70_000;
      const t2 = t1 + 10_000;
      const t3 = t2 + SERVED_LEASE_REFRESH_INTERVAL_MS + 10_000;
      const t4 = t3 + SERVED_LEASE_REFRESH_INTERVAL_MS + 10_000;
      const steps: OracleStep[] = [
        {
          path: "/a.ts",
          content: contentA,
          tag: "A",
          sessionKey: "foreign",
          positions: [1],
          now: t0,
          compareUpdatedAt: true,
        },
        {
          path: "/a.ts",
          content: contentA,
          tag: "A",
          sessionKey: "s1",
          positions: [0, 1, 2, 3],
          now: t0,
          compareUpdatedAt: true,
        },
        {
          path: "/a.ts",
          content: contentB,
          tag: "B",
          sessionKey: "s1",
          positions: [0, 1],
          refreshRemaining: true,
          now: t1,
          compareUpdatedAt: true,
        },
        {
          path: "/a.ts",
          content: contentB,
          tag: "B",
          sessionKey: "foreign",
          positions: [2],
          now: t1,
          compareUpdatedAt: true,
        },
        {
          path: "/a.ts",
          content: contentB,
          tag: "B",
          sessionKey: "s3",
          positions: [0, 1],
          now: t1,
          compareUpdatedAt: true,
        },
        {
          path: "/a.ts",
          content: contentB,
          tag: "B",
          sessionKey: "s3",
          positions: [0, 1],
          now: t2,
          compareUpdatedAt: false,
        },
        {
          path: "/a.ts",
          content: contentB,
          tag: "B",
          sessionKey: "s3",
          positions: [0, 1],
          refreshRemaining: true,
          now: t3,
          compareUpdatedAt: true,
        },
        {
          path: "/b.ts",
          content: contentC,
          tag: "C",
          sessionKey: "s1",
          positions: [0, 1, 2],
          now: t3,
          compareUpdatedAt: true,
        },
        {
          path: "/b.ts",
          content: contentD,
          tag: "D",
          sessionKey: "s1",
          positions: [1],
          refreshRemaining: true,
          now: t4,
          compareUpdatedAt: true,
        },
      ];
      for (const step of steps) {
        nowSpy.mockReturnValue(step.now);
        const hashes = validAnchorsFor(step.content, step.tag);
        const leases: CommitLeases = {
          sessionKey: step.sessionKey,
          rows: step.positions.map((position) => ({ position, hash: hashes[position]! })),
          ...(step.refreshRemaining === true ? { refreshRemaining: true } : {}),
        };

        fresh.lineage.commitSnapshot({ path: step.path, content: step.content, hashes, leases });

        legacy.lineage.commitSnapshot({ path: step.path, content: step.content, hashes });
        applyLegacyLeases(
          legacy.db,
          legacy.lineage,
          step.path,
          step.content,
          hashes,
          leases,
          step.now,
        );

        expect(
          leaseState(fresh.db, step.compareUpdatedAt),
          `${step.sessionKey} @ ${step.path} t=${step.now}`,
        ).toEqual(leaseState(legacy.db, step.compareUpdatedAt));
      }
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe("lease fast path — warm read statement counts (#432)", () => {
  it("full warm read writes 0 leases and a stale identical read issues 1 refresh statement", async () => {
    const content = `${Array.from({ length: 120 }, (_, index) => `warm line ${index} ${"x".repeat(12)}`).join("\n")}\n`;
    await withTempFile("warm-432.txt", content, async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const instrument = installStatementRunSpy();
      try {
        const cold = await harness.readTool.execute("read", { path: "warm-432.txt" });
        expect(getText(cold)).toContain("warm line 0");
        instrument.runs.length = 0;

        const warm = await harness.readTool.execute("read", { path: "warm-432.txt" });
        expect(getText(warm)).toContain("warm line 0");
        expect(leaseWritesOf(instrument.runs)).toEqual([]);

        const staleAt = Date.now() - SERVED_LEASE_REFRESH_INTERVAL_MS - 5_000;
        const db = new DatabaseSync(hashStorePath(cwd));
        db.prepare(
          "UPDATE served_leases SET updated_at = ? WHERE session_id = ? AND file_path = ?",
        ).run(staleAt, harness.sessionKey, path);
        db.close();
        instrument.runs.length = 0;

        const staleRead = await harness.readTool.execute("read", { path: "warm-432.txt" });
        expect(getText(staleRead)).toContain("warm line 0");
        const writes = leaseWritesOf(instrument.runs);
        expect(writes.filter((sql) => sql.startsWith(UPSERT_PREFIX))).toEqual([]);
        expect(writes.filter((sql) => sql.startsWith(REFRESH_PREFIX))).toHaveLength(1);
      } finally {
        instrument.restore();
      }
    });
  });

  it("second identical stat-window page read writes 0 leases and a stale page issues 1 refresh statement", async () => {
    const content = `${Array.from({ length: 160 }, (_, index) => `page line ${index} ${"y".repeat(12)}`).join("\n")}\n`;
    await withTempFile("warm-page-432.txt", content, async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const io = localIO();
      const instrument = installStatementRunSpy();
      try {
        const cold = await harness.readTool.execute("read", { path: "warm-page-432.txt" });
        expect(getText(cold)).toContain("page line 0");
        instrument.runs.length = 0;

        await withWorkspace(cwd, () =>
          readAndServe(io, "warm-page-432.txt", cwd, {
            sessionKey: "page-session",
            offset: 20,
            limit: 12,
          }),
        );
        instrument.runs.length = 0;
        await withWorkspace(cwd, () =>
          readAndServe(io, "warm-page-432.txt", cwd, {
            sessionKey: "page-session",
            offset: 20,
            limit: 12,
          }),
        );
        expect(leaseWritesOf(instrument.runs)).toEqual([]);

        const staleAt = Date.now() - SERVED_LEASE_REFRESH_INTERVAL_MS - 5_000;
        const db = new DatabaseSync(hashStorePath(cwd));
        db.prepare(
          "UPDATE served_leases SET updated_at = ? WHERE session_id = ? AND file_path = ?",
        ).run(staleAt, "page-session", path);
        db.close();
        instrument.runs.length = 0;

        await withWorkspace(cwd, () =>
          readAndServe(io, "warm-page-432.txt", cwd, {
            sessionKey: "page-session",
            offset: 20,
            limit: 12,
          }),
        );
        const writes = leaseWritesOf(instrument.runs);
        expect(writes.filter((sql) => sql.startsWith(UPSERT_PREFIX))).toEqual([]);
        expect(writes.filter((sql) => sql.startsWith(REFRESH_PREFIX))).toHaveLength(1);
      } finally {
        instrument.restore();
      }
    });
  });
});
