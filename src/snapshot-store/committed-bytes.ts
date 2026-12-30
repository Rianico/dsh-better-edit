/**
 * The trigger-maintained committed-snapshot byte counter (#446, ADR-0070).
 *
 * Why: vacuum's under-budget fast path reads one row instead of listing every committed
 * snapshot, and triggers keep that total exact for every writer path — including raw SQL from
 * another connection. Pricing is lineage-mode-aware: chunked rows price their manifest bytes
 * (`COALESCE(length(lineage), 0)`, zero for an empty manifest) and legacy rows price packed
 * `length(lineage)` bytes with the per-line fallback. Leaf module: hash-store and snapshot-store
 * both import it, and it imports neither, so the shared constant and installer cannot create a
 * dependency cycle.
 * Ref: docs/adr/0070-perf-absorption-schema-chain-and-digest-migration.md
 */
import type { DatabaseSync } from "node:sqlite";
import { SNAPSHOT_LINEAGE_BYTES_PER_LINE } from "../snapshot-lineage.js";
import { withTransaction } from "./txn.js";

export const SNAPSHOT_COMMITTED_BYTES_TABLE = "snapshot_committed_bytes";

export function snapshotCommittedBytesPriceSql(prefix = ""): string {
  const lineage = `${prefix}lineage`;
  const lineCount = `${prefix}line_count`;
  const lineageMode = `${prefix}lineage_mode`;
  return (
    `CASE WHEN ${prefix}committed = 1 THEN ` +
    `CASE WHEN ${lineageMode} = 'chunked' THEN COALESCE(length(${lineage}), 0) ` +
    `ELSE CASE WHEN length(${lineage}) > 0 THEN length(${lineage}) ` +
    `ELSE ${SNAPSHOT_LINEAGE_BYTES_PER_LINE} * MAX(1, ${lineCount}) END END ` +
    `ELSE 0 END`
  );
}

const SNAPSHOT_COMMITTED_BYTES_DDL =
  "CREATE TABLE IF NOT EXISTS snapshot_committed_bytes (" +
  "id INTEGER PRIMARY KEY CHECK (id = 1), " +
  "bytes INTEGER NOT NULL" +
  ")";

interface SnapshotCommittedBytesTrigger {
  readonly name: string;
  readonly sql: string;
}

const SNAPSHOT_COMMITTED_BYTES_TRIGGERS: readonly SnapshotCommittedBytesTrigger[] = [
  {
    name: "trg_snapshot_committed_bytes_insert",
    sql:
      "CREATE TRIGGER trg_snapshot_committed_bytes_insert " +
      "AFTER INSERT ON file_snapshots BEGIN " +
      "UPDATE snapshot_committed_bytes SET bytes = bytes + " +
      `(${snapshotCommittedBytesPriceSql("NEW.")}) ` +
      "WHERE id = 1; END",
  },
  {
    name: "trg_snapshot_committed_bytes_delete",
    sql:
      "CREATE TRIGGER trg_snapshot_committed_bytes_delete " +
      "AFTER DELETE ON file_snapshots BEGIN " +
      "UPDATE snapshot_committed_bytes SET bytes = bytes - " +
      `(${snapshotCommittedBytesPriceSql("OLD.")}) ` +
      "WHERE id = 1; END",
  },
  {
    name: "trg_snapshot_committed_bytes_update",
    sql:
      "CREATE TRIGGER trg_snapshot_committed_bytes_update " +
      "AFTER UPDATE OF committed, lineage, lineage_mode ON file_snapshots BEGIN " +
      "UPDATE snapshot_committed_bytes SET bytes = bytes - " +
      `(${snapshotCommittedBytesPriceSql("OLD.")}) + ` +
      `(${snapshotCommittedBytesPriceSql("NEW.")}) ` +
      "WHERE id = 1; END",
  },
];

const SNAPSHOT_COMMITTED_BYTES_TRIGGER_DROPS: readonly string[] = [
  "DROP TRIGGER IF EXISTS trg_snapshot_committed_bytes_insert",
  "DROP TRIGGER IF EXISTS trg_snapshot_committed_bytes_delete",
  "DROP TRIGGER IF EXISTS trg_snapshot_committed_bytes_update",
];

function normalizeTriggerSql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim();
}

function snapshotCommittedBytesCounterReady(db: DatabaseSync): boolean {
  try {
    const row = db.prepare("SELECT bytes FROM snapshot_committed_bytes WHERE id = 1").get() as
      | { bytes?: unknown }
      | undefined;
    if (
      row === undefined ||
      typeof row.bytes !== "number" ||
      !Number.isSafeInteger(row.bytes) ||
      row.bytes < 0
    ) {
      return false;
    }
    const names = SNAPSHOT_COMMITTED_BYTES_TRIGGERS.map((trigger) => trigger.name);
    const stored = db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name IN (?, ?, ?)")
      .all(...names) as { name?: unknown; sql?: unknown }[];
    if (stored.length !== SNAPSHOT_COMMITTED_BYTES_TRIGGERS.length) return false;
    const byName = new Map<string, string>();
    for (const entry of stored) {
      if (typeof entry.name !== "string" || typeof entry.sql !== "string") return false;
      byName.set(entry.name, entry.sql);
    }
    for (const trigger of SNAPSHOT_COMMITTED_BYTES_TRIGGERS) {
      const actual = byName.get(trigger.name);
      if (
        actual === undefined ||
        normalizeTriggerSql(actual) !== normalizeTriggerSql(trigger.sql)
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Provision the committed-byte counter lazily. A healthy store answers one indexed row read plus
 * one trigger-definition check and returns without taking a write lock; any mismatch (missing
 * table/row/trigger, stale trigger body, invalid or negative bytes) drops and recreates the
 * triggers and recomputes bytes from existing rows in one transaction, so a crash leaves the
 * previous schema untouched rather than a table without its counter.
 */
export function ensureSnapshotCommittedBytesCounter(db: DatabaseSync): void {
  if (snapshotCommittedBytesCounterReady(db)) return;
  withTransaction(db, () => {
    db.exec(SNAPSHOT_COMMITTED_BYTES_DDL);
    for (const drop of SNAPSHOT_COMMITTED_BYTES_TRIGGER_DROPS) db.exec(drop);
    for (const trigger of SNAPSHOT_COMMITTED_BYTES_TRIGGERS) db.exec(trigger.sql);
    db.prepare(
      "INSERT OR REPLACE INTO snapshot_committed_bytes (id, bytes) " +
        `SELECT 1, COALESCE(SUM(${snapshotCommittedBytesPriceSql()}), 0) ` +
        "FROM file_snapshots",
    ).run();
  });
}
