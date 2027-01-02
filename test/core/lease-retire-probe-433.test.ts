/**
 * Ticket #433 item 6: `retireAbsentLeases` indexed pre-probe. Proves the no-absent fast path skips
 * the full active-lease row load and writes nothing, absent rows retire at `now` across sessions
 * and mixed snapshots, a current snapshot hash with an absent line id still retires, existing grace
 * timestamps survive, probe failures fall back to the full active-row scan, and a second identical
 * commit or read performs zero full active-lease row selects and zero writes.
 */
import { DatabaseSync } from "node:sqlite";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { initHasher } from "../../src/hashline/hash-assign.js";
import {
  createLineageStore,
  snapshotHashFor,
  type CommitLeases,
  type LineageStore,
} from "../../src/snapshot-store/lineage-store.js";
import { getText, setupIntegrationTest, withTempFile } from "../support/fixtures.js";
import { validAnchorsFor } from "../support/packed-lineage.js";

beforeAll(async () => {
  await initHasher();
});

const ACTIVE_LEASE_ROWS_SQL =
  "SELECT rowid AS lease_rowid, line_id FROM served_leases WHERE file_path = ? AND retired_at IS NULL";
const PROBE_SELECT_SQL =
  "SELECT 1 AS absent FROM served_leases WHERE file_path = ? AND retired_at IS NULL " +
  "AND (typeof(line_id) <> 'integer' OR line_id NOT IN (SELECT value FROM json_each(?))) LIMIT 1";

interface SqlLog {
  runs: string[];
  gets: string[];
  alls: string[];
}

function installStatementSpy(probeBehavior?: "throw" | "surprise"): {
  log: SqlLog;
  restore: () => void;
} {
  const log: SqlLog = { runs: [], gets: [], alls: [] };
  const realPrepare = DatabaseSync.prototype.prepare;
  const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
    this: DatabaseSync,
    sql: string,
  ) {
    const statement = realPrepare.call(this, sql);
    const realRun = statement.run.bind(statement);
    statement.run = ((...args: Parameters<typeof realRun>) => {
      log.runs.push(sql);
      return realRun(...args);
    }) as typeof statement.run;
    const realGet = statement.get.bind(statement);
    statement.get = ((...args: Parameters<typeof realGet>) => {
      log.gets.push(sql);
      if (sql === PROBE_SELECT_SQL && probeBehavior === "throw") {
        throw new Error("probe failed");
      }
      if (sql === PROBE_SELECT_SQL && probeBehavior === "surprise") {
        return { unexpected: 1 };
      }
      return realGet(...args);
    }) as typeof statement.get;
    const realAll = statement.all.bind(statement);
    statement.all = ((...args: Parameters<typeof realAll>) => {
      log.alls.push(sql);
      return realAll(...args);
    }) as typeof statement.all;
    return statement;
  });
  return { log, restore: () => spy.mockRestore() };
}

function resetLog(log: SqlLog): void {
  log.runs.length = 0;
  log.gets.length = 0;
  log.alls.length = 0;
}

function fullActiveReads(sqls: readonly string[]): string[] {
  return sqls.filter((sql) => sql === ACTIVE_LEASE_ROWS_SQL);
}

function probeReads(sqls: readonly string[]): string[] {
  return sqls.filter((sql) => sql === PROBE_SELECT_SQL);
}

function leaseWrites(sqls: readonly string[]): string[] {
  return sqls.filter(
    (sql) => sql.startsWith("INSERT INTO served_leases") || sql.startsWith("UPDATE served_leases"),
  );
}

function retireWrites(sqls: readonly string[]): string[] {
  return sqls.filter((sql) => sql.startsWith("UPDATE served_leases SET retired_at"));
}

function open(): { db: DatabaseSync; lineage: LineageStore } {
  const db = new DatabaseSync(":memory:");
  return { db, lineage: createLineageStore(db) };
}

function rowsFor(
  content: string,
  tag: string,
): { hashes: string[]; rows: { position: number; hash: string }[] } {
  const hashes = validAnchorsFor(content, tag);
  return { hashes, rows: hashes.map((hash, position) => ({ position, hash })) };
}

function lineIds(lineage: LineageStore, path: string, content: string): number[] {
  return lineage.lineageFor(path, snapshotHashFor(content)).map((row) => row.lineId);
}

function leaseRows(
  lineage: LineageStore,
  path: string,
  hashes: readonly string[],
  sessionKey: string,
): ReturnType<LineageStore["leaseFor"]>[] {
  return hashes.map((hash) => lineage.leaseFor(sessionKey, path, hash));
}

describe("lease retire probe — no-absent fast path (#433)", () => {
  it("skips the full active-lease row scan for empty and fully covered paths; a second identical commit writes nothing", () => {
    const instrument = installStatementSpy();
    try {
      const { lineage } = open();
      const path = "/fast-retire.ts";
      const content = "alpha\nbeta\ngamma";
      const { hashes, rows } = rowsFor(content, "fast-retire-433");

      lineage.commitSnapshot({ path, content, hashes });
      expect(fullActiveReads(instrument.log.alls)).toEqual([]);
      expect(probeReads(instrument.log.gets)).toHaveLength(1);
      expect(leaseWrites(instrument.log.runs)).toEqual([]);

      resetLog(instrument.log);
      const leases: CommitLeases = { sessionKey: "s1", rows };
      lineage.commitSnapshot({ path, content, hashes, leases });
      expect(fullActiveReads(instrument.log.alls)).toEqual([]);
      expect(probeReads(instrument.log.gets)).toHaveLength(1);
      const before = leaseRows(lineage, path, hashes, "s1");

      resetLog(instrument.log);
      lineage.commitSnapshot({ path, content, hashes, leases });
      expect(fullActiveReads(instrument.log.alls)).toEqual([]);
      expect(probeReads(instrument.log.gets)).toHaveLength(1);
      expect(instrument.log.runs).toEqual([]);
      expect(leaseRows(lineage, path, hashes, "s1")).toEqual(before);
    } finally {
      instrument.restore();
    }
  });

  it("a second identical read performs zero full active-lease row selects and zero lease writes", async () => {
    const content = `${Array.from({ length: 80 }, (_, index) => `probe line ${index} ${"z".repeat(8)}`).join("\n")}\n`;
    await withTempFile("lease-retire-probe-433.txt", content, async ({ cwd }) => {
      const harness = setupIntegrationTest(cwd);
      const instrument = installStatementSpy();
      try {
        const cold = await harness.readTool.execute("read", { path: "lease-retire-probe-433.txt" });
        expect(getText(cold)).toContain("probe line 0");
        resetLog(instrument.log);

        const warm = await harness.readTool.execute("read", { path: "lease-retire-probe-433.txt" });
        expect(getText(warm)).toContain("probe line 0");
        expect(fullActiveReads(instrument.log.alls)).toEqual([]);
        expect(leaseWrites(instrument.log.runs)).toEqual([]);
        expect(probeReads(instrument.log.gets).length).toBeGreaterThan(0);
      } finally {
        instrument.restore();
      }
    });
  });
});

describe("lease retire probe — exact retirement semantics (#433)", () => {
  it("retires absent active rows at now and leaves survivors untouched", () => {
    const nowSpy = vi.spyOn(Date, "now");
    const instrument = installStatementSpy();
    try {
      const { lineage } = open();
      const path = "/absent.ts";
      const contentA = "alpha\nbeta\ngamma";
      const contentB = "alpha\ngamma";
      const a = rowsFor(contentA, "absent-a-433");
      const b = rowsFor(contentB, "absent-b-433");
      const t0 = 1_700_000_000_000;
      const t1 = t0 + 60_000;
      nowSpy.mockReturnValue(t0);
      lineage.commitSnapshot({
        path,
        content: contentA,
        hashes: a.hashes,
        leases: { sessionKey: "s1", rows: a.rows },
      });
      const idsA = lineIds(lineage, path, contentA);
      const beforeLeases = leaseRows(lineage, path, a.hashes, "s1");
      resetLog(instrument.log);
      nowSpy.mockReturnValue(t1);

      lineage.commitSnapshot({ path, content: contentB, hashes: b.hashes });

      const idsB = lineIds(lineage, path, contentB);
      expect(idsB).toEqual([idsA[0], idsA[2]]);
      const absent = lineage.leaseFor("s1", path, a.hashes[1]!)!;
      expect(absent.retiredAt).toBe(t1);
      expect(absent.updatedAt).toBe(t0);
      expect(absent.lineId).toBe(idsA[1]);
      for (const index of [0, 2]) {
        const survivor = lineage.leaseFor("s1", path, a.hashes[index]!)!;
        expect(survivor.retiredAt).toBeNull();
        expect(survivor.updatedAt).toBe(t0);
        expect(survivor.lineId).toBe(beforeLeases[index]!.lineId);
      }
      expect(fullActiveReads(instrument.log.alls)).toHaveLength(1);
      expect(probeReads(instrument.log.gets)).toHaveLength(1);
      expect(retireWrites(instrument.log.runs)).toHaveLength(1);
    } finally {
      instrument.restore();
      nowSpy.mockRestore();
    }
  });

  it("retires absent rows of every session, keeps present ones, and leaves other paths alone", () => {
    const nowSpy = vi.spyOn(Date, "now");
    const instrument = installStatementSpy();
    try {
      const { lineage } = open();
      const path = "/foreign.ts";
      const otherPath = "/other-path.ts";
      const contentA = "alpha\nbeta\ngamma";
      const contentB = "alpha\ngamma";
      const otherContent = "one\ntwo";
      const a = rowsFor(contentA, "foreign-a-433");
      const b = rowsFor(contentB, "foreign-b-433");
      const other = rowsFor(otherContent, "foreign-other-433");
      const t0 = 1_700_000_000_000;
      const t1 = t0 + 60_000;
      nowSpy.mockReturnValue(t0);
      for (const sessionKey of ["mine", "other"]) {
        lineage.commitSnapshot({
          path,
          content: contentA,
          hashes: a.hashes,
          leases: { sessionKey, rows: a.rows },
        });
      }
      lineage.commitSnapshot({
        path: otherPath,
        content: otherContent,
        hashes: other.hashes,
        leases: { sessionKey: "other", rows: other.rows },
      });
      resetLog(instrument.log);
      nowSpy.mockReturnValue(t1);

      lineage.commitSnapshot({ path, content: contentB, hashes: b.hashes });

      for (const sessionKey of ["mine", "other"]) {
        expect(lineage.leaseFor(sessionKey, path, a.hashes[1]!)!.retiredAt).toBe(t1);
        expect(lineage.leaseFor(sessionKey, path, a.hashes[0]!)!.retiredAt).toBeNull();
        expect(lineage.leaseFor(sessionKey, path, a.hashes[2]!)!.retiredAt).toBeNull();
      }
      const otherLease = lineage.leaseFor("other", otherPath, other.hashes[0]!)!;
      expect(otherLease.retiredAt).toBeNull();
      expect(otherLease.updatedAt).toBe(t0);
      expect(retireWrites(instrument.log.runs)).toHaveLength(2);
    } finally {
      instrument.restore();
      nowSpy.mockRestore();
    }
  });

  it("retires only line ids absent from a mixed multi-snapshot history", () => {
    const nowSpy = vi.spyOn(Date, "now");
    const instrument = installStatementSpy();
    try {
      const { lineage } = open();
      const path = "/mixed-history.ts";
      const contentA = "alpha\nbeta\ngamma";
      const contentB = "alpha\nbeta\ngamma\ndelta";
      const contentC = "alpha\ngamma";
      const a = rowsFor(contentA, "mixed-a-433");
      const b = rowsFor(contentB, "mixed-b-433");
      const c = rowsFor(contentC, "mixed-c-433");
      const t0 = 1_700_000_000_000;
      const t1 = t0 + 60_000;
      const t2 = t1 + 60_000;
      nowSpy.mockReturnValue(t0);
      lineage.commitSnapshot({
        path,
        content: contentA,
        hashes: a.hashes,
        leases: { sessionKey: "sA", rows: a.rows },
      });
      nowSpy.mockReturnValue(t1);
      lineage.commitSnapshot({
        path,
        content: contentB,
        hashes: b.hashes,
        leases: { sessionKey: "sB", rows: b.rows },
      });
      const idsA = lineIds(lineage, path, contentA);
      const idsB = lineIds(lineage, path, contentB);
      expect(idsB.slice(0, 3)).toEqual(idsA);
      expect(idsA).not.toContain(idsB[3]);
      for (const hash of a.hashes) {
        expect(lineage.leaseFor("sA", path, hash)!.retiredAt).toBeNull();
      }
      resetLog(instrument.log);
      nowSpy.mockReturnValue(t2);

      lineage.commitSnapshot({ path, content: contentC, hashes: c.hashes });

      const idsC = lineIds(lineage, path, contentC);
      expect(idsC).toEqual([idsA[0], idsA[2]]);
      expect(lineage.leaseFor("sA", path, a.hashes[0]!)!.retiredAt).toBeNull();
      expect(lineage.leaseFor("sA", path, a.hashes[1]!)!.retiredAt).toBe(t2);
      expect(lineage.leaseFor("sA", path, a.hashes[2]!)!.retiredAt).toBeNull();
      expect(lineage.leaseFor("sB", path, b.hashes[0]!)!.retiredAt).toBeNull();
      expect(lineage.leaseFor("sB", path, b.hashes[1]!)!.retiredAt).toBe(t2);
      expect(lineage.leaseFor("sB", path, b.hashes[2]!)!.retiredAt).toBeNull();
      expect(lineage.leaseFor("sB", path, b.hashes[3]!)!.retiredAt).toBe(t2);
      expect(lineage.leaseFor("sB", path, b.hashes[0]!)!.snapshotHash).toBe(
        snapshotHashFor(contentB),
      );
      expect(retireWrites(instrument.log.runs)).toHaveLength(3);
    } finally {
      instrument.restore();
      nowSpy.mockRestore();
    }
  });

  it("retires a row whose served_snapshot_hash equals the new snapshot when its line id is absent", () => {
    const nowSpy = vi.spyOn(Date, "now");
    const instrument = installStatementSpy();
    try {
      const { db, lineage } = open();
      const path = "/hash-red-control.ts";
      const contentA = "alpha\nbeta";
      const contentB = "alpha\nbeta\ngamma";
      const a = rowsFor(contentA, "hash-control-a-433");
      const b = rowsFor(contentB, "hash-control-b-433");
      const hashB = snapshotHashFor(contentB);
      const staleHash = snapshotHashFor("stale unrelated content");
      const t0 = 1_700_000_000_000;
      const t1 = t0 + 60_000;
      nowSpy.mockReturnValue(t0);
      lineage.commitSnapshot({
        path,
        content: contentA,
        hashes: a.hashes,
        leases: { sessionKey: "base", rows: a.rows },
      });
      const insertLease = db.prepare(
        "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, " +
          "served_snapshot_hash, served_line_number, updated_at, retired_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
      );
      insertLease.run("ghost-current", path, "Z9Z9", 9999, "canon", hashB, 2, t0);
      insertLease.run("ghost-stale", path, "Y8Y8", 1, "canon", staleHash, 1, t0);
      resetLog(instrument.log);
      nowSpy.mockReturnValue(t1);

      lineage.commitSnapshot({ path, content: contentB, hashes: b.hashes });

      const idsA = lineIds(lineage, path, contentA);
      const idsB = lineIds(lineage, path, contentB);
      expect(idsB.slice(0, 2)).toEqual(idsA);
      expect(idsB).toContain(1);
      const ghostCurrent = lineage.leaseFor("ghost-current", path, "Z9Z9")!;
      expect(ghostCurrent.snapshotHash).toBe(hashB);
      expect(ghostCurrent.retiredAt).toBe(t1);
      const ghostStale = lineage.leaseFor("ghost-stale", path, "Y8Y8")!;
      expect(ghostStale.snapshotHash).toBe(staleHash);
      expect(ghostStale.retiredAt).toBeNull();
      expect(ghostStale.updatedAt).toBe(t0);
      expect(retireWrites(instrument.log.runs)).toHaveLength(1);
    } finally {
      instrument.restore();
      nowSpy.mockRestore();
    }
  });

  it("preserves an existing retired_at during the sweep and still retires newly absent rows", () => {
    const nowSpy = vi.spyOn(Date, "now");
    const instrument = installStatementSpy();
    try {
      const { db, lineage } = open();
      const path = "/grace.ts";
      const contentA = "alpha\nbeta\ngamma\ndelta";
      const contentB = "alpha\ngamma";
      const a = rowsFor(contentA, "grace-a-433");
      const b = rowsFor(contentB, "grace-b-433");
      const t0 = 1_700_000_000_000;
      const t1 = t0 + 60_000;
      const graceStamp = t0 - 30_000;
      nowSpy.mockReturnValue(t0);
      lineage.commitSnapshot({
        path,
        content: contentA,
        hashes: a.hashes,
        leases: { sessionKey: "s1", rows: a.rows },
      });
      db.prepare(
        "UPDATE served_leases SET retired_at = ? " +
          "WHERE session_id = ? AND file_path = ? AND anchor = ?",
      ).run(graceStamp, "s1", path, a.hashes[1]!);
      resetLog(instrument.log);
      nowSpy.mockReturnValue(t1);

      lineage.commitSnapshot({ path, content: contentB, hashes: b.hashes });

      const idsA = lineIds(lineage, path, contentA);
      const idsB = lineIds(lineage, path, contentB);
      expect(idsB).toEqual([idsA[0], idsA[2]]);
      const beta = lineage.leaseFor("s1", path, a.hashes[1]!)!;
      expect(beta.retiredAt).toBe(graceStamp);
      expect(beta.updatedAt).toBe(t0);
      const delta = lineage.leaseFor("s1", path, a.hashes[3]!)!;
      expect(delta.retiredAt).toBe(t1);
      expect(delta.updatedAt).toBe(t0);
      for (const index of [0, 2]) {
        const survivor = lineage.leaseFor("s1", path, a.hashes[index]!)!;
        expect(survivor.retiredAt).toBeNull();
        expect(survivor.updatedAt).toBe(t0);
      }
      expect(retireWrites(instrument.log.runs)).toHaveLength(1);
    } finally {
      instrument.restore();
      nowSpy.mockRestore();
    }
  });
});

describe("lease retire probe — fail-closed fallback (#433)", () => {
  it("falls back to the full active-row scan when the probe SQL cannot be prepared", () => {
    const nowSpy = vi.spyOn(Date, "now");
    const realPrepare = DatabaseSync.prototype.prepare;
    const prepareSpy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      if (sql.includes("json_each(")) throw new Error("json_each unavailable");
      return realPrepare.call(this, sql);
    });
    try {
      const { lineage } = open();
      const path = "/prepare-fallback.ts";
      const contentA = "alpha\nbeta\ngamma";
      const contentB = "alpha\ngamma";
      const a = rowsFor(contentA, "prepare-fallback-a-433");
      const b = rowsFor(contentB, "prepare-fallback-b-433");
      const t0 = 1_700_000_000_000;
      const t1 = t0 + 60_000;
      nowSpy.mockReturnValue(t0);
      lineage.commitSnapshot({
        path,
        content: contentA,
        hashes: a.hashes,
        leases: { sessionKey: "s1", rows: a.rows },
      });
      nowSpy.mockReturnValue(t1);

      lineage.commitSnapshot({ path, content: contentB, hashes: b.hashes });

      expect(lineage.leaseFor("s1", path, a.hashes[1]!)!.retiredAt).toBe(t1);
      expect(lineage.leaseFor("s1", path, a.hashes[0]!)!.retiredAt).toBeNull();
      expect(lineage.leaseFor("s1", path, a.hashes[2]!)!.retiredAt).toBeNull();
    } finally {
      prepareSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it("falls back to the full active-row scan when the probe read throws", () => {
    const nowSpy = vi.spyOn(Date, "now");
    const instrument = installStatementSpy("throw");
    try {
      const { lineage } = open();
      const path = "/throw-fallback.ts";
      const contentA = "alpha\nbeta\ngamma";
      const contentB = "alpha\ngamma";
      const a = rowsFor(contentA, "throw-fallback-a-433");
      const b = rowsFor(contentB, "throw-fallback-b-433");
      const t0 = 1_700_000_000_000;
      const t1 = t0 + 60_000;
      nowSpy.mockReturnValue(t0);
      lineage.commitSnapshot({
        path,
        content: contentA,
        hashes: a.hashes,
        leases: { sessionKey: "s1", rows: a.rows },
      });
      resetLog(instrument.log);
      nowSpy.mockReturnValue(t1);

      lineage.commitSnapshot({ path, content: contentB, hashes: b.hashes });

      expect(lineage.leaseFor("s1", path, a.hashes[1]!)!.retiredAt).toBe(t1);
      expect(lineage.leaseFor("s1", path, a.hashes[0]!)!.retiredAt).toBeNull();
      expect(lineage.leaseFor("s1", path, a.hashes[2]!)!.retiredAt).toBeNull();
      expect(probeReads(instrument.log.gets)).toHaveLength(1);
      expect(fullActiveReads(instrument.log.alls)).toHaveLength(1);
    } finally {
      instrument.restore();
      nowSpy.mockRestore();
    }
  });

  it("treats a surprising probe shape as a candidate and falls back to the full active-row scan", () => {
    const nowSpy = vi.spyOn(Date, "now");
    const instrument = installStatementSpy("surprise");
    try {
      const { lineage } = open();
      const path = "/shape-fallback.ts";
      const contentA = "alpha\nbeta\ngamma";
      const contentB = "alpha\ngamma";
      const a = rowsFor(contentA, "shape-fallback-a-433");
      const b = rowsFor(contentB, "shape-fallback-b-433");
      const t0 = 1_700_000_000_000;
      const t1 = t0 + 60_000;
      nowSpy.mockReturnValue(t0);
      lineage.commitSnapshot({
        path,
        content: contentA,
        hashes: a.hashes,
        leases: { sessionKey: "s1", rows: a.rows },
      });
      resetLog(instrument.log);
      nowSpy.mockReturnValue(t1);

      lineage.commitSnapshot({ path, content: contentB, hashes: b.hashes });

      expect(lineage.leaseFor("s1", path, a.hashes[1]!)!.retiredAt).toBe(t1);
      expect(lineage.leaseFor("s1", path, a.hashes[0]!)!.retiredAt).toBeNull();
      expect(lineage.leaseFor("s1", path, a.hashes[2]!)!.retiredAt).toBeNull();
      expect(probeReads(instrument.log.gets)).toHaveLength(1);
      expect(fullActiveReads(instrument.log.alls)).toHaveLength(1);
    } finally {
      instrument.restore();
      nowSpy.mockRestore();
    }
  });
});
