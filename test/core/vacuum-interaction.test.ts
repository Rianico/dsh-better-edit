import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { loadHashStore, type InternalHashStore } from "../../src/hash-store.js";
import { hashStorePath } from "../../src/store-tenancy.js";
import { onStoreOpen } from "../../src/store-lifecycle.js";
import { snapshotHashFor } from "../../src/snapshot-store/lineage-store.js";
import {
  clearVacuumReportForTests,
  deferredVacuumPasses,
  VACUUM_GLOBAL_BUDGET_BYTES,
  VACUUM_LINEAGE_BYTES_PER_LINE,
} from "../../src/snapshot-store/index.js";
import { initHasher, lineHashes } from "../../src/hashline/index.js";
import { codeOf } from "../../src/utils.js";
import { SERVED_TTL_MS } from "../../src/constants.js";
import { extractHash, getText, setupIntegrationTest, withTempFile } from "../support/fixtures.js";
import { hasPackedLineId, packedLineageOf, validAnchor } from "../support/packed-lineage.js";

beforeAll(async () => {
  await initHasher();
});

const DISK_CONTENT = "alpha\nbravo\ncharlie";

/** Distinct 4-char anchors for synthetic versions (valid production spellings). */
let anchorCounter = 0;
function syntheticAnchors(count: number): string[] {
  return Array.from({ length: count }, () => {
    anchorCounter += 1;
    return validAnchor("vacuum-interaction", anchorCounter);
  });
}

async function storeFace(cwd: string): Promise<InternalHashStore> {
  return (await loadHashStore(cwd)) as InternalHashStore;
}

/**
 * Commit `count` versions whose canons share nothing with the served content, so the sweep has
 * candidates and every line of a re-materialization takes a fresh counter id.
 */
async function seedVersions(cwd: string, path: string, count: number, tag: string): Promise<void> {
  const store = await storeFace(cwd);
  for (let index = 0; index < count; index++) {
    const content = `${tag} ${index}\nsecond line ${index}\nthird line ${index}`;
    store.commitSnapshot({ path, content, hashes: syntheticAnchors(3) });
  }
}

/** Retire-and-age every lease for a path so no anchor of the served snapshot still pins it. */
function ageLeases(db: DatabaseSync, path: string): void {
  const expired = Date.now() - SERVED_TTL_MS - 60_000;
  db.prepare("UPDATE served_leases SET retired_at = NULL, updated_at = ? WHERE file_path = ?").run(
    expired,
    path,
  );
  db.prepare("UPDATE served_session_meta SET updated_at = ? WHERE file_path = ?").run(
    expired,
    path,
  );
}

/**
 * A synthetic `file_snapshots` row, for budget shapes no tool path can reach in a test. The
 * lineage-less row is priced by the fallback (`16 × line_count`), so the trigger-maintained
 * committed-byte counter is reconciled to the same figure for the fast-path precheck.
 */
function insertSnapshot(
  db: DatabaseSync,
  path: string,
  snapshotHash: string,
  lineCount: number,
  createdAt: number,
): void {
  db.prepare(
    "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed) " +
      "VALUES (?, ?, ?, ?, 1)",
  ).run(path, snapshotHash, lineCount, createdAt);
  db.prepare("UPDATE snapshot_committed_bytes SET bytes = bytes + ? WHERE id = 1").run(
    VACUUM_LINEAGE_BYTES_PER_LINE * Math.max(1, lineCount),
  );
}

function insertLease(db: DatabaseSync, path: string, snapshotHash: string, anchor: string): void {
  db.prepare(
    "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, " +
      "served_snapshot_hash, served_line_number, updated_at, retired_at) " +
      "VALUES ('s', ?, ?, 1, 'canon', ?, 1, ?, NULL)",
  ).run(path, anchor, snapshotHash, Date.now());
}

/**
 * `count` 40 MB versions pinned by active leases, on real files under `dir` so that a cell driving
 * a store open cannot have them reclaimed by `pruneMissing` first.
 */
async function pinnedBulk(
  db: DatabaseSync,
  dir: string,
  tag: string,
  count: number,
): Promise<void> {
  for (let index = 0; index < count; index++) {
    const bulkPath = join(dir, `bulk-${tag}-${index}.ts`);
    await writeFile(bulkPath, "x\n");
    const hash = `${tag}:${index}`;
    insertSnapshot(db, bulkPath, hash, 2_000_000, Date.now() + 60_000 + index);
    insertLease(db, bulkPath, hash, `${tag}${index}`);
  }
}

function count(db: DatabaseSync, sql: string, ...params: (string | number)[]): number {
  const row = db.prepare(sql).get(...params) as { count: number };
  return row.count;
}

function leaseLineIds(db: DatabaseSync, path: string): number[] {
  return (
    db.prepare("SELECT line_id FROM served_leases WHERE file_path = ?").all(path) as {
      line_id: number;
    }[]
  ).map((row) => row.line_id);
}

function hasLineageRowFor(db: DatabaseSync, lineId: number): boolean {
  return hasPackedLineId(db, lineId);
}

/** The hashline rows a read text carries: 3-char anchor, box-drawing separator. */
const ROW = /^[A-Za-z0-9]{4}\u2502/;

function readRowHashes(text: string): string[] {
  return text
    .split("\n")
    .filter((line) => ROW.test(line))
    .map((line) => extractHash(line));
}

function hashlineBodies(text: string): string[] {
  return text
    .split("\n")
    .filter((line) => ROW.test(line))
    .map((line) => line.slice(line.indexOf("\u2502") + 1));
}

describe("vacuum — interaction with lineage, leases and the tools", () => {
  it("cell 10 re-materializing an evicted version issues counter-fresh ids and never duplicates a line", async () => {
    await withTempFile("cell10.txt", DISK_CONTENT, async ({ cwd, path }) => {
      const it = setupIntegrationTest(cwd);
      const store = await storeFace(cwd);
      await it.readTool.execute("c", { path });
      const servedHashes = await lineHashes(DISK_CONTENT, path);
      const servedHash = snapshotHashFor(DISK_CONTENT);
      const db = new DatabaseSync(hashStorePath(cwd));
      try {
        const leaseIds = new Set(leaseLineIds(db, path));
        expect(leaseIds.size).toBeGreaterThan(0);

        await seedVersions(cwd, path, 10, "seed10");
        ageLeases(db, path);
        db.prepare(
          "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed) " +
            "VALUES ('/bulk.ts', '10:bulk', 4000000, ?, 1)",
        ).run(Date.now() + 60_000);
        const counterBefore = db
          .prepare("SELECT next_id FROM line_id_counters WHERE path = ?")
          .get(path) as { next_id: number };
        store.vacuumSnapshots();
        expect(count(db, "SELECT COUNT(*) AS count FROM file_snapshots WHERE path = ?", path)).toBe(
          0,
        );
        expect(
          count(
            db,
            "SELECT COUNT(*) AS count FROM file_snapshots WHERE snapshot_hash = ?",
            servedHash,
          ),
        ).toBe(0);

        store.commitSnapshot({ path, content: DISK_CONTENT, hashes: [...servedHashes] });
        const rows = store.lineageFor(path, servedHash);
        const newIds = rows.map((row) => row.lineId);
        const counterAfter = db
          .prepare("SELECT next_id FROM line_id_counters WHERE path = ?")
          .get(path) as { next_id: number };
        expect(rows.map((row) => row.lineNumber)).toEqual([1, 2, 3]);
        expect(new Set(newIds).size).toBe(3);
        expect(newIds.every((id) => id >= counterBefore.next_id)).toBe(true);
        expect(counterAfter.next_id).toBe(counterBefore.next_id + 3);
        for (const lineId of newIds) expect(leaseIds.has(lineId)).toBe(false);
        for (const lineId of leaseIds) expect(hasLineageRowFor(db, lineId)).toBe(false);
        const entries = packedLineageOf(db, path, servedHash);
        expect(entries).toHaveLength(3);
        expect(new Set(entries.map((entry) => entry.lineId)).size).toBe(3);
        expect(new Set(entries.map((entry) => entry.lineNumber)).size).toBe(3);
        expect(entries.map((entry) => entry.lineNumber)).toEqual([1, 2, 3]);
      } finally {
        db.close();
      }
    });
  });

  it("cell 11 an evicted dense-mirror target fails closed as unknown anchor and writes nothing", async () => {
    await withTempFile("cell11.txt", DISK_CONTENT, async ({ cwd, path }) => {
      const it = setupIntegrationTest(cwd);
      const read = await it.readTool.execute("c", { path });
      const anchors = readRowHashes(getText(read));
      const store = await storeFace(cwd);
      const db = new DatabaseSync(hashStorePath(cwd));
      await seedVersions(cwd, path, 10, "seed11");
      ageLeases(db, path);
      db.prepare(
        "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed) " +
          "VALUES ('/bulk.ts', '11:bulk', 4000000, ?, 1)",
      ).run(Date.now() + 60_000);
      store.vacuumSnapshots();
      try {
        expect(anchors).toHaveLength(3);
        expect(
          count(
            db,
            "SELECT COUNT(*) AS count FROM file_snapshots WHERE snapshot_hash = ?",
            snapshotHashFor(DISK_CONTENT),
          ),
        ).toBe(0);
        const bytesBefore = await readFile(path, "utf-8");

        let failure = "";
        try {
          await it.editTool.execute("c", { path, edits: [[anchors[1]!, anchors[1]!, "CHANGED"]] });
        } catch (error) {
          failure = `${codeOf(error) ?? ""} :: ${error instanceof Error ? error.message : String(error)}`;
        }
        expect(failure).toContain("[E_UNKNOWN_ANCHOR]");
        expect(failure).not.toContain("[E_STALE_RANGE]");
        expect(await readFile(path, "utf-8")).toBe(bytesBefore);
      } finally {
        db.close();
      }
    });
  });

  it("cell 12 reject-stays-a-no-op and a read after a vacuum still equals the on-disk bytes", async () => {
    await withTempFile("cell12.txt", DISK_CONTENT, async ({ cwd, path }) => {
      const it = setupIntegrationTest(cwd);
      const read = await it.readTool.execute("c", { path });
      const anchors = readRowHashes(getText(read));
      await writeFile(path, "ALPHA\nbravo\ncharlie");
      const diskBytes = await readFile(path, "utf-8");
      await expect(
        it.editTool.execute("c", { path, edits: [[anchors[0]!, anchors[0]!, "CHANGED"]] }),
      ).rejects.toThrow();
      expect(await readFile(path, "utf-8")).toBe(diskBytes);

      await seedVersions(cwd, path, 10, "seed12");
      const db = new DatabaseSync(hashStorePath(cwd));
      try {
        ageLeases(db, path);
        insertSnapshot(db, "/bulk-12.ts", "12:bulk", 4_000_000, Date.now() + 60_000);
        (await storeFace(cwd)).vacuumSnapshots();
        const staleHash = snapshotHashFor(DISK_CONTENT);
        const diskHash = snapshotHashFor(diskBytes);
        expect(
          count(
            db,
            "SELECT COUNT(*) AS count FROM file_snapshots WHERE path = ? AND snapshot_hash = ?",
            path,
            staleHash,
          ),
        ).toBe(0);
        const after = await it.readTool.execute("c", { path });
        const text = getText(after);
        expect(await readFile(path, "utf-8")).toBe(diskBytes);
        expect(hashlineBodies(text)).toEqual(diskBytes.replace(/\n$/, "").split("\n"));
        expect(
          count(
            db,
            "SELECT COUNT(*) AS count FROM file_snapshots WHERE path = ? AND snapshot_hash = ?",
            path,
            diskHash,
          ),
        ).toBe(1);
        expect(text).not.toContain("CHANGED");
      } finally {
        db.close();
      }
    });
  });

  it("cell 13 the undo pin survives a vacuum and the undo still restores", async () => {
    await withTempFile("cell13.txt", DISK_CONTENT, async ({ cwd, path }) => {
      const it = setupIntegrationTest(cwd);
      const read = await it.readTool.execute("c", { path });
      const anchors = readRowHashes(getText(read));
      await it.editTool.execute("c", { path, edits: [[anchors[1]!, anchors[1]!, "BRAVO"]] });
      const pinned = snapshotHashFor(DISK_CONTENT);
      await seedVersions(cwd, path, 10, "seed13");
      const db = new DatabaseSync(hashStorePath(cwd));
      try {
        const pin = db.prepare("SELECT snapshot_hash FROM file_undo WHERE path = ?").get(path) as
          | { snapshot_hash: string | null }
          | undefined;
        expect(pin?.snapshot_hash).toBe(pinned);

        ageLeases(db, path);
        db.prepare(
          "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed) " +
            "VALUES ('/bulk.ts', '13:bulk', 4000000, ?, 1)",
        ).run(Date.now() + 60_000);
        (await storeFace(cwd)).vacuumSnapshots();
        expect(
          count(db, "SELECT COUNT(*) AS count FROM file_snapshots WHERE snapshot_hash = ?", pinned),
        ).toBe(1);

        const undone = await it.undoTool.execute("c", { path });
        expect(getText(undone as never)).toContain("Undone last edit");
        expect(await readFile(path, "utf-8")).toBe(DISK_CONTENT);
      } finally {
        db.close();
      }
    });
  });

  it("cell 14 cross-table: a pruned v7 family re-materializes from disk and the shells stay untouched", async () => {
    await withTempFile("cell14.txt", DISK_CONTENT, async ({ cwd, path }) => {
      const it = setupIntegrationTest(cwd);
      await it.readTool.execute("c", { path });
      const db = new DatabaseSync(hashStorePath(cwd));
      try {
        expect(count(db, "SELECT COUNT(*) AS count FROM file_snapshots WHERE path = ?", path)).toBe(
          1,
        );
        expect(count(db, "SELECT COUNT(*) AS count FROM snapshots WHERE path = ?", path)).toBe(0);
        ageLeases(db, path);
        db.prepare(
          "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed) " +
            "VALUES ('/bulk.ts', '14:bulk', 4000000, ?, 1)",
        ).run(Date.now() + 60_000);
        (await storeFace(cwd)).vacuumSnapshots();
        expect(count(db, "SELECT COUNT(*) AS count FROM file_snapshots WHERE path = ?", path)).toBe(
          0,
        );
        expect(count(db, "SELECT COUNT(*) AS count FROM snapshots WHERE path = ?", path)).toBe(0);

        const after = await it.readTool.execute("c", { path });
        expect(count(db, "SELECT COUNT(*) AS count FROM file_snapshots WHERE path = ?", path)).toBe(
          1,
        );
        const expected = await lineHashes(DISK_CONTENT, path);
        expect(readRowHashes(getText(after))).toEqual(expected);
        expect(hashlineBodies(getText(after))).toEqual(DISK_CONTENT.split("\n"));
      } finally {
        db.close();
      }
    });
  });

  it("cell 15 the best-effort trigger reports its own failure and the read still succeeds", async () => {
    await withTempFile("cell15.txt", DISK_CONTENT, async ({ cwd, path }) => {
      const it = setupIntegrationTest(cwd);
      await seedVersions(cwd, path, 10, "seed15");
      const db = new DatabaseSync(hashStorePath(cwd));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        db.exec(
          "CREATE TRIGGER t5_break_vacuum BEFORE DELETE ON file_snapshots BEGIN " +
            "SELECT RAISE(ABORT, 'injected vacuum fault'); END",
        );

        const read = await it.readTool.execute("c", { path });
        expect(readRowHashes(getText(read))).toHaveLength(3);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("vacuum failed"));
        expect(
          count(db, "SELECT COUNT(*) AS count FROM file_snapshots WHERE path = ?", path),
        ).toBeGreaterThan(0);
      } finally {
        db.exec("DROP TRIGGER IF EXISTS t5_break_vacuum");
        warn.mockRestore();
        db.close();
      }
    });
  });
  it("cell 22 in-flight protection: the sweep never targets the row a materialization just wrote", async () => {
    await withTempFile("cell22.txt", DISK_CONTENT, async ({ cwd, path }) => {
      const it = setupIntegrationTest(cwd);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await it.readTool.execute("c", { path });
      const db = new DatabaseSync(hashStorePath(cwd));
      try {
        ageLeases(db, path);
        insertSnapshot(db, "/bulk-22.ts", "22:bulk", 4_000_000, Date.now() + 60_000);
        const written = "ALPHA\nbravo\ncharlie";
        const writtenHash = snapshotHashFor(written);
        await writeFile(path, written);
        db.exec(
          "CREATE TRIGGER guard_fresh BEFORE DELETE ON file_snapshots " +
            `WHEN OLD.snapshot_hash = '${writtenHash}' ` +
            "BEGIN SELECT RAISE(ABORT, 'the sweep evicted the row it just materialized'); END",
        );

        const next = await it.readTool.execute("c", { path });

        expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("vacuum failed"));
        expect(
          count(db, "SELECT COUNT(*) AS count FROM file_snapshots WHERE path = ?", "/bulk-22.ts"),
        ).toBe(0);
        expect(
          count(
            db,
            "SELECT COUNT(*) AS count FROM file_snapshots WHERE path = ? AND snapshot_hash = ?",
            path,
            writtenHash,
          ),
        ).toBe(1);
        expect(readRowHashes(getText(next))).toEqual(await lineHashes(written, path));
      } finally {
        db.close();
        warn.mockRestore();
      }
    });
  });

  it("cell 23 report at store open: the open trigger surfaces the deferred state", async () => {
    await withTempFile("cell23.txt", DISK_CONTENT, async ({ cwd, path }) => {
      const it = setupIntegrationTest(cwd);
      await it.readTool.execute("c", { path });
      const db = new DatabaseSync(hashStorePath(cwd));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await pinnedBulk(db, cwd, "c23", 3);
        warn.mockClear();
        await onStoreOpen(
          hashStorePath(cwd),
          { servedMetaPruneOlderThan: () => {} },
          await storeFace(cwd),
        );
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("soft overflow"));
      } finally {
        warn.mockRestore();
        db.close();
      }
    });
  });

  it("cell 24 report at materialization: the soft overflow is loud and the deferral is quiet", async () => {
    await withTempFile("cell24.txt", DISK_CONTENT, async ({ cwd, path }) => {
      const it = setupIntegrationTest(cwd);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
      clearVacuumReportForTests();
      const second = join(cwd, "cell24-second.txt");
      await writeFile(second, "delta\necho\nfoxtrot");
      try {
        await it.readTool.execute("c", { path });
        await it.readTool.execute("c", { path: second });
        expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/deferred|skipped/));
        expect(debug).not.toHaveBeenCalled();
        expect(deferredVacuumPasses()).toEqual([]);

        const db = new DatabaseSync(hashStorePath(cwd));
        try {
          const anchors = readRowHashes(getText(await it.readTool.execute("c", { path })));
          await pinnedBulk(db, cwd, "c24", 3);
          warn.mockClear();
          await it.editTool.execute("c", { path, edits: [[anchors[0]!, anchors[0]!, "ALPHA"]] });
          expect(warn).toHaveBeenCalledWith(expect.stringContaining("soft overflow"));
        } finally {
          db.close();
        }
      } finally {
        debug.mockRestore();
        warn.mockRestore();
      }
    });
  });
  it("cell 27 report at store open: a failing open sweep is loud and non-fatal", async () => {
    await withTempFile("cell27.txt", DISK_CONTENT, async ({ cwd, path }) => {
      const it = setupIntegrationTest(cwd);
      await it.readTool.execute("c", { path });
      const db = new DatabaseSync(hashStorePath(cwd));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        ageLeases(db, path);
        const bulkPath = join(cwd, "bulk-27.ts");
        await writeFile(bulkPath, "x\n");
        insertSnapshot(db, bulkPath, "27:bulk", 4_000_000, Date.now() + 60_000);
        db.exec(
          "CREATE TRIGGER break_open BEFORE DELETE ON file_snapshots " +
            "BEGIN SELECT RAISE(ABORT, 'injected open failure'); END",
        );
        warn.mockClear();

        await expect(
          onStoreOpen(
            hashStorePath(cwd),
            { servedMetaPruneOlderThan: () => {} },
            await storeFace(cwd),
          ),
        ).resolves.toBeUndefined();

        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining(`snapshot vacuum failed at store open for ${hashStorePath(cwd)}`),
        );
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("injected open failure"));
      } finally {
        warn.mockRestore();
        db.close();
      }
    });
  });

  it("cell 28 contentless upsert: refused loudly, no sweep and no store failure", async () => {
    await withTempFile("cell28.txt", DISK_CONTENT, async ({ cwd, path }) => {
      const it = setupIntegrationTest(cwd);
      await it.readTool.execute("c", { path });
      const db = new DatabaseSync(hashStorePath(cwd));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await pinnedBulk(db, cwd, "c28", 3);
        warn.mockClear();
        const face = await storeFace(cwd);
        expect(() =>
          face.upsertSnapshot(path, "legacy-only-checksum", 3, ["aaa", "bbb", "ccc"]),
        ).toThrow(/upsertSnapshot requires content/);
        expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("vacuum failed"));
        expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("soft overflow"));
      } finally {
        warn.mockRestore();
        db.close();
      }
    });
  });
});

const BULK_LINES = 2_000_000;

function snapshotCount(db: DatabaseSync): number {
  return count(db, "SELECT COUNT(*) AS count FROM file_snapshots");
}

/** Store lineage bytes at the vacuum's own price, so the budget assertions cannot drift. */
function snapshotBytes(db: DatabaseSync): number {
  const lines = count(db, "SELECT COALESCE(SUM(line_count), 0) AS count FROM file_snapshots");
  return lines * VACUUM_LINEAGE_BYTES_PER_LINE;
}

/** Two synthetic committed rows that together put an otherwise-empty store over the budget. */
function seedOverBudget(db: DatabaseSync, cwd: string, tag: string): void {
  const createdAt = Date.now() + 60_000;
  insertSnapshot(db, join(cwd, `bulk-${tag}-a.ts`), `${tag}:a`, BULK_LINES, createdAt);
  insertSnapshot(db, join(cwd, `bulk-${tag}-b.ts`), `${tag}:b`, BULK_LINES, createdAt + 1);
}

describe("retention is owed only by a fresh commit", () => {
  it("adopting an already-committed snapshot leaves an over-budget store untouched", async () => {
    await withTempFile("cell29.txt", DISK_CONTENT, async ({ cwd, path }) => {
      const store = await storeFace(cwd);
      const hashes = await lineHashes(DISK_CONTENT, path);
      store.commitSnapshot({ path, content: DISK_CONTENT, hashes: [...hashes] });
      const db = new DatabaseSync(hashStorePath(cwd));
      try {
        seedOverBudget(db, cwd, "c29");
        const rowsBefore = snapshotCount(db);
        const bytesBefore = snapshotBytes(db);
        expect(bytesBefore).toBeGreaterThan(VACUUM_GLOBAL_BUDGET_BYTES);

        store.commitSnapshot({ path, content: DISK_CONTENT, hashes: [...hashes] });

        expect(snapshotCount(db)).toBe(rowsBefore);
        expect(snapshotBytes(db)).toBe(bytesBefore);
        expect(snapshotBytes(db)).toBeGreaterThan(VACUUM_GLOBAL_BUDGET_BYTES);
      } finally {
        db.close();
      }
    });
  });

  it("a fresh commit sweeps the over-budget store back under budget and keeps its own row", async () => {
    await withTempFile("cell30.txt", DISK_CONTENT, async ({ cwd, path }) => {
      const store = await storeFace(cwd);
      const hashes = await lineHashes(DISK_CONTENT, path);
      store.commitSnapshot({ path, content: DISK_CONTENT, hashes: [...hashes] });
      const db = new DatabaseSync(hashStorePath(cwd));
      try {
        seedOverBudget(db, cwd, "c30");
        expect(snapshotBytes(db)).toBeGreaterThan(VACUUM_GLOBAL_BUDGET_BYTES);

        const fresh = "delta\necho\nfoxtrot";
        store.commitSnapshot({ path, content: fresh, hashes: await lineHashes(fresh, path) });

        expect(snapshotBytes(db)).toBeLessThanOrEqual(VACUUM_GLOBAL_BUDGET_BYTES);
        expect(
          count(
            db,
            "SELECT COUNT(*) AS count FROM file_snapshots WHERE path = ? AND snapshot_hash = ?",
            path,
            snapshotHashFor(fresh),
          ),
        ).toBe(1);
      } finally {
        db.close();
      }
    });
  });
});
