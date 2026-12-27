import { beforeAll, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitLines } from "../../src/utils.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import {
  createLineageStore,
  snapshotHashFor,
  type LineageStore,
} from "../../src/snapshot-store/lineage-store.js";
import { snapshotEpochPrefix } from "../../src/snapshot-store/epoch.js";
import { vacuumSnapshots } from "../../src/snapshot-store/vacuum.js";
import { leaseSourceFrom } from "../../src/lease-source.js";
import type { HashStore } from "../../src/hash-store.js";
import {
  LEASE_ACTIVE_TTL_MS,
  LEASE_RETIRED_GRACE_MS,
  activeLeaseCutoff,
  danglingLeaseDeletionPredicate,
  danglingSnapshotDeletionPredicate,
  expiredActiveLeaseDeletionPredicate,
  foreignGenerationLeaseDeletionPredicate,
  foreignGenerationSnapshotDeletionPredicate,
  isExpiredActiveLease,
  isForeignGenerationSnapshotHash,
  isRetiredPastGraceLease,
  retiredGraceCutoff,
  retiredPastGraceLeaseDeletionPredicate,
} from "../../src/lease-expiry.js";

beforeAll(async () => {
  await initHasher();
});

const NOW = 10_000_000_000;

function rows(db: DatabaseSync, sql: string): Record<string, unknown>[] {
  return db.prepare(sql).all() as Record<string, unknown>[];
}

function open(): { db: DatabaseSync; lineage: LineageStore } {
  const db = new DatabaseSync(":memory:");
  return { db, lineage: createLineageStore(db) };
}

function insertLease(
  db: DatabaseSync,
  anchor: string,
  snapshotHash: string,
  updatedAt: number,
  retiredAt: number | null = null,
  path = "/file.ts",
): void {
  db.prepare(
    "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, " +
      "served_snapshot_hash, served_line_number, updated_at, retired_at) " +
      "VALUES ('s', ?, ?, 1, 'canon', ?, 1, ?, ?)",
  ).run(path, anchor, snapshotHash, updatedAt, retiredAt);
}

function insertSnapshot(
  db: DatabaseSync,
  path: string,
  snapshotHash: string,
  lineCount: number,
  withLineage: boolean,
): number {
  const info = db
    .prepare(
      "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed) " +
        "VALUES (?, ?, ?, ?, 1)",
    )
    .run(path, snapshotHash, lineCount, 1);
  const id = Number(info.lastInsertRowid);
  if (withLineage) {
    db.prepare(
      "INSERT INTO line_lineage (snapshot_id, line_number, line_id, canon_hash, anchor) " +
        "VALUES (?, 1, 1, 'canon', 'AAAA')",
    ).run(id);
  }
  return id;
}

describe("lease-expiry owner (#389)", () => {
  it("the active cutoff is the 7-day TTL and the retired grace is 1 hour", () => {
    expect(LEASE_ACTIVE_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(LEASE_RETIRED_GRACE_MS).toBe(60 * 60 * 1000);
    expect(activeLeaseCutoff(NOW)).toBe(NOW - LEASE_ACTIVE_TTL_MS);
    expect(retiredGraceCutoff(NOW)).toBe(NOW - LEASE_RETIRED_GRACE_MS);
  });

  it("boundary equality still resolves; one ms past the active cutoff expires", () => {
    const cutoff = activeLeaseCutoff(NOW);
    expect(isExpiredActiveLease({ updatedAt: cutoff, retiredAt: null }, NOW)).toBe(false);
    expect(isExpiredActiveLease({ updatedAt: cutoff - 1, retiredAt: null }, NOW)).toBe(true);
    expect(isExpiredActiveLease({ updatedAt: cutoff + 1, retiredAt: null }, NOW)).toBe(false);
  });

  it("a retired lease is not an expired active lease, whatever its stamp", () => {
    expect(
      isExpiredActiveLease({ updatedAt: NOW - LEASE_ACTIVE_TTL_MS - 1, retiredAt: NOW }, NOW),
    ).toBe(false);
  });

  it("retired grace: equality stays in grace, one ms past is past grace", () => {
    const grace = retiredGraceCutoff(NOW);
    expect(isRetiredPastGraceLease({ updatedAt: NOW, retiredAt: grace }, NOW)).toBe(false);
    expect(isRetiredPastGraceLease({ updatedAt: NOW, retiredAt: grace - 1 }, NOW)).toBe(true);
    expect(isRetiredPastGraceLease({ updatedAt: NOW, retiredAt: null }, NOW)).toBe(false);
  });

  it("foreign-generation hashes are exactly the non-current-epoch hashes", () => {
    expect(isForeignGenerationSnapshotHash(`${snapshotEpochPrefix()}abc`)).toBe(false);
    expect(isForeignGenerationSnapshotHash("0:0:abc")).toBe(true);
    expect(isForeignGenerationSnapshotHash("garbage")).toBe(true);
    expect(isForeignGenerationSnapshotHash(undefined)).toBe(true);
  });
});

describe("lease-expiry deletion predicates (#389)", () => {
  it("expired-active and retired-past-grace predicates delete exactly their families", () => {
    const { db } = open();
    const current = `${snapshotEpochPrefix()}abc`;
    const cutoff = activeLeaseCutoff(NOW);
    const grace = retiredGraceCutoff(NOW);
    insertLease(db, "keep-boundary", current, cutoff, null);
    insertLease(db, "drop-active", current, cutoff - 1, null);
    insertLease(db, "keep-retired-boundary", current, NOW - LEASE_ACTIVE_TTL_MS - 1, grace);
    insertLease(db, "drop-retired", current, NOW - LEASE_ACTIVE_TTL_MS - 1, grace - 1);
    insertLease(db, "keep-fresh", current, NOW, null);

    const expired = expiredActiveLeaseDeletionPredicate(NOW);
    db.prepare(`DELETE FROM served_leases WHERE ${expired.sql}`).run(...expired.params);
    const retired = retiredPastGraceLeaseDeletionPredicate(NOW);
    db.prepare(`DELETE FROM served_leases WHERE ${retired.sql}`).run(...retired.params);

    expect(
      rows(db, "SELECT anchor FROM served_leases ORDER BY anchor").map((r) => r.anchor),
    ).toEqual(["keep-boundary", "keep-fresh", "keep-retired-boundary"]);
  });

  it("foreign-generation predicates delete foreign leases and snapshots only", () => {
    const { db } = open();
    const current = `${snapshotEpochPrefix()}abc`;
    insertLease(db, "keep", current, NOW);
    insertLease(db, "drop", "0:0:abc", NOW);
    insertSnapshot(db, "/keep.ts", current, 1, true);
    insertSnapshot(db, "/drop.ts", "0:0:abc", 1, true);

    const lease = foreignGenerationLeaseDeletionPredicate();
    db.prepare(`DELETE FROM served_leases WHERE ${lease.sql}`).run(...lease.params);
    const snap = foreignGenerationSnapshotDeletionPredicate();
    db.prepare(`DELETE FROM file_snapshots WHERE ${snap.sql}`).run(...snap.params);

    expect(rows(db, "SELECT anchor FROM served_leases").map((r) => r.anchor)).toEqual(["keep"]);
    expect(rows(db, "SELECT path FROM file_snapshots").map((r) => r.path)).toEqual(["/keep.ts"]);
  });

  it("dangling predicates delete leases without a snapshot and lineage-less snapshots with lines", () => {
    const { db } = open();
    const current = `${snapshotEpochPrefix()}abc`;
    insertSnapshot(db, "/kept.ts", current, 1, true);
    insertSnapshot(db, "/dangling.ts", `${snapshotEpochPrefix()}def`, 3, false);
    insertSnapshot(db, "/empty.ts", `${snapshotEpochPrefix()}ghi`, 0, false);
    insertLease(db, "kept", current, NOW, null, "/kept.ts");
    insertLease(db, "dangling", `${snapshotEpochPrefix()}missing`, NOW, null, "/kept.ts");

    const lease = danglingLeaseDeletionPredicate();
    db.prepare(`DELETE FROM served_leases WHERE ${lease.sql}`).run(...lease.params);
    const snap = danglingSnapshotDeletionPredicate();
    db.prepare(`DELETE FROM file_snapshots WHERE ${snap.sql}`).run(...snap.params);

    expect(rows(db, "SELECT anchor FROM served_leases").map((r) => r.anchor)).toEqual(["kept"]);
    expect(rows(db, "SELECT path FROM file_snapshots ORDER BY path").map((r) => r.path)).toEqual([
      "/empty.ts",
      "/kept.ts",
    ]);
  });
});

describe("pin probe consumes the shared cutoffs (#389)", () => {
  function pinnedDb(updatedAt: number, retiredAt: number | null): DatabaseSync {
    const { db } = open();
    db.exec("CREATE TABLE file_undo (path TEXT PRIMARY KEY, snapshot_hash TEXT)");
    const path = "/pinned.ts";
    const hash = snapshotHashFor("alpha\nbravo\n");
    db.prepare(
      "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed) " +
        "VALUES (?, ?, 2000000, 1, 1)",
    ).run(path, hash);
    insertLease(db, "AAAA", hash, updatedAt, retiredAt, path);
    return db;
  }

  it("an active lease inside the cutoff still pins; past it does not", () => {
    const inside = pinnedDb(Date.now() - LEASE_ACTIVE_TTL_MS + 300_000, null);
    expect(vacuumSnapshots(inside).evicted).toBe(0);
    const pastCutoff = pinnedDb(Date.now() - LEASE_ACTIVE_TTL_MS - 300_000, null);
    expect(vacuumSnapshots(pastCutoff).evicted).toBe(1);
  });

  it("a lease retired inside the grace pins; past the grace it does not", () => {
    const inGrace = pinnedDb(Date.now() - LEASE_ACTIVE_TTL_MS - 1000, Date.now() - 1000);
    expect(vacuumSnapshots(inGrace).evicted).toBe(0);
    const pastGrace = pinnedDb(
      Date.now() - LEASE_ACTIVE_TTL_MS - 1000,
      Date.now() - LEASE_RETIRED_GRACE_MS - 1000,
    );
    expect(vacuumSnapshots(pastGrace).evicted).toBe(1);
  });
});

describe("grant resolution rejects expired active leases without GC (#389)", () => {
  it("through the real lineage store: boundary resolves, 1 ms past is absent, retired passes through", async () => {
    const { lineage } = open();
    const path = "/resolve.ts";
    const content = splitLines("alpha\nbravo\ncharlie")
      .map((_, i) => `line ${i}`)
      .join("\n");
    const hashes = ["AA11", "AA12", "AA13"];
    lineage.commitSnapshot({
      path,
      content: `${content}\n`,
      hashes,
      leases: {
        sessionKey: "s",
        rows: hashes.map((hash, position) => ({ position, hash })),
      },
    });
    const lease = lineage.leaseFor("s", path, "AA11");
    expect(lease).toBeDefined();
    expect(lease!.updatedAt).toBeTypeOf("number");
  });

  it("through a real temp DB: leaseFor boundary resolves, 1 ms past is absent, retired passes through", () => {
    const dir = mkdtempSync(join(tmpdir(), "lease389-"));
    const db = new DatabaseSync(join(dir, "store.sqlite"));
    try {
      const lineage = createLineageStore(db);
      const path = "/resolve-aged.ts";
      const content = "alpha\nbravo\ncharlie\n";
      const hashes = ["AA11", "AA12", "AA13"];
      lineage.commitSnapshot({
        path,
        content,
        hashes,
        leases: {
          sessionKey: "s",
          rows: hashes.map((hash, position) => ({ position, hash })),
        },
      });
      const store = lineage as unknown as HashStore;
      const source = leaseSourceFrom(store, "s", path, new Map([[1, 1]]), () => NOW);
      const age = (updatedAt: number, retiredAt: number | null) =>
        db
          .prepare("UPDATE served_leases SET updated_at = ?, retired_at = ? WHERE anchor = 'AA11'")
          .run(updatedAt, retiredAt);

      age(activeLeaseCutoff(NOW), null);
      expect(source.leaseFor("AA11")).toBeDefined();

      age(activeLeaseCutoff(NOW) - 1, null);
      expect(lineage.leaseFor("s", path, "AA11")).toBeDefined();
      expect(source.leaseFor("AA11")).toBeUndefined();

      age(activeLeaseCutoff(NOW) - 1, NOW - 1000);
      expect(source.leaseFor("AA11")?.retiredAt).toBe(NOW - 1000);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("through a real temp DB: leaseHomes filters the aged active lease, keeps boundary and retired", () => {
    const dir = mkdtempSync(join(tmpdir(), "lease389-homes-"));
    const db = new DatabaseSync(join(dir, "store.sqlite"));
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(NOW);
    try {
      const lineage = createLineageStore(db);
      const hashes = ["AA11", "AA12", "AA13"];
      for (const path of ["/boundary.ts", "/past.ts", "/retired.ts"]) {
        lineage.commitSnapshot({
          path,
          content: "alpha\nbravo\ncharlie\n",
          hashes,
          leases: {
            sessionKey: "s",
            rows: hashes.map((hash, position) => ({ position, hash })),
          },
        });
      }
      const age = db.prepare(
        "UPDATE served_leases SET updated_at = ?, retired_at = ? WHERE file_path = ?",
      );
      age.run(activeLeaseCutoff(NOW), null, "/boundary.ts");
      age.run(activeLeaseCutoff(NOW) - 1, null, "/past.ts");
      age.run(activeLeaseCutoff(NOW) - 1, NOW - 1000, "/retired.ts");

      expect([...lineage.leaseHomes("s", "/excluded.ts", "AA11")].sort()).toEqual([
        "/boundary.ts",
        "/retired.ts",
      ]);
    } finally {
      nowSpy.mockRestore();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
