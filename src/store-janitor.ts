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
  danglingLeaseDeletionPredicate,
  danglingSnapshotDeletionPredicate,
  expiredActiveLeaseDeletionPredicate,
  foreignGenerationLeaseDeletionPredicate,
  foreignGenerationSnapshotDeletionPredicate,
  retiredPastGraceLeaseDeletionPredicate,
  type SqlDeletionPredicate,
} from "./lease-expiry.js";
import { deepCheckDatabase } from "./health.js";
import { emitPluginNotice, janitorNoticeMessage } from "./notice-channel.js";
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
  deepCheck(): boolean;
  /** Gated post-sweep compaction; absent on a face that cannot compact. */
  compact?(): CompactionOutcome;
}

/** Heal seams supplied by the lifecycle caller; both default to the store face / no rebuild. */
export interface JanitorDeps {
  /** Deep health check override; defaults to the face's `PRAGMA integrity_check`. */
  deepCheck?: () => boolean | Promise<boolean>;
  /** Quarantine/rebuild route for an unhealthy store; resolves true when rebuilt. */
  rebuild?: () => boolean | Promise<boolean>;
  /** Notice sink for the one maintenance summary; defaults to the plugin notice channel. */
  notice?: (message: string) => void;
}

export type JanitorReason = "ran" | "off" | "throttled" | "in-flight" | "failed";

/** The pass outcome: why it stopped, what it deleted, compaction, and the deep check/heal. */
export interface JanitorOutcome {
  ran: boolean;
  reason: JanitorReason;
  counts: JanitorCounts;
  deepCheckFailed: boolean;
  rebuilt: boolean;
  compaction: CompactionOutcome;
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
    { family: "expiredUndo", table: "file_undo", predicate: null },
    {
      family: "expiredServedMeta",
      table: "served_session_meta",
      predicate: { sql: "updated_at < ?", params: [activeLeaseCutoff(now)] },
    },
  ];
  if (settings.undo_ttl_s !== -1) {
    defs[6]!.predicate = {
      sql: "updated_at < ?",
      params: [now - settings.undo_ttl_s * 1000],
    };
  }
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
): JanitorOutcome {
  return { ran, reason, counts, deepCheckFailed, rebuilt, compaction };
}

function emitPassNotice(
  deps: JanitorDeps,
  counts: JanitorCounts,
  compaction: CompactionOutcome,
  deepCheckFailed: boolean,
  rebuilt: boolean,
): void {
  try {
    const message = janitorNoticeMessage({
      counts,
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
    let lastRun: number | undefined;
    const stamped = store.getMeta(JANITOR_LAST_RUN_META_KEY);
    if (stamped !== undefined) {
      const parsed = Number(stamped);
      if (Number.isFinite(parsed)) lastRun = parsed;
    }
    if (lastRun !== undefined && now - lastRun < settings.janitorIntervalMs) {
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
    }

    store.setMeta(JANITOR_LAST_RUN_META_KEY, String(now));

    let deepCheckFailed = false;
    try {
      const healthy = deps.deepCheck ? await deps.deepCheck() : store.deepCheck();
      deepCheckFailed = !healthy;
    } catch {
      deepCheckFailed = true;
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
    if (!deepCheckFailed && store.compact) {
      try {
        compaction = store.compact();
      } catch {
        compaction = { ...skippedCompactionOutcome(), reason: "failed" };
      }
    }
    emitPassNotice(deps, counts, compaction, deepCheckFailed, rebuilt);
    return outcome(true, "ran", counts, deepCheckFailed, rebuilt, compaction);
  } catch {
    return outcome(false, "failed", counts);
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
  const compactionFace = createDbCompactionFace(db);
  return {
    flightKey: db,
    compact: () => compactStore(compactionFace),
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
