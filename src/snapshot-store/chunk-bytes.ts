/**
 * The trigger-maintained byte and generation counter for deduplicated lineage chunks (#407),
 * ported from upstream `e67d26d` (#456). Vacuum's dedup-aware total is this counter plus the
 * committed-snapshot counter (manifests + legacy packed rows), so each shared chunk is priced once.
 * Ref: docs/adr/0070-perf-absorption-schema-chain-and-digest-migration.md
 */
import type { DatabaseSync } from "node:sqlite";
import { emitPluginNotice } from "../notice-channel.js";

export const SNAPSHOT_CHUNK_BYTES_TABLE = "snapshot_chunk_bytes";

const SNAPSHOT_CHUNK_BYTES_DDL =
  "CREATE TABLE IF NOT EXISTS snapshot_chunk_bytes (" +
  "id INTEGER PRIMARY KEY CHECK (id = 1), " +
  "bytes INTEGER NOT NULL, " +
  "generation INTEGER NOT NULL DEFAULT 0" +
  ")";

interface SnapshotChunkBytesTrigger {
  readonly name: string;
  readonly sql: string;
}

const SNAPSHOT_CHUNK_BYTES_TRIGGERS: readonly SnapshotChunkBytesTrigger[] = [
  {
    name: "trg_snapshot_chunk_bytes_insert",
    sql:
      "CREATE TRIGGER trg_snapshot_chunk_bytes_insert " +
      "AFTER INSERT ON lineage_chunks BEGIN " +
      // Ref: docs/adr/0070-perf-absorption-schema-chain-and-digest-migration.md — INSERT and DELETE also bump the generation (not only UPDATE): every cache keyed on it must miss on a replaced or removed chunk row.
      "UPDATE snapshot_chunk_bytes SET bytes = bytes + length(NEW.data), generation = generation + 1 " +
      "WHERE id = 1; END",
  },
  {
    name: "trg_snapshot_chunk_bytes_delete",
    sql:
      "CREATE TRIGGER trg_snapshot_chunk_bytes_delete " +
      "AFTER DELETE ON lineage_chunks BEGIN " +
      "UPDATE snapshot_chunk_bytes SET bytes = bytes - length(OLD.data), generation = generation + 1 " +
      "WHERE id = 1; END",
  },
  {
    // Ref: docs/adr/0070-perf-absorption-schema-chain-and-digest-migration.md — any chunk update bumps the generation and re-prices bytes by the length delta, so an UPDATE of `data` can never strand the counter.
    name: "trg_snapshot_chunk_generation_update",
    sql:
      "CREATE TRIGGER trg_snapshot_chunk_generation_update " +
      "AFTER UPDATE ON lineage_chunks BEGIN " +
      "UPDATE snapshot_chunk_bytes SET bytes = bytes - length(OLD.data) + length(NEW.data), generation = generation + 1 " +
      "WHERE id = 1; END",
  },
];

const SNAPSHOT_CHUNK_BYTES_TRIGGER_DROPS: readonly string[] = [
  "DROP TRIGGER IF EXISTS trg_snapshot_chunk_bytes_insert",
  "DROP TRIGGER IF EXISTS trg_snapshot_chunk_bytes_delete",
  "DROP TRIGGER IF EXISTS trg_snapshot_chunk_generation_update",
];

function normalizeTriggerSql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim();
}

export interface SnapshotChunkCounter {
  bytes: number;
  generation: number;
}

/** One validated counter row, or `undefined` when the table or row is absent or malformed. */
export function readSnapshotChunkCounter(db: DatabaseSync): SnapshotChunkCounter | undefined {
  try {
    const row = db
      .prepare("SELECT bytes, generation FROM snapshot_chunk_bytes WHERE id = 1")
      .get() as { bytes?: unknown; generation?: unknown } | undefined;
    if (
      row === undefined ||
      typeof row.bytes !== "number" ||
      !Number.isSafeInteger(row.bytes) ||
      row.bytes < 0 ||
      typeof row.generation !== "number" ||
      !Number.isSafeInteger(row.generation) ||
      row.generation < 0
    ) {
      return undefined;
    }
    return { bytes: row.bytes, generation: row.generation };
  } catch {
    return undefined;
  }
}

function snapshotChunkBytesCounterReady(db: DatabaseSync): boolean {
  try {
    const row = db
      .prepare("SELECT bytes, generation FROM snapshot_chunk_bytes WHERE id = 1")
      .get() as { bytes?: unknown; generation?: unknown } | undefined;
    if (
      row === undefined ||
      typeof row.bytes !== "number" ||
      !Number.isSafeInteger(row.bytes) ||
      row.bytes < 0 ||
      typeof row.generation !== "number" ||
      !Number.isSafeInteger(row.generation) ||
      row.generation < 0
    ) {
      return false;
    }
    const names = SNAPSHOT_CHUNK_BYTES_TRIGGERS.map((trigger) => trigger.name);
    const stored = db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name IN (?, ?, ?)")
      .all(...names) as { name?: unknown; sql?: unknown }[];
    if (stored.length !== SNAPSHOT_CHUNK_BYTES_TRIGGERS.length) return false;
    const byName = new Map<string, string>();
    for (const entry of stored) {
      if (typeof entry.name !== "string" || typeof entry.sql !== "string") return false;
      byName.set(entry.name, entry.sql);
    }
    for (const trigger of SNAPSHOT_CHUNK_BYTES_TRIGGERS) {
      const actual = byName.get(trigger.name);
      if (
        actual === undefined ||
        normalizeTriggerSql(actual) !== normalizeTriggerSql(trigger.sql)
      ) {
        return false;
      }
    }
    // Ref: docs/adr/0070-perf-absorption-schema-chain-and-digest-migration.md — out-of-band INSERT OR REPLACE on lineage_chunks fires INSERT but not DELETE triggers, silently over-counting bytes; reconcile against SUM(length(data)) at readiness.
    const actual = db
      .prepare("SELECT COALESCE(SUM(length(data)), 0) AS n FROM lineage_chunks")
      .get() as { n?: unknown } | undefined;
    if (typeof actual?.n !== "number" || actual.n !== row.bytes) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Provision the chunk-byte/generation counter lazily. A healthy store answers two indexed reads and
 * a trigger-definition check without taking a write lock; any mismatch (missing table/row/trigger,
 * stale trigger body, invalid or negative bytes/generation, out-of-band `INSERT OR REPLACE` drift)
 * drops and recreates the triggers and recomputes bytes from `lineage_chunks` in one transaction,
 * preserving the generation and bumping it when drifted bytes were re-priced.
 */
export function ensureSnapshotChunkBytesCounter(db: DatabaseSync): void {
  if (snapshotChunkBytesCounterReady(db)) return;
  // SAFETY: node:sqlite exposes `isTransaction` at runtime although DatabaseSync's public type omits it.
  const inTransaction = (db as unknown as { isTransaction?: boolean }).isTransaction === true;
  if (!inTransaction) db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(SNAPSHOT_CHUNK_BYTES_DDL);
    const columnNames = (
      db.prepare("PRAGMA table_info(snapshot_chunk_bytes)").all() as { name?: unknown }[]
    ).map((column) => column.name);
    if (!columnNames.includes("generation")) {
      db.exec("ALTER TABLE snapshot_chunk_bytes ADD COLUMN generation INTEGER NOT NULL DEFAULT 0");
    }
    for (const drop of SNAPSHOT_CHUNK_BYTES_TRIGGER_DROPS) db.exec(drop);
    for (const trigger of SNAPSHOT_CHUNK_BYTES_TRIGGERS) db.exec(trigger.sql);
    const existing = db
      .prepare("SELECT bytes, generation FROM snapshot_chunk_bytes WHERE id = 1")
      .get() as { bytes?: unknown; generation?: unknown } | undefined;
    const existingGeneration = existing?.generation;
    const preservedGeneration =
      typeof existingGeneration === "number" &&
      Number.isSafeInteger(existingGeneration) &&
      existingGeneration >= 0
        ? existingGeneration
        : 0;
    // Ref: docs/adr/0070-perf-absorption-schema-chain-and-digest-migration.md — when the repair actually re-prices drifted bytes (out-of-band REPLACE), bump the generation so every process-local cache keyed on it misses.
    const actualBytes = (
      db.prepare("SELECT COALESCE(SUM(length(data)), 0) AS n FROM lineage_chunks").get() as
        | { n?: unknown }
        | undefined
    )?.n;
    const repairedGeneration =
      typeof existing?.bytes === "number" &&
      typeof actualBytes === "number" &&
      existing.bytes !== actualBytes
        ? preservedGeneration + 1
        : preservedGeneration;
    db.prepare(
      "INSERT OR REPLACE INTO snapshot_chunk_bytes (id, bytes, generation) " +
        "SELECT 1, COALESCE(SUM(length(data)), 0), ? FROM lineage_chunks",
    ).run(repairedGeneration);
    if (!inTransaction) db.exec("COMMIT");
  } catch (error) {
    if (!inTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch (rollbackError) {
        emitPluginNotice(
          `dsh-better-edit: snapshot chunk byte counter rollback failed: ${String(rollbackError)}`,
        );
      }
    }
    emitPluginNotice(
      `dsh-better-edit: snapshot chunk byte counter init failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    throw error;
  }
}
