import { beforeAll, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { packedLineageBlob } from "../support/packed-lineage.js";
import { chunkPackedLineageBytes } from "../../src/snapshot-lineage.js";
import {
  LEASE_ACTIVE_TTL_MS,
  LEASE_RETIRED_GRACE_MS,
  activeLeaseCutoff,
  danglingChunklessSnapshotIds,
  danglingLeaseDeletionPredicate,
  danglingSnapshotDeletionPredicate,
  expiredActiveLeaseDeletionPredicate,
  foreignGenerationLeaseDeletionPredicate,
  foreignGenerationSnapshotDeletionPredicate,
  isDanglingSnapshotLineageRow,
  isExpiredActiveLease,
  isForeignGenerationSnapshotHash,
  isRetiredPastGraceLease,
  retiredGraceCutoff,
  retiredPastGraceLeaseDeletionPredicate,
  type SqlDeletionPredicate,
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
  const anchors = Array.from({ length: lineCount }, (_, index) =>
    index === 0 ? "AAAA" : `AA${String(index + 1).padStart(2, "0")}`,
  );
  const lineage = withLineage
    ? packedLineageBlob(
        anchors,
        anchors.map((_, index) => index + 1),
        anchors.map(() => 0),
        null,
      )
    : null;
  const info = db
    .prepare(
      "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, lineage) " +
        "VALUES (?, ?, ?, ?, 1, ?)",
    )
    .run(path, snapshotHash, lineCount, 1, lineage);
  return Number(info.lastInsertRowid);
}

function insertChunkedSnapshot(
  db: DatabaseSync,
  path: string,
  snapshotHash: string,
  options: {
    lineage: Uint8Array | null;
    lineCount: number;
    chunks?: readonly { hash: Uint8Array; data: Uint8Array }[];
  },
): number {
  for (const chunk of options.chunks ?? []) {
    db.prepare("INSERT OR IGNORE INTO lineage_chunks (chunk_hash, data) VALUES (?, ?)").run(
      chunk.hash,
      chunk.data,
    );
  }
  const info = db
    .prepare(
      "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, lineage, lineage_mode) " +
        "VALUES (?, ?, ?, ?, 1, ?, 'chunked')",
    )
    .run(path, snapshotHash, options.lineCount, 1, options.lineage);
  return Number(info.lastInsertRowid);
}

function packedTwoLines(): Uint8Array {
  return packedLineageBlob(["AAAA", "AA01"], [1, 2], [0, 0], null);
}

/**
 * Complete literal DELETE statements for every `lease-expiry` deletion predicate this file
 * exercises. A table name is a SQL identifier (SQLite has no bind parameter for one), so each
 * statement is a literal in this allowlist and the caller selects by key — no predicate fragment
 * is ever interpolated into SQL. The pinned `where` text keeps the predicate output asserted.
 */
const DELETION_SQL = {
  expiredActiveLease: {
    where: "retired_at IS NULL AND updated_at < ?",
    sql: "DELETE FROM served_leases WHERE retired_at IS NULL AND updated_at < ?",
  },
  retiredPastGraceLease: {
    where: "retired_at IS NOT NULL AND retired_at < ?",
    sql: "DELETE FROM served_leases WHERE retired_at IS NOT NULL AND retired_at < ?",
  },
  foreignGenerationLease: {
    where: "served_snapshot_hash NOT LIKE ?",
    sql: "DELETE FROM served_leases WHERE served_snapshot_hash NOT LIKE ?",
  },
  foreignGenerationSnapshot: {
    where: "snapshot_hash NOT LIKE ?",
    sql: "DELETE FROM file_snapshots WHERE snapshot_hash NOT LIKE ?",
  },
  danglingLease: {
    where:
      "NOT EXISTS (SELECT 1 FROM file_snapshots fs WHERE fs.path = served_leases.file_path AND fs.snapshot_hash = served_leases.served_snapshot_hash)",
    sql:
      "DELETE FROM served_leases WHERE NOT EXISTS (SELECT 1 FROM file_snapshots fs " +
      "WHERE fs.path = served_leases.file_path AND fs.snapshot_hash = served_leases.served_snapshot_hash)",
  },
  danglingSnapshot: {
    where:
      "line_count > 0 AND (lineage IS NULL OR CASE WHEN lineage_mode = ? THEN length(lineage) != CAST((line_count + ?) / ? AS INTEGER) * ? ELSE length(lineage) != line_count * ? END)",
    sql:
      "DELETE FROM file_snapshots WHERE line_count > 0 AND (lineage IS NULL OR CASE WHEN lineage_mode = ? " +
      "THEN length(lineage) != CAST((line_count + ?) / ? AS INTEGER) * ? ELSE length(lineage) != line_count * ? END)",
  },
} as const;

type DeletionSql = (typeof DELETION_SQL)[keyof typeof DELETION_SQL];

function deleteByPredicate(
  db: DatabaseSync,
  expected: DeletionSql,
  predicate: SqlDeletionPredicate,
): void {
  expect(predicate.sql).toBe(expected.where);
  db.prepare(expected.sql).run(...predicate.params);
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
    deleteByPredicate(db, DELETION_SQL.expiredActiveLease, expired);
    const retired = retiredPastGraceLeaseDeletionPredicate(NOW);
    deleteByPredicate(db, DELETION_SQL.retiredPastGraceLease, retired);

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
    deleteByPredicate(db, DELETION_SQL.foreignGenerationLease, lease);
    const snap = foreignGenerationSnapshotDeletionPredicate();
    deleteByPredicate(db, DELETION_SQL.foreignGenerationSnapshot, snap);

    expect(rows(db, "SELECT anchor FROM served_leases").map((r) => r.anchor)).toEqual(["keep"]);
    expect(rows(db, "SELECT path FROM file_snapshots").map((r) => r.path)).toEqual(["/keep.ts"]);
  });

  it("dangling predicates delete leases without a snapshot and packed-lineage-less snapshots with lines", () => {
    const { db } = open();
    const current = `${snapshotEpochPrefix()}abc`;
    insertSnapshot(db, "/kept.ts", current, 1, true);
    insertSnapshot(db, "/dangling.ts", `${snapshotEpochPrefix()}def`, 3, false);
    insertSnapshot(db, "/empty.ts", `${snapshotEpochPrefix()}ghi`, 0, false);
    insertLease(db, "kept", current, NOW, null, "/kept.ts");
    insertLease(db, "dangling", `${snapshotEpochPrefix()}missing`, NOW, null, "/kept.ts");

    const lease = danglingLeaseDeletionPredicate();
    deleteByPredicate(db, DELETION_SQL.danglingLease, lease);
    const snap = danglingSnapshotDeletionPredicate();
    deleteByPredicate(db, DELETION_SQL.danglingSnapshot, snap);

    expect(rows(db, "SELECT anchor FROM served_leases").map((r) => r.anchor)).toEqual(["kept"]);
    expect(rows(db, "SELECT path FROM file_snapshots ORDER BY path").map((r) => r.path)).toEqual([
      "/empty.ts",
      "/kept.ts",
    ]);
  });

  it("dangling snapshot predicate is mode-aware: healthy chunked rows and zero-line rows are kept, malformed chunked rows dropped", () => {
    const { db } = open();
    const { manifest, chunks } = chunkPackedLineageBytes(packedTwoLines());
    insertChunkedSnapshot(db, "/chunked-ok.ts", `${snapshotEpochPrefix()}ok1`, {
      lineage: manifest,
      lineCount: 2,
      chunks,
    });
    insertChunkedSnapshot(db, "/chunked-bad.ts", `${snapshotEpochPrefix()}bad1`, {
      lineage: new Uint8Array(7),
      lineCount: 2,
    });
    insertChunkedSnapshot(db, "/chunked-null.ts", `${snapshotEpochPrefix()}null1`, {
      lineage: null,
      lineCount: 2,
    });
    insertChunkedSnapshot(db, "/chunked-zero.ts", `${snapshotEpochPrefix()}zero1`, {
      lineage: new Uint8Array(0),
      lineCount: 0,
    });
    insertSnapshot(db, "/legacy-ok.ts", `${snapshotEpochPrefix()}leg1`, 2, true);

    const snap = danglingSnapshotDeletionPredicate();
    deleteByPredicate(db, DELETION_SQL.danglingSnapshot, snap);

    expect(rows(db, "SELECT path FROM file_snapshots ORDER BY path").map((r) => r.path)).toEqual([
      "/chunked-ok.ts",
      "/chunked-zero.ts",
      "/legacy-ok.ts",
    ]);
  });

  it("chunk presence validation flags chunked rows with missing or corrupt chunks fail-closed", () => {
    const { db } = open();
    const { manifest, chunks } = chunkPackedLineageBytes(packedTwoLines());
    const healthyId = insertChunkedSnapshot(db, "/chunk-healthy.ts", "h1", {
      lineage: manifest,
      lineCount: 2,
      chunks,
    });
    const missingPacked = chunkPackedLineageBytes(
      packedLineageBlob(["AAAA", "AA01"], [3, 4], [0, 0], null),
    );
    const missingId = insertChunkedSnapshot(db, "/chunk-missing.ts", "h2", {
      lineage: missingPacked.manifest,
      lineCount: 2,
    });
    const corruptPacked = chunkPackedLineageBytes(
      packedLineageBlob(["AAAA", "AA01"], [5, 6], [0, 0], null),
    );
    const corruptId = insertChunkedSnapshot(db, "/chunk-corrupt.ts", "h3", {
      lineage: corruptPacked.manifest,
      lineCount: 2,
      chunks: corruptPacked.chunks.map((chunk) => ({
        hash: chunk.hash,
        data: chunk.data.map((byte, index) => (index === 6 ? byte ^ 0xff : byte)),
      })),
    });

    const dangling = danglingChunklessSnapshotIds(db, 10);
    expect(dangling).not.toContain(healthyId);
    expect(dangling).toEqual(expect.arrayContaining([missingId, corruptId]));
    expect(
      isDanglingSnapshotLineageRow({ line_count: 0, lineage: null, lineage_mode: "chunked" }),
    ).toBe(false);
    expect(
      isDanglingSnapshotLineageRow({ line_count: 2, lineage: manifest, lineage_mode: "chunked" }),
    ).toBe(false);
    expect(
      isDanglingSnapshotLineageRow({
        line_count: 2,
        lineage: new Uint8Array(7),
        lineage_mode: "chunked",
      }),
    ).toBe(true);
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
        "VALUES (?, ?, 4000000, 1, 1)",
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
