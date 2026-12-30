/**
 * Sparse lease grants and the lease refresh horizon (#406): committed diff rows (and drift rows)
 * are the only upserted leases, while stale active leases re-stamp in one UPDATE past the horizon.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  LEASE_ACTIVE_TTL_MS,
  LEASE_RETIRED_GRACE_MS,
  SERVED_LEASE_REFRESH_INTERVAL_MS,
  SERVED_TTL_MS,
} from "../../src/constants.js";
import { isExpiredActiveLease, isRetiredPastGraceLease } from "../../src/lease-expiry.js";
import {
  createLineageStore,
  snapshotHashFor,
  type CommitSnapshotInput,
  type LineageStore,
} from "../../src/snapshot-store/lineage-store.js";
import { initHasher, lineHashesPure } from "../../src/hashline/index.js";
import { loadHashStore, loadServedStore, type InternalHashStore } from "../../src/hash-store.js";
import { hashStorePath } from "../../src/store-tenancy.js";
import { buildBatchResult } from "../../src/edit-response.js";
import { extractHash, getText, setupIntegrationTest, withTempFile } from "../support/fixtures.js";
import { validAnchor, validAnchorsFor } from "../support/packed-lineage.js";

beforeAll(async () => {
  await initHasher();
});

function openLineage(): { db: DatabaseSync; lineage: LineageStore } {
  const db = new DatabaseSync(":memory:");
  return { db, lineage: createLineageStore(db) };
}

interface LeaseWrite {
  op: string;
  anchor: string;
}

function startLeaseWriteLog(db: DatabaseSync): void {
  db.exec("CREATE TABLE lease_writes (op TEXT NOT NULL, anchor TEXT NOT NULL)");
  db.exec(
    "CREATE TRIGGER lease_insert_log AFTER INSERT ON served_leases " +
      "BEGIN INSERT INTO lease_writes VALUES ('insert', NEW.anchor); END;",
  );
  db.exec(
    "CREATE TRIGGER lease_update_log AFTER UPDATE ON served_leases " +
      "BEGIN INSERT INTO lease_writes VALUES ('update', NEW.anchor); END;",
  );
}

function leaseWrites(db: DatabaseSync): LeaseWrite[] {
  return db.prepare("SELECT op, anchor FROM lease_writes").all() as unknown as LeaseWrite[];
}

const CONTENT_A = "alpha\nbeta\ngamma\ndelta\nepsilon";
const CONTENT_B = "alpha\nbeta\nGAMMA\ndelta\nepsilon";

function anchorsForB(tag: string): string[] {
  const anchors = validAnchorsFor(CONTENT_A, tag);
  anchors[2] = validAnchor(`${tag}-changed`, 0);
  return anchors;
}

const ALL_ROWS = (hashes: readonly string[]): { position: number; hash: string }[] =>
  hashes.map((hash, position) => ({ position, hash }));

describe("sparse lease grant — lineage store", () => {
  it("grants only the listed rows and leaves other active leases untouched inside the horizon", () => {
    const { db, lineage } = openLineage();
    const path = "/sparse.ts";
    const session = "s1";
    const anchorsA = validAnchorsFor(CONTENT_A, "sparse-unit-1");
    const anchorsB = anchorsForB("sparse-unit-1");
    expect(anchorsB[2]).not.toBe(anchorsA[2]);

    lineage.commitSnapshot({
      path,
      content: CONTENT_A,
      hashes: anchorsA,
      leases: { sessionKey: session, rows: ALL_ROWS(anchorsA) },
    });
    const before = anchorsA.map((hash) => lineage.leaseFor(session, path, hash)!);
    const freshStamp = Date.now() - 10_000;
    db.prepare(
      "UPDATE served_leases SET updated_at = ? WHERE session_id = ? AND file_path = ?",
    ).run(freshStamp, session, path);
    startLeaseWriteLog(db);

    lineage.commitSnapshot({
      path,
      content: CONTENT_B,
      hashes: anchorsB,
      leases: {
        sessionKey: session,
        rows: [
          { position: 0, hash: anchorsB[0]! },
          { position: 2, hash: anchorsB[2]! },
        ],
        refreshRemaining: true,
      },
    });

    const hashA = snapshotHashFor(CONTENT_A);
    const hashB = snapshotHashFor(CONTENT_B);
    const grantedExisting = lineage.leaseFor(session, path, anchorsB[0]!)!;
    expect(grantedExisting.updatedAt).toBeGreaterThan(freshStamp);
    expect(grantedExisting.snapshotHash).toBe(hashB);
    expect(grantedExisting.retiredAt).toBeNull();
    const grantedChanged = lineage.leaseFor(session, path, anchorsB[2]!)!;
    expect(grantedChanged.snapshotHash).toBe(hashB);
    expect(grantedChanged.lineNumber).toBe(3);
    expect(grantedChanged.lineId).not.toBe(before[2]!.lineId);
    for (const index of [1, 3, 4]) {
      const lease = lineage.leaseFor(session, path, anchorsA[index]!)!;
      expect(lease.updatedAt, `anchor index ${index}`).toBe(freshStamp);
      expect(lease.snapshotHash, `anchor index ${index}`).toBe(hashA);
      expect(lease.retiredAt, `anchor index ${index}`).toBeNull();
    }
    const retiredOld = lineage.leaseFor(session, path, anchorsA[2]!)!;
    expect(retiredOld.retiredAt).not.toBeNull();
    expect(retiredOld.snapshotHash).toBe(hashA);
    expect(retiredOld.updatedAt).toBe(freshStamp);

    const writes = leaseWrites(db);
    expect(writes.map((write) => write.anchor).sort()).toEqual(
      [anchorsA[0]!, anchorsA[2]!, anchorsB[2]!].sort(),
    );
    expect(writes.filter((write) => write.op === "insert").map((write) => write.anchor)).toEqual([
      anchorsB[2]!,
    ]);
  });

  it("never grants anchors absent from the listed rows", () => {
    const { lineage } = openLineage();
    const path = "/only.ts";
    const content = "alpha\nbeta\ngamma";
    const hashes = validAnchorsFor(content, "sparse-only");
    lineage.commitSnapshot({
      path,
      content,
      hashes,
      leases: {
        sessionKey: "fresh",
        rows: [
          { position: 1, hash: hashes[1]! },
          { position: 0, hash: null },
        ],
      },
    });
    expect(lineage.leaseFor("fresh", path, hashes[1]!)).toBeDefined();
    expect(lineage.leaseFor("fresh", path, hashes[0]!)).toBeUndefined();
    expect(lineage.leaseFor("fresh", path, hashes[2]!)).toBeUndefined();
  });

  it("refreshes stale active leases past the horizon, skips fresh and retired ones, and retires first", () => {
    const { db, lineage } = openLineage();
    const path = "/refresh.ts";
    const session = "s2";
    const anchorsA = validAnchorsFor(CONTENT_A, "sparse-unit-2");
    const anchorsB = anchorsForB("sparse-unit-2");
    lineage.commitSnapshot({
      path,
      content: CONTENT_A,
      hashes: anchorsA,
      leases: { sessionKey: session, rows: ALL_ROWS(anchorsA) },
    });
    const now = Date.now();
    const staleStamp = now - SERVED_LEASE_REFRESH_INTERVAL_MS - 5_000;
    const freshStamp = now - 10_000;
    const retiredStamp = now - 1_000;
    const setUpdated = db.prepare(
      "UPDATE served_leases SET updated_at = ? " +
        "WHERE session_id = ? AND file_path = ? AND anchor = ?",
    );
    setUpdated.run(staleStamp, session, path, anchorsA[0]!);
    setUpdated.run(freshStamp, session, path, anchorsA[1]!);
    setUpdated.run(staleStamp, session, path, anchorsA[2]!);
    setUpdated.run(staleStamp, session, path, anchorsA[3]!);
    setUpdated.run(staleStamp, session, path, anchorsA[4]!);
    db.prepare(
      "UPDATE served_leases SET retired_at = ? " +
        "WHERE session_id = ? AND file_path = ? AND anchor = ?",
    ).run(retiredStamp, session, path, anchorsA[4]!);
    startLeaseWriteLog(db);

    const commitAt = Date.now();
    lineage.commitSnapshot({
      path,
      content: CONTENT_B,
      hashes: anchorsB,
      leases: {
        sessionKey: session,
        rows: [{ position: 2, hash: anchorsB[2]! }],
        refreshRemaining: true,
      },
    });

    const hashA = snapshotHashFor(CONTENT_A);
    const hashB = snapshotHashFor(CONTENT_B);
    for (const index of [0, 3]) {
      const lease = lineage.leaseFor(session, path, anchorsA[index]!)!;
      expect(lease.snapshotHash, `anchor index ${index}`).toBe(hashB);
      expect(lease.updatedAt, `anchor index ${index}`).toBeGreaterThanOrEqual(commitAt);
      expect(lease.retiredAt, `anchor index ${index}`).toBeNull();
    }
    const fresh = lineage.leaseFor(session, path, anchorsA[1]!)!;
    expect(fresh.snapshotHash).toBe(hashA);
    expect(fresh.updatedAt).toBe(freshStamp);
    expect(fresh.retiredAt).toBeNull();

    const absentRetired = lineage.leaseFor(session, path, anchorsA[2]!)!;
    expect(absentRetired.retiredAt).not.toBeNull();
    expect(absentRetired.snapshotHash).toBe(hashA);
    expect(absentRetired.updatedAt).toBe(staleStamp);

    const retiredLease = lineage.leaseFor(session, path, anchorsA[4]!)!;
    expect(retiredLease.retiredAt).toBe(retiredStamp);
    expect(retiredLease.snapshotHash).toBe(hashA);
    expect(retiredLease.updatedAt).toBe(staleStamp);

    const granted = lineage.leaseFor(session, path, anchorsB[2]!)!;
    expect(granted.snapshotHash).toBe(hashB);
    expect(granted.updatedAt).toBeGreaterThanOrEqual(commitAt);
    expect(granted.retiredAt).toBeNull();

    const writes = leaseWrites(db);
    expect(writes.map((write) => write.anchor).sort()).toEqual(
      [anchorsA[0]!, anchorsA[2]!, anchorsA[3]!, anchorsB[2]!].sort(),
    );
    expect(writes.some((write) => write.op === "update" && write.anchor === anchorsB[2]!)).toBe(
      false,
    );

    db.exec("DELETE FROM lease_writes");
    lineage.commitSnapshot({
      path,
      content: CONTENT_B,
      hashes: anchorsB,
      leases: { sessionKey: session, rows: [], refreshRemaining: true },
    });
    expect(leaseWrites(db)).toEqual([]);
  });

  it("keeps the 7-day active lease TTL, the retired grace and the 60s refresh horizon", () => {
    expect(SERVED_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(LEASE_ACTIVE_TTL_MS).toBe(SERVED_TTL_MS);
    expect(LEASE_RETIRED_GRACE_MS).toBe(60 * 60 * 1000);
    expect(SERVED_LEASE_REFRESH_INTERVAL_MS).toBe(60_000);
    const now = 1_000_000_000_000;
    expect(
      isExpiredActiveLease({ updatedAt: now - LEASE_ACTIVE_TTL_MS, retiredAt: null }, now),
    ).toBe(false);
    expect(
      isExpiredActiveLease({ updatedAt: now - LEASE_ACTIVE_TTL_MS - 1, retiredAt: null }, now),
    ).toBe(true);
    expect(
      isRetiredPastGraceLease({ updatedAt: now, retiredAt: now - LEASE_RETIRED_GRACE_MS }, now),
    ).toBe(false);
    expect(
      isRetiredPastGraceLease({ updatedAt: now, retiredAt: now - LEASE_RETIRED_GRACE_MS - 1 }, now),
    ).toBe(true);
  });
});

describe("sparse lease grant — edit response rows", () => {
  it("exposes the diff-only rows beside the dense mirror rows", () => {
    const original = Array.from({ length: 10 }, (_, index) => `o${index + 1}`).join("\n") + "\n";
    const result = original.replace("o5\n", "O5\n");
    const originalHashes = lineHashesPure(original);
    const resultHashes = lineHashesPure(result);
    const built = buildBatchResult([
      {
        path: "a.txt",
        originalNormalized: original,
        result,
        originalHashes,
        resultHashes,
        warnings: undefined,
        driftNotice: undefined,
        appliedCount: 1,
        noopCount: 0,
        totalAddedLines: 1,
        totalRemovedLines: 1,
      },
    ]);
    const entry = built.details.servedByPath![0]!;
    expect(entry.servedRows).toHaveLength(10);
    expect(entry.diffServedRows.map((row) => row.position)).toEqual([3, 4, 5]);
    expect(entry.diffServedRows.every((row) => row.hash === resultHashes[row.position])).toBe(true);
    expect(entry.driftServedRows).toEqual([]);
  });
});

interface CommitCall {
  input: CommitSnapshotInput;
}

function spyLeaseCommits(store: InternalHashStore): {
  calls: CommitCall[];
  restore: () => void;
} {
  const calls: CommitCall[] = [];
  const original = store.commitSnapshot.bind(store);
  const spy = vi.spyOn(store, "commitSnapshot").mockImplementation((input) => {
    calls.push({ input });
    return original(input);
  });
  return { calls, restore: () => spy.mockRestore() };
}

describe("sparse lease grant — edit and undo through the tools", () => {
  it("an edit leases only diff rows inside the horizon, then refreshes stale active leases", async () => {
    const content = Array.from({ length: 20 }, (_, index) => `line_${index + 1}`).join("\n") + "\n";
    await withTempFile("sparse_edit.txt", content, async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const sessionKey = harness.sessionKey;
      const readText = getText(await harness.readTool.execute("read", { path: "sparse_edit.txt" }));
      const anchors = readText
        .split("\n")
        .filter((line) => line.includes("│"))
        .map((line) => extractHash(line));
      expect(anchors).toHaveLength(20);
      const store = (await loadHashStore(cwd)) as InternalHashStore;
      const hashA = snapshotHashFor(content);
      const before = anchors.map((anchor) => store.leaseFor(sessionKey, path, anchor)!);
      expect(before.every((lease) => lease.snapshotHash === hashA)).toBe(true);

      const spy = spyLeaseCommits(store);
      const editText = getText(
        await harness.editTool.execute("edit", {
          path: "sparse_edit.txt",
          edits: [{ anchor_from: anchors[9]!, anchor_to: anchors[9]!, text: "line_10 edited" }],
        }),
      );
      spy.restore();
      expect(editText).toContain("Successfully edited");
      const editedContent = await readFile(path, "utf-8");
      const hashB = snapshotHashFor(editedContent);
      const leaseCall = spy.calls.find((call) => call.input.leases?.refreshRemaining === true);
      expect(leaseCall).toBeDefined();
      expect(leaseCall!.input.leases!.rows.map((row) => row.position)).toEqual([8, 9, 10]);

      const lineageB = store.lineageFor(path, hashB);
      const editedAnchor = lineageB[9]!.anchor;
      expect(editedAnchor).not.toBe(anchors[9]);
      const editedLease = store.leaseFor(sessionKey, path, editedAnchor)!;
      expect(editedLease.snapshotHash).toBe(hashB);
      expect(editedLease.lineNumber).toBe(10);
      expect(editedLease.retiredAt).toBeNull();
      expect(store.leaseFor(sessionKey, path, anchors[8]!)!.snapshotHash).toBe(hashB);
      expect(store.leaseFor(sessionKey, path, anchors[10]!)!.snapshotHash).toBe(hashB);
      const untouched = store.leaseFor(sessionKey, path, anchors[0]!)!;
      expect(untouched.snapshotHash).toBe(hashA);
      expect(untouched.updatedAt).toBe(before[0]!.updatedAt);
      const oldEdited = store.leaseFor(sessionKey, path, anchors[9]!)!;
      expect(oldEdited.retiredAt).not.toBeNull();
      expect(oldEdited.snapshotHash).toBe(hashA);
      expect(oldEdited.updatedAt).toBe(before[9]!.updatedAt);
      const served = await loadServedStore(cwd);
      expect(served.getServed(sessionKey, path)).toEqual(lineageB.map((row) => row.anchor));

      const staleStamp = Date.now() - SERVED_LEASE_REFRESH_INTERVAL_MS - 5_000;
      const db = new DatabaseSync(hashStorePath(cwd));
      db.prepare(
        "UPDATE served_leases SET updated_at = ? WHERE session_id = ? AND file_path = ?",
      ).run(staleStamp, sessionKey, path);
      db.close();
      const secondEdit = getText(
        await harness.editTool.execute("edit", {
          path: "sparse_edit.txt",
          edits: [
            {
              anchor_from: lineageB[1]!.anchor,
              anchor_to: lineageB[1]!.anchor,
              text: "line_2 changed",
            },
          ],
        }),
      );
      expect(secondEdit).toContain("Successfully edited");
      const finalContent = await readFile(path, "utf-8");
      const hashC = snapshotHashFor(finalContent);
      const lineageC = store.lineageFor(path, hashC);
      for (const row of lineageC) {
        const lease = store.leaseFor(sessionKey, path, row.anchor)!;
        expect(lease.snapshotHash, `line ${row.lineNumber}`).toBe(hashC);
        expect(lease.updatedAt, `line ${row.lineNumber}`).toBeGreaterThan(staleStamp);
        expect(lease.retiredAt, `line ${row.lineNumber}`).toBeNull();
      }
      const retiredLongAgo = store.leaseFor(sessionKey, path, anchors[9]!)!;
      expect(retiredLongAgo.retiredAt).not.toBeNull();
      expect(retiredLongAgo.snapshotHash).toBe(hashA);
      expect(retiredLongAgo.updatedAt).toBe(staleStamp);
      const retiredJustNow = store.leaseFor(sessionKey, path, anchors[1]!)!;
      expect(retiredJustNow.retiredAt).not.toBeNull();
      expect(retiredJustNow.snapshotHash).toBe(hashA);
      expect(retiredJustNow.updatedAt).toBe(staleStamp);
    });
  });

  it("an edit leases the rows its drift notice showed alongside the diff rows", async () => {
    const content = Array.from({ length: 20 }, (_, index) => `row_${index + 1}`).join("\n") + "\n";
    await withTempFile("drift_lease.txt", content, async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const sessionKey = harness.sessionKey;
      const readText = getText(await harness.readTool.execute("read", { path: "drift_lease.txt" }));
      const anchors = readText
        .split("\n")
        .filter((line) => line.includes("│"))
        .map((line) => extractHash(line));
      const driftedContent = content.replace("row_16\n", "row_16 drifted\n");
      await writeFile(path, driftedContent, "utf-8");
      const store = (await loadHashStore(cwd)) as InternalHashStore;
      const hashA = snapshotHashFor(content);

      const spy = spyLeaseCommits(store);
      const editText = getText(
        await harness.editTool.execute("edit", {
          path: "drift_lease.txt",
          edits: [{ anchor_from: anchors[1]!, anchor_to: anchors[1]!, text: "row_2 edited" }],
        }),
      );
      spy.restore();
      expect(editText).toContain("Successfully edited");
      const leaseCall = spy.calls.find((call) => call.input.leases?.refreshRemaining === true);
      expect(leaseCall).toBeDefined();
      expect(leaseCall!.input.leases!.rows.map((row) => row.position)).toEqual([
        0, 1, 2, 14, 15, 16,
      ]);

      const finalContent = await readFile(path, "utf-8");
      const hashB = snapshotHashFor(finalContent);
      const lineageB = store.lineageFor(path, hashB);
      for (const position of [14, 15, 16]) {
        const lease = store.leaseFor(sessionKey, path, lineageB[position]!.anchor)!;
        expect(lease, `drift row ${position + 1}`).toBeDefined();
        expect(lease.snapshotHash, `drift row ${position + 1}`).toBe(hashB);
        expect(lease.retiredAt, `drift row ${position + 1}`).toBeNull();
      }
      const farLease = store.leaseFor(sessionKey, path, anchors[9]!)!;
      expect(farLease.snapshotHash).toBe(hashA);
    });
  });

  it("undo leases only the restored diff rows and refreshes stale active leases to the restored snapshot", async () => {
    const content = Array.from({ length: 10 }, (_, index) => `u${index + 1}`).join("\n") + "\n";
    await withTempFile("undo_sparse.txt", content, async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const sessionKey = harness.sessionKey;
      const readText = getText(await harness.readTool.execute("read", { path: "undo_sparse.txt" }));
      const anchors = readText
        .split("\n")
        .filter((line) => line.includes("│"))
        .map((line) => extractHash(line));
      const store = (await loadHashStore(cwd)) as InternalHashStore;
      const hashA = snapshotHashFor(content);

      await harness.editTool.execute("edit", {
        path: "undo_sparse.txt",
        edits: [{ anchor_from: anchors[4]!, anchor_to: anchors[4]!, text: "U5" }],
      });
      const editedContent = await readFile(path, "utf-8");
      const hashB = snapshotHashFor(editedContent);
      const staleStamp = Date.now() - SERVED_LEASE_REFRESH_INTERVAL_MS - 5_000;
      const db = new DatabaseSync(hashStorePath(cwd));
      db.prepare(
        "UPDATE served_leases SET served_snapshot_hash = ?, updated_at = ? " +
          "WHERE session_id = ? AND file_path = ? AND retired_at IS NULL",
      ).run(hashB, staleStamp, sessionKey, path);
      db.close();

      const spy = spyLeaseCommits(store);
      const undoTool = harness.getTool("undo_last_edit");
      const undoText = getText(await undoTool.execute("undo", { path: "undo_sparse.txt" }));
      spy.restore();
      expect(undoText).toContain("Undone last edit");
      const leaseCall = spy.calls.find((call) => call.input.leases?.refreshRemaining === true);
      expect(leaseCall).toBeDefined();
      expect(leaseCall!.input.leases!.rows.map((row) => row.position)).toEqual([3, 4, 5]);
      expect(await readFile(path, "utf-8")).toBe(content);

      const lineageA = store.lineageFor(path, hashA);
      for (const row of lineageA) {
        const lease = store.leaseFor(sessionKey, path, row.anchor)!;
        expect(lease.snapshotHash, `line ${row.lineNumber}`).toBe(hashA);
        expect(lease.updatedAt, `line ${row.lineNumber}`).toBeGreaterThan(staleStamp);
        expect(lease.retiredAt, `line ${row.lineNumber}`).toBeNull();
      }
      const restored = await loadServedStore(cwd);
      expect(restored.getServed(sessionKey, path)).toEqual(anchors);
    });
  });

  it("correlated undo leases only the restored diff rows and refreshes remaining active leases", async () => {
    const targetContent =
      Array.from({ length: 8 }, (_, index) => `t${index + 1}`).join("\n") + "\n";
    const sourceContent =
      Array.from({ length: 8 }, (_, index) => `s${index + 1}`).join("\n") + "\n";
    await withTempFile("target.txt", targetContent, async ({ cwd }) => {
      const sourcePath = join(cwd, "source.txt");
      await writeFile(sourcePath, sourceContent, "utf-8");
      const harness = setupIntegrationTest(cwd);
      const sessionKey = harness.sessionKey;
      const readAnchors = async (name: string): Promise<string[]> =>
        getText(await harness.readTool.execute("read", { path: name }))
          .split("\n")
          .filter((line) => line.includes("│"))
          .map((line) => extractHash(line));
      const targetAnchors = await readAnchors("target.txt");
      const sourceAnchors = await readAnchors("source.txt");
      await harness.editTool.execute("cut", {
        file: "target.txt",
        edits: [
          {
            anchor_from: targetAnchors[1]!,
            anchor_to: targetAnchors[1]!,
            text_ref: {
              anchor_from: sourceAnchors[0]!,
              anchor_to: sourceAnchors[0]!,
              file: "source.txt",
              mode: "cut",
            },
          },
        ],
      });
      expect(await readFile(join(cwd, "target.txt"), "utf-8")).toBe(
        "t1\ns1\nt3\nt4\nt5\nt6\nt7\nt8\n",
      );
      const store = (await loadHashStore(cwd)) as InternalHashStore;
      const spy = spyLeaseCommits(store);
      const undoTool = harness.getTool("undo_last_edit");
      const undoText = getText(await undoTool.execute("undo", { path: "target.txt" }));
      spy.restore();
      expect(undoText).toContain("Undone last edit");
      const leaseCalls = spy.calls.filter((call) => call.input.leases?.refreshRemaining === true);
      expect(leaseCalls).toHaveLength(2);
      const positions = leaseCalls
        .map((call) => call.input.leases!.rows.map((row) => row.position).join(","))
        .sort();
      expect(positions).toEqual(["0,1", "0,1,2"]);
      expect(leaseCalls.every((call) => (call.input.leases?.rows.length ?? 0) < 8)).toBe(true);
      const restoredTarget = await loadServedStore(cwd);
      expect(restoredTarget.getServed(sessionKey, join(cwd, "target.txt"))).toEqual(targetAnchors);
      expect(restoredTarget.getServed(sessionKey, sourcePath)).toEqual(sourceAnchors);
    });
  });
});
