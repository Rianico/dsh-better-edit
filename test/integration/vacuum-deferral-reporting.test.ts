import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { loadHashStore, type InternalHashStore } from "../../src/hash-store.js";
import { hashStorePath } from "../../src/store-tenancy.js";
import { initHasher } from "../../src/hashline/index.js";
import {
  clearVacuumReportForTests,
  deferredVacuumPasses,
  VACUUM_GLOBAL_BUDGET_BYTES,
  VACUUM_LINEAGE_BYTES_PER_LINE,
} from "../../src/snapshot-store/index.js";
import { getText, setupIntegrationTest, withTempFile } from "../support/fixtures.js";

beforeAll(async () => {
  await initHasher();
});

const DISK_CONTENT = "alpha\nbravo\ncharlie";
const SECOND_CONTENT = "delta\necho\nfoxtrot";

/** The hashline rows a read text carries: 4-char anchor, box-drawing separator. */
const ROW = /^[A-Za-z0-9]{4}\u2502/;

function readRowHashes(text: string): string[] {
  return text
    .split("\n")
    .filter((line) => ROW.test(line))
    .map((line) => line.slice(0, 4));
}

async function storeFace(cwd: string): Promise<InternalHashStore> {
  return (await loadHashStore(cwd)) as InternalHashStore;
}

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
 * `count` oversized versions pinned by active leases, on real files under `dir` so the store's
 * missing-path prune cannot reclaim them first.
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

/**
 * Two files in one workspace are one adoption: a read that re-serves an already-committed version
 * owes no sweep, so it records no deferral and no warning. Where a pass does run, the report key is
 * the store identity and never a file path (ADR-0064, ADR-0068).
 */
describe("vacuum deferral reporting", () => {
  it("two files in one workspace record no deferral, because adoption owes no sweep", async () => {
    await withTempFile("vacuum-a.txt", DISK_CONTENT, async ({ cwd, path }) => {
      const it = setupIntegrationTest(cwd);
      await storeFace(cwd);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
      clearVacuumReportForTests();
      const second = join(cwd, "vacuum-b.txt");
      await writeFile(second, SECOND_CONTENT);
      try {
        await it.readTool.execute("c", { path });
        await it.readTool.execute("c", { path: second });

        const warnings = warn.mock.calls.map((call) => String(call[0]));
        expect(warnings.filter((line) => /deferred|skipped/.test(line))).toEqual([]);
        expect(warnings.filter((line) => line.includes(cwd))).toEqual([]);

        expect(debug).not.toHaveBeenCalled();
        expect(deferredVacuumPasses()).toEqual([]);
      } finally {
        debug.mockRestore();
        warn.mockRestore();
      }
    });
  });

  it("genuine pressure still warns with its payload and no path", async () => {
    await withTempFile("vacuum-pressure.txt", DISK_CONTENT, async ({ cwd, path }) => {
      const it = setupIntegrationTest(cwd);
      await storeFace(cwd);
      const db = new DatabaseSync(hashStorePath(cwd));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
      clearVacuumReportForTests();
      try {
        const anchors = readRowHashes(getText(await it.readTool.execute("c", { path })));
        await pinnedBulk(db, cwd, "pressure", 3);
        warn.mockClear();
        await it.editTool.execute("c", { path, edits: [[anchors[0]!, anchors[0]!, "ALPHA"]] });

        const overflow = warn.mock.calls
          .map((call) => String(call[0]))
          .filter((line) => line.includes("soft overflow"));
        expect(overflow).toHaveLength(1);
        const line = overflow[0]!;
        const payload = line.match(/totalBytes=(\d+) pinnedBytes=(\d+) deferredBytes=(\d+)/);
        expect(payload).not.toBeNull();
        expect(Number(payload![3])).toBe(Number(payload![1]) - VACUUM_GLOBAL_BUDGET_BYTES);
        expect(line).not.toContain(cwd);
      } finally {
        debug.mockRestore();
        warn.mockRestore();
        db.close();
      }
    });
  });
});
