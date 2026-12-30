/**
 * The per-store janitor pass (#390): one throttled entrypoint sweeping every
 * applicable family in bounded batches, stamping the persistent throttle in
 * the store `meta` map, then deep-checking and routing an unhealthy store
 * through the caller's quarantine/rebuild seam. Accepts an open store face,
 * a clock, and resolved settings; returns an outcome and never throws out of
 * a lifecycle handler. Off/throttled/in-flight/failed runs never mark; a
 * completed run marks before the deep check (a heal may reopen the conn).
 * After a successful GC and passing deep check it runs gated post-sweep
 * compaction (#391) and publishes one contained notice on observable work.
 * @module dsh-better-edit/store-janitor
 */
import type { DatabaseSync } from "node:sqlite";
import {
  activeLeaseCutoff,
  danglingChunklessSnapshotIds,
  danglingLeaseDeletionPredicate,
  danglingSnapshotDeletionPredicate,
  expiredActiveLeaseDeletionPredicate,
  foreignGenerationLeaseDeletionPredicate,
  foreignGenerationSnapshotDeletionPredicate,
  retiredPastGraceLeaseDeletionPredicate,
  type SqlDeletionPredicate,
} from "./lease-expiry.js";
import {
  clearValidatedLineageChunkCache,
  reclaimUnreferencedLineageChunks,
} from "./snapshot-lineage.js";
import { withTransaction } from "./snapshot-store/txn.js";
import { deepCheckDatabase } from "./store/deep-check.js";
import { isCorruptionError } from "./store-corruption.js";
import { emitPluginNotice, janitorNoticeMessage, sanitizeNoticeMessage } from "./notice-channel.js";
import {
  compactStore,
  createDbCompactionFace,
  skippedCompactionOutcome,
  type CompactionOutcome,
} from "./store-compaction.js";
import { withBusyRetry } from "./store-retry.js";
import type { JanitorSetting } from "./store-config.js";

/**
 * The `meta` key carrying the last completed janitor pass stamp (epoch ms).
 * Janitor-only state: it is excluded from the store identity stamp, so a
 * stamped store keeps the identity it had unstamped.
 */
export const JANITOR_LAST_RUN_META_KEY = "janitor_last_run_ms";

/** Resolved janitor settings, as produced by the store config ladder. */
export interface JanitorSettings {
  janitor: JanitorSetting;
  janitorIntervalMs: number;
  janitorBatchSize: number;
  /** Undo row TTL in seconds; `-1` keeps undo rows forever. */
  undo_ttl_s: number;
}

/** A monotonic-enough wall clock for due-ness decisions. */
export interface JanitorClock {
  now(): number;
}

/** Every row family one pass can delete, keyed by its outcome-count name. */
export type JanitorFamily =
  | "expiredActiveLeases"
  | "retiredPastGraceLeases"
  | "foreignGenerationLeases"
  | "foreignGenerationSnapshots"
  | "danglingLeases"
  | "danglingSnapshots"
  | "expiredUndo"
  | "expiredServedMeta";

/** Per-family deletion counts for one pass; every family is present, zero when untouched. */
export type JanitorCounts = Record<JanitorFamily, number>;

/**
 * The store face the pass needs, typed structurally so the pass stays testable
 * against a real sqlite file without importing the hash-store handle cycle.
 * `deleteBatched` removes at most `batchSize` rows and returns how many it did.
 */
export interface JanitorStoreFace {
  /** Shared single-flight identity; defaults to the face object itself. */
  flightKey?: object;
  getMeta(key: string): string | undefined;
  setMeta(key: string, value: string): void;
  deleteBatched(table: string, predicate: SqlDeletionPredicate, batchSize: number): number;
  /** Delete chunked snapshot rows whose chunk payload is missing or corrupt, at most `batchSize`. */
  deleteDanglingChunkedSnapshots?(batchSize: number): number;
  /** Reclaim unreferenced lineage chunk bytes; absent on a face without a chunk family. */
  reclaimLineageChunks?(): number;
  deepCheck(): boolean;
  /** Gated post-sweep compaction; absent on a face that cannot compact. `floorBytes` overrides the minimum free-bytes gate. */
  compact?(floorBytes?: number): CompactionOutcome;
}

/** Heal seams supplied by the lifecycle caller; both default to the store face / no rebuild. */
export interface JanitorDeps {
  /** Deep health check override; defaults to the face's `PRAGMA integrity_check`. */
  deepCheck?: () => boolean | Promise<boolean>;
  /** Quarantine/rebuild route for an unhealthy store; resolves true when rebuilt. */
  rebuild?: () => boolean | Promise<boolean>;
  /** Notice sink for the one maintenance summary; defaults to the plugin notice channel. */
  notice?: (message: string) => void;
  /** Optional compaction floor: minimum free bytes before `VACUUM` pays (default 1 MiB). */
  compactionFloor?: number;
}

export type JanitorReason = "ran" | "off" | "throttled" | "in-flight" | "failed";

/** The pass outcome: why it stopped, what it deleted, compaction, and the deep check/heal. */
export interface JanitorOutcome {
  ran: boolean;
  reason: JanitorReason;
  counts: JanitorCounts;
  /** Lineage chunk bytes reclaimed by this pass; zero when no unreferenced chunk was removed. */
  reclaimedLineageBytes: number;
  /** The deep check proved corruption (returned unhealthy, or threw a corruption-class error). */
  deepCheckFailed: boolean;
  /** The deep check threw a transient error: distinct from corruption — never healed, never `deepCheckFailed`. */
  deepCheckTransientError: boolean;
  rebuilt: boolean;
  compaction: CompactionOutcome;
  /** Sanitized failure message when `reason` is `"failed"`; already reported through the notice sink. */
  error?: string;
}

const FAMILIES: readonly JanitorFamily[] = [
  "expiredActiveLeases",
  "retiredPastGraceLeases",
  "foreignGenerationLeases",
  "foreignGenerationSnapshots",
  "danglingLeases",
  "danglingSnapshots",
  "expiredUndo",
  "expiredServedMeta",
];

function emptyCounts(): JanitorCounts {
  const counts = {} as JanitorCounts;
  for (const family of FAMILIES) counts[family] = 0;
  return counts;
}

interface FamilyDef {
  family: JanitorFamily;
  table: string;
  predicate: SqlDeletionPredicate | null;
}

function familyDefs(now: number, settings: JanitorSettings): FamilyDef[] {
  const defs: FamilyDef[] = [
    {
      family: "expiredActiveLeases",
      table: "served_leases",
      predicate: expiredActiveLeaseDeletionPredicate(now),
    },
    {
      family: "retiredPastGraceLeases",
      table: "served_leases",
      predicate: retiredPastGraceLeaseDeletionPredicate(now),
    },
    {
      family: "foreignGenerationLeases",
      table: "served_leases",
      predicate: foreignGenerationLeaseDeletionPredicate(),
    },
    {
      family: "foreignGenerationSnapshots",
      table: "file_snapshots",
      predicate: foreignGenerationSnapshotDeletionPredicate(),
    },
    {
      family: "danglingLeases",
      table: "served_leases",
      predicate: danglingLeaseDeletionPredicate(),
    },
    {
      family: "danglingSnapshots",
      table: "file_snapshots",
      predicate: danglingSnapshotDeletionPredicate(),
    },
    {
      family: "expiredUndo",
      table: "file_undo",
      predicate:
        settings.undo_ttl_s === -1
          ? null
          : { sql: "updated_at < ?", params: [now - settings.undo_ttl_s * 1000] },
    },
    {
      family: "expiredServedMeta",
      table: "served_session_meta",
      predicate: { sql: "updated_at < ?", params: [activeLeaseCutoff(now)] },
    },
  ];
  return defs;
}

const inFlight = new Set<object>();

function outcome(
  ran: boolean,
  reason: JanitorReason,
  counts: JanitorCounts,
  deepCheckFailed = false,
  rebuilt = false,
  compaction: CompactionOutcome = skippedCompactionOutcome(),
  deepCheckTransientError = false,
  error?: string,
  reclaimedLineageBytes = 0,
): JanitorOutcome {
  return {
    ran,
    reason,
    counts,
    reclaimedLineageBytes,
    deepCheckFailed,
    deepCheckTransientError,
    rebuilt,
    compaction,
    error,
  };
}

/** One shared due rule for the pass and the lifecycle's synchronous probe: off is never due; an absent/non-finite stamp is never-run. */
export function isJanitorDue(
  face: JanitorStoreFace,
  settings: JanitorSettings,
  now: number,
): boolean {
  if (settings.janitor === "off") return false;
  const stamped = face.getMeta(JANITOR_LAST_RUN_META_KEY);
  if (stamped === undefined) return true;
  const lastRun = Number(stamped);
  if (!Number.isFinite(lastRun)) return true;
  return now - lastRun >= settings.janitorIntervalMs;
}

/** Collapse an unknown failure through the one shared notice sanitizer. */
function failureMessage(error: unknown): string {
  return sanitizeNoticeMessage(error);
}

function emitPassNotice(
  deps: JanitorDeps,
  counts: JanitorCounts,
  reclaimedLineageBytes: number,
  compaction: CompactionOutcome,
  deepCheckFailed: boolean,
  rebuilt: boolean,
): void {
  try {
    const message = janitorNoticeMessage({
      counts,
      reclaimedLineageBytes,
      compactionReason: compaction.reason,
      bytesBefore: compaction.bytesBefore,
      reclaimedBytes: compaction.reclaimedBytes,
      deepCheckFailed,
      rebuilt,
    });
    if (message !== undefined) (deps.notice ?? emitPluginNotice)(message);
  } catch {
    // HACK: observability only — a broken notice sink must never fail the pass
  }
}

/**
 * Run one janitor pass. Never throws: every failure folds into a `failed`
 * outcome (or a failed deep check with a rebuild attempt) so a lifecycle
 * handler can await it unguarded. The throttle stamp is written only after
 * every family delete succeeds, and before the deep check.
 */
export async function runJanitorPass(
  store: JanitorStoreFace,
  clock: JanitorClock,
  settings: JanitorSettings,
  deps: JanitorDeps = {},
): Promise<JanitorOutcome> {
  const counts = emptyCounts();
  const flightKey = store.flightKey ?? store;
  if (inFlight.has(flightKey)) return outcome(false, "in-flight", counts);
  inFlight.add(flightKey);
  try {
    if (settings.janitor === "off") return outcome(false, "off", counts);

    const now = clock.now();
    if (!isJanitorDue(store, settings, now)) {
      return outcome(false, "throttled", counts);
    }

    const batchSize = Math.max(1, Math.floor(settings.janitorBatchSize));
    for (const def of familyDefs(now, settings)) {
      if (def.predicate === null) continue;
      for (;;) {
        const deleted = store.deleteBatched(def.table, def.predicate, batchSize);
        counts[def.family] += deleted;
        if (deleted < batchSize) break;
      }
      if (
        def.family === "danglingSnapshots" &&
        store.deleteDanglingChunkedSnapshots !== undefined
      ) {
        for (;;) {
          const deleted = store.deleteDanglingChunkedSnapshots(batchSize);
          counts.danglingSnapshots += deleted;
          if (deleted < batchSize) break;
        }
      }
    }

    let reclaimedLineageBytes = 0;
    if (store.reclaimLineageChunks !== undefined) {
      try {
        reclaimedLineageBytes = store.reclaimLineageChunks();
      } catch (error) {
        emitPluginNotice(
          `dsh-better-edit: janitor lineage chunk reclaim skipped: ${sanitizeNoticeMessage(error)}`,
        );
      }
    }

    store.setMeta(JANITOR_LAST_RUN_META_KEY, String(now));

    let deepCheckFailed = false;
    let deepCheckTransientError = false;
    let healthy = false;
    try {
      healthy = deps.deepCheck ? await deps.deepCheck() : store.deepCheck();
      deepCheckFailed = !healthy;
    } catch (error) {
      if (isCorruptionError(error)) {
        deepCheckFailed = true;
      } else {
        // HACK: transient throw — distinct non-heal outcome, no compaction on an unpassed check
        deepCheckTransientError = true;
      }
    }
    let rebuilt = false;
    if (deepCheckFailed && deps.rebuild) {
      try {
        rebuilt = (await deps.rebuild()) === true;
      } catch {
        rebuilt = false;
      }
    }

    let compaction = skippedCompactionOutcome();
    if (healthy && store.compact) {
      try {
        compaction = store.compact(deps.compactionFloor);
      } catch {
        compaction = { ...skippedCompactionOutcome(), reason: "failed" };
      }
    }
    emitPassNotice(deps, counts, reclaimedLineageBytes, compaction, deepCheckFailed, rebuilt);
    return outcome(
      true,
      "ran",
      counts,
      deepCheckFailed,
      rebuilt,
      compaction,
      deepCheckTransientError,
      undefined,
      reclaimedLineageBytes,
    );
  } catch (error) {
    const message = failureMessage(error);
    try {
      (deps.notice ?? emitPluginNotice)(`dsh-better-edit: janitor pass failed: ${message}`);
    } catch {
      // HACK: observability only — a broken notice sink must never fail the pass
    }
    return outcome(
      false,
      "failed",
      counts,
      false,
      false,
      skippedCompactionOutcome(),
      false,
      message,
    );
  } finally {
    inFlight.delete(flightKey);
  }
}

const JANITOR_TABLES = new Set([
  "served_leases",
  "file_snapshots",
  "file_undo",
  "served_session_meta",
]);

/**
 * The sqlite-backed store face over an open connection. Every statement runs
 * through the store busy-retry path, so a contended delete defers on the same
 * policy as the rest of the store instead of failing the pass outright.
 * Batched deletes address rows by a `rowid IN (SELECT ... LIMIT ?)` subquery:
 * at most `batchSize` rows per statement, on every family table.
 */
export function createDbJanitorStoreFace(db: DatabaseSync): JanitorStoreFace {
  const getMetaStmt = db.prepare("SELECT value FROM meta WHERE key = ?");
  const setMetaStmt = db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );
  let lineageChunkReclaimAvailable: boolean | undefined;
  const canReclaimLineageChunks = (): boolean => {
    if (lineageChunkReclaimAvailable !== undefined) return lineageChunkReclaimAvailable;
    try {
      const chunksTable = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lineage_chunks'")
        .get();
      const snapshotColumns = db.prepare("PRAGMA table_info(file_snapshots)").all() as {
        name?: unknown;
      }[];
      lineageChunkReclaimAvailable =
        chunksTable !== undefined &&
        snapshotColumns.some((column) => column.name === "lineage_mode");
    } catch {
      lineageChunkReclaimAvailable = false;
    }
    return lineageChunkReclaimAvailable;
  };
  const compactionFace = createDbCompactionFace(db);
  return {
    flightKey: db,
    compact: (floorBytes) => compactStore(compactionFace, floorBytes),
    reclaimLineageChunks: () =>
      canReclaimLineageChunks()
        ? withBusyRetry(() => reclaimUnreferencedLineageChunks(db).bytes)
        : 0,
    deleteDanglingChunkedSnapshots: (batchSize) => {
      if (!Number.isSafeInteger(batchSize) || batchSize < 1) return 0;
      const ids = withBusyRetry(() => danglingChunklessSnapshotIds(db, batchSize));
      if (ids.length === 0) return 0;
      const deleteStmt = db.prepare("DELETE FROM file_snapshots WHERE snapshot_id = ?");
      let deleted = 0;
      try {
        withTransaction(db, () => {
          for (const id of ids) {
            const info = withBusyRetry(() => deleteStmt.run(id));
            deleted += Number(info.changes);
          }
        });
      } catch (error) {
        clearValidatedLineageChunkCache(db);
        throw error;
      }
      return deleted;
    },
    getMeta: (key) =>
      withBusyRetry(() => {
        const row = getMetaStmt.get(key) as { value?: string } | undefined;
        return row?.value;
      }),
    setMeta: (key, value) => {
      withBusyRetry(() => {
        setMetaStmt.run(key, value);
      });
    },
    deleteBatched: (table, predicate, batchSize) => {
      if (!JANITOR_TABLES.has(table)) throw new Error(`janitor: unknown family table ${table}`);
      const stmt = db.prepare(
        `DELETE FROM ${table} WHERE rowid IN ` +
          `(SELECT rowid FROM ${table} WHERE ${predicate.sql} LIMIT ?)`,
      );
      const info = withBusyRetry(() => stmt.run(...predicate.params, batchSize));
      return Number(info.changes);
    },
    deepCheck: () => deepCheckDatabase(db),
  };
}
