/**
 * The v7 snapshot family's retention owner: the bounded cache of file versions.
 *
 * WHY — global LRU vacuum (spec §3.6.1). The CAS store is a bounded cache: 50 MB globally, and
 * `min(10, max(2, floor(10 MB / snapshot_lineage_bytes)))` versions per path where
 * `snapshot_lineage_bytes` is the packed `length(lineage)`. Eviction is global and oldest-`created_at` first
 * across all paths. Identity wins over budget: a snapshot a session can still resolve through —
 * an active lease inside the 7-day TTL, a `file_undo.snapshot_hash` restore target, or a lease
 * retired inside the 1-hour grace — is PINNED and never evicted, so the vacuum only drops versions
 * no live anchor points at. When every remaining candidate is pinned the vacuum defers, permitting
 * a soft overflow that in practice lapses as leases expire; `deferredBytes` / `overSoftOverflow`
 */
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { LEASE_RETIRED_GRACE_MS, activeLeaseCutoff, retiredGraceCutoff } from "../lease-expiry.js";
import { SNAPSHOT_LINEAGE_BYTES_PER_LINE } from "../snapshot-lineage.js";
import {
  SNAPSHOT_COMMITTED_BYTES_TABLE,
  snapshotCommittedBytesPriceSql,
} from "./committed-bytes.js";
import { withBusyRetry } from "../store-retry.js";
import { withTransaction } from "./txn.js";
import { emitPluginNotice } from "../notice-channel.js";

export const VACUUM_GLOBAL_BUDGET_BYTES = 50 * 1024 * 1024;
export const VACUUM_SOFT_OVERFLOW_BYTES = 100 * 1024 * 1024;
export const VACUUM_PER_PATH_BUDGET_BYTES = 10 * 1024 * 1024;
export const VACUUM_MAX_SNAPSHOTS_PER_PATH = 10;
export const VACUUM_MIN_SNAPSHOTS_PER_PATH = 2;
export const VACUUM_LINEAGE_BYTES_PER_LINE = SNAPSHOT_LINEAGE_BYTES_PER_LINE;
export const VACUUM_RETIRED_PIN_MS = LEASE_RETIRED_GRACE_MS;

/** Bounds for one vacuum pass; the policy values are the module-level production constants. */
export interface VacuumOptions {
  /**
   * Snapshot ids that must survive this pass regardless of budget or per-path retention: the
   * version an in-flight materialization is about to serve. The sweep runs before `served_leases`
   * exists for that version, so without this the freshly materialized row is the unpinned
   * candidate oldest-first eviction takes (spec §3.6.1 — retention must never delete the row the
   * caller is serving, or the next edit is permanently uneditable).
   */
  protectSnapshotIds?: Iterable<number>;
}

export interface VacuumResult {
  /** Snapshots deleted by this pass. */
  evicted: number;
  /** Lineage bytes retained after the pass. */
  totalBytes: number;
  /** Lineage bytes retained by pinned snapshots (always retained). */
  pinnedBytes: number;
  /** Overflow past the hard budget that the pinned set forces the store to keep. */
  deferredBytes: number;
  /** Whether that deferred overflow exceeds the tolerated soft cap (spec §3.6.1). */
  overSoftOverflow: boolean;
  /**
   * True when this call found `db.isTransaction` and therefore swept nothing. A skip is NOT a
   * clean sweep: every counter is zero, but the zero means "deferred to the next outermost
   * boundary", so callers must report it as a skip rather than as "nothing to do".
   */
  skippedInTransaction: boolean;
}

interface VacuumSnapshotRow {
  snapshot_id: number;
  path: string;
  snapshot_hash: string;
  line_count: number;
  lineage_bytes: number | null;
  created_at: number;
}

interface VacuumStmts {
  listSnapshots: () => VacuumSnapshotRow[];
  listPinned: (
    activeCutoff: number,
    graceCutoff: number,
    denseMirrorCutoff: number,
  ) => { snapshot_id: number }[];
  deleteSnapshot: (snapshotId: number) => void;
  readCommittedBytes: () => number | undefined;
  snapshotPath: (snapshotId: number) => { path: string } | undefined;
  pathSnapshotCount: (path: string) => { n: number } | undefined;
  pathNewestLineage: (
    path: string,
  ) => { lineage_bytes: number | null; line_count: number } | undefined;
  reconcileCommittedBytes: (totalBytes: number) => void;
}

const vacuumStmtsCache = new WeakMap<DatabaseSync, VacuumStmts>();

/**
 * One statement set per store handle. `vacuum.ts` is a row-family module, so it owns its own
 * prepared statements and retries each `.run` itself (the `txn.ts` rule: statement-level retry
 * belongs to the statement's family).
 */
function vacuumStmts(db: DatabaseSync): VacuumStmts {
  const cached = vacuumStmtsCache.get(db);
  if (cached !== undefined) return cached;
  const built = buildVacuumStmts(db);
  vacuumStmtsCache.set(db, built);
  return built;
}

function buildVacuumStmts(db: DatabaseSync): VacuumStmts {
  const listStmt = db.prepare(
    "SELECT snapshot_id, path, snapshot_hash, line_count, length(lineage) AS lineage_bytes, created_at " +
      "FROM file_snapshots WHERE committed = 1 ORDER BY created_at ASC, snapshot_id ASC",
  );
  let pinnedStmt: StatementSync | undefined;
  let pinnedWithDenseMirror = false;
  const pinnedQuery = (): { statement: StatementSync; withDenseMirror: boolean } => {
    if (pinnedStmt !== undefined) {
      return { statement: pinnedStmt, withDenseMirror: pinnedWithDenseMirror };
    }
    const mirrorColumns = db.prepare("PRAGMA table_info(served_session_meta)").all() as {
      name: string;
    }[];
    const mirrorColumnNames = new Set(mirrorColumns.map((column) => column.name));
    pinnedWithDenseMirror = [
      "file_path",
      "mirror_mode",
      "mirror_snapshot_id",
      "mirror_snapshot_hash",
      "updated_at",
    ].every((name) => mirrorColumnNames.has(name));
    pinnedStmt = db.prepare(
      "SELECT DISTINCT fs.snapshot_id AS snapshot_id FROM file_snapshots fs " +
        "WHERE fs.committed = 1 AND (" +
        "EXISTS (SELECT 1 FROM served_leases sl WHERE sl.file_path = fs.path " +
        "AND sl.served_snapshot_hash = fs.snapshot_hash " +
        "AND ((sl.retired_at IS NULL AND sl.updated_at >= ?) OR sl.retired_at >= ?)) " +
        "OR EXISTS (SELECT 1 FROM file_undo fu WHERE fu.path = fs.path " +
        "AND fu.snapshot_hash = fs.snapshot_hash)" +
        (pinnedWithDenseMirror
          ? " OR EXISTS (SELECT 1 FROM served_session_meta sm WHERE sm.mirror_mode = 'dense' " +
            "AND sm.mirror_snapshot_id = fs.snapshot_id AND sm.mirror_snapshot_hash = fs.snapshot_hash " +
            "AND sm.file_path = fs.path AND sm.updated_at >= ?)"
          : "") +
        ")",
    );
    return { statement: pinnedStmt, withDenseMirror: pinnedWithDenseMirror };
  };
  const deleteSnapshotStmt = db.prepare("DELETE FROM file_snapshots WHERE snapshot_id = ?");
  const snapshotPathStmt = db.prepare(
    "SELECT path FROM file_snapshots WHERE snapshot_id = ? AND committed = 1",
  );
  const pathSnapshotCountStmt = db.prepare(
    "SELECT COUNT(*) AS n FROM file_snapshots WHERE path = ? AND committed = 1",
  );
  const pathNewestStmt = db.prepare(
    "SELECT length(lineage) AS lineage_bytes, line_count FROM file_snapshots " +
      "WHERE path = ? AND committed = 1 ORDER BY created_at DESC, snapshot_id DESC LIMIT 1",
  );
  let committedBytesStmt: StatementSync | undefined;
  let committedBytesUnavailable = false;
  let reconcileStmt: StatementSync | undefined;
  let reconcileUnavailable = false;
  const readCommittedBytesRow = (): { bytes?: unknown } | undefined => {
    if (committedBytesUnavailable) return undefined;
    if (committedBytesStmt === undefined) {
      try {
        committedBytesStmt = db.prepare(
          `SELECT bytes FROM ${SNAPSHOT_COMMITTED_BYTES_TABLE} WHERE id = 1`,
        );
      } catch {
        committedBytesUnavailable = true;
        return undefined;
      }
    }
    return committedBytesStmt.get() as { bytes?: unknown } | undefined;
  };
  return {
    // SAFETY: the SELECT list matches VacuumSnapshotRow field-for-field; node:sqlite returns one
    listSnapshots: () => listStmt.all() as unknown as VacuumSnapshotRow[],
    listPinned: (...params) => {
      const { statement, withDenseMirror } = pinnedQuery();
      const rows = withDenseMirror ? statement.all(...params) : statement.all(params[0], params[1]);
      // SAFETY: same shape contract for the pin probe — one `snapshot_id` column per row.
      return rows as unknown as { snapshot_id: number }[];
    },
    deleteSnapshot: (snapshotId) => {
      withBusyRetry(() => {
        deleteSnapshotStmt.run(snapshotId);
      });
    },
    readCommittedBytes: () => {
      const row = readCommittedBytesRow();
      if (row === undefined) return undefined;
      const bytes = row.bytes;
      return typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes >= 0
        ? bytes
        : undefined;
    },
    reconcileCommittedBytes: (totalBytes) => {
      const row = readCommittedBytesRow();
      if (row === undefined) return;
      if (typeof row.bytes === "number" && row.bytes === totalBytes) return;
      if (reconcileUnavailable) return;
      if (reconcileStmt === undefined) {
        try {
          reconcileStmt = db.prepare(
            `UPDATE ${SNAPSHOT_COMMITTED_BYTES_TABLE} SET bytes = COALESCE(` +
              `(SELECT SUM(${snapshotCommittedBytesPriceSql()}) FROM file_snapshots), 0) ` +
              "WHERE id = 1",
          );
        } catch {
          reconcileUnavailable = true;
          return;
        }
      }
      try {
        withBusyRetry(() => {
          reconcileStmt!.run();
        });
      } catch {
        return;
      }
    },
    // SAFETY: `snapshotPathStmt` selects only `path`; this cast names that projection.
    snapshotPath: (...params) =>
      snapshotPathStmt.get(...params) as unknown as { path: string } | undefined,
    // SAFETY: `pathSnapshotCountStmt` selects only `n`; this cast names that projection.
    pathSnapshotCount: (...params) =>
      pathSnapshotCountStmt.get(...params) as unknown as { n: number } | undefined,
    // SAFETY: `pathNewestStmt` selects exactly `lineage_bytes` and `line_count`.
    pathNewestLineage: (...params) =>
      pathNewestStmt.get(...params) as unknown as
        | { lineage_bytes: number | null; line_count: number }
        | undefined,
  };
}

interface LineagePriceFields {
  lineage_bytes: number | null;
  line_count: number;
}

/** The price of one snapshot: packed `length(lineage)`, falling back to per-line pricing for legacy rows. */
function lineageBytes(row: LineagePriceFields): number {
  const actual = Number(row.lineage_bytes ?? 0);
  if (Number.isFinite(actual) && actual > 0) return actual;
  return VACUUM_LINEAGE_BYTES_PER_LINE * Math.max(1, row.line_count);
}

/**
 * The per-path window, sized against the path's NEWEST version (the file size retention is meant
 * for) and clamped into `[minVersions, maxVersions]`.
 */
function perPathRetention(newestLineageBytes: number): number {
  const snapshotLineageBytes = Math.max(VACUUM_LINEAGE_BYTES_PER_LINE, newestLineageBytes);
  const window = Math.floor(VACUUM_PER_PATH_BUDGET_BYTES / snapshotLineageBytes);
  return Math.min(VACUUM_MAX_SNAPSHOTS_PER_PATH, Math.max(VACUUM_MIN_SNAPSHOTS_PER_PATH, window));
}

export const REPORT_CONTEXT_CAP = 256;
const overflowReported = new Map<string, true>();
const deferralPasses = new Map<string, number>();

/**
 * The one bounded insert both ledgers share: once the cap is reached the oldest-inserted key is
 * dropped, so a repeat of a live key never refreshes its position and never evicts anyone else.
 */
function insertCapped<Value>(ledger: Map<string, Value>, context: string, value: Value): void {
  if (!ledger.has(context) && ledger.size >= REPORT_CONTEXT_CAP) {
    const oldest = ledger.keys().next();
    if (oldest.done !== true) ledger.delete(oldest.value);
  }
  ledger.set(context, value);
}

/** Retrievable debug surface: the deferred-pass counter, live contexts only, insertion order. */
export function deferredVacuumPasses(): ReadonlyArray<{ context: string; passes: number }> {
  return [...deferralPasses].map(([context, passes]) => ({ context, passes }));
}

/** Test helper: drop both report ledgers so process-global state cannot leak between cases. */
export function clearVacuumReportForTests(): void {
  overflowReported.clear();
  deferralPasses.clear();
}

/**
 * The single report owner for a vacuum pass: every trigger calls this with the module's result and
 * its stable context. A `skippedInTransaction` pass is an expected deferral, not a zero result and
 * not a warning: it increments the bounded per-context pass counter and emits one debug breadcrumb
 * on first sight. A swept pass warns when it deferred bytes or crossed the soft cap. Never throws:
 * a diagnostic failure must not fail the caller.
 */
export function reportVacuum(result: VacuumResult, context: string): void {
  try {
    if (result.skippedInTransaction) {
      const first = !deferralPasses.has(context);
      const passes = (deferralPasses.get(context) ?? 0) + 1;
      insertCapped(deferralPasses, context, passes);
      if (first) {
        console.debug(
          `dsh-better-edit: snapshot vacuum deferred inside an open transaction (${context}); ` +
            `pass ${passes} recorded on the bounded deferral counter.`,
        );
      }
      return;
    }
    if (result.deferredBytes <= 0 && !result.overSoftOverflow) {
      overflowReported.delete(context);
      return;
    }
    if (overflowReported.has(context)) return;
    insertCapped(overflowReported, context, true);
    emitPluginNotice(
      `dsh-better-edit: snapshot vacuum soft overflow (${context}): ` +
        `totalBytes=${result.totalBytes} pinnedBytes=${result.pinnedBytes} ` +
        `deferredBytes=${result.deferredBytes} — pinned snapshots are never evicted and this ` +
        `state is expected to lapse as leases expire.`,
    );
  } catch {
    // HACK: observability only — a broken diagnostic sink must never fail the caller.
  }
}

/**
 * Under-budget post-insert check (#446, upstream 9f55a43): read the trigger-maintained
 * committed-byte total and probe retention only for the paths the protected snapshot ids name.
 * Any over-budget read or over-retention path falls through to the full sweep; an under-budget
 * result never lists committed snapshots or probes `listPinned`.
 */
function fastVacuumResult(
  stmts: VacuumStmts,
  protectIds: readonly number[],
): VacuumResult | undefined {
  const totalBytes = stmts.readCommittedBytes();
  if (totalBytes === undefined || totalBytes > VACUUM_GLOBAL_BUDGET_BYTES) return undefined;
  const touchedPaths = new Set<string>();
  for (const snapshotId of protectIds) {
    const row = stmts.snapshotPath(snapshotId);
    if (row !== undefined) touchedPaths.add(row.path);
  }
  if (touchedPaths.size === 0) return undefined;
  for (const path of touchedPaths) {
    const count = Number(stmts.pathSnapshotCount(path)?.n ?? 0);
    if (count <= VACUUM_MIN_SNAPSHOTS_PER_PATH) continue;
    const newest = stmts.pathNewestLineage(path);
    const newestBytes =
      newest === undefined
        ? 0
        : lineageBytes({ lineage_bytes: newest.lineage_bytes, line_count: newest.line_count });
    if (count > perPathRetention(newestBytes)) return undefined;
  }
  return {
    evicted: 0,
    totalBytes,
    pinnedBytes: 0,
    deferredBytes: 0,
    overSoftOverflow: false,
    skippedInTransaction: false,
  };
}

/**
 * Enforce store retention across all paths (spec §3.6.1). The pass is one oldest-first sweep of
 * every committed snapshot: a snapshot is deleted when the running total is over the global budget,
 * or when its path already retains more than its retention window. Pinned snapshots are skipped
 * unconditionally — they are the versions a live anchor can still resolve through — and the
 * resulting deferral is reported, never resolved by evicting a pin. The pass is idempotent and
 * safe with no candidates: it returns the zero result and never throws on an empty store.
 * Post-insert calls carrying protected snapshot ids first take the O(1) committed-byte counter
 * check (#446): under the global budget and within retention on only those ids' paths, the store
 * skips the full snapshot listing and the pin probe; over-budget or over-retention stores fall
 * through to the full sweep and defer the pin probe until an eviction is possible.
 */
export function vacuumSnapshots(db: DatabaseSync, options: VacuumOptions = {}): VacuumResult {
  if (db.isTransaction) {
    return {
      evicted: 0,
      totalBytes: 0,
      pinnedBytes: 0,
      deferredBytes: 0,
      overSoftOverflow: false,
      skippedInTransaction: true,
    };
  }
  const stmts = vacuumStmts(db);
  const protectIds =
    options.protectSnapshotIds === undefined ? [] : [...options.protectSnapshotIds];
  if (protectIds.length > 0) {
    const fast = fastVacuumResult(stmts, protectIds);
    if (fast !== undefined) return fast;
  }
  const now = Date.now();
  const rows = stmts.listSnapshots();
  const empty: VacuumResult = {
    evicted: 0,
    totalBytes: 0,
    pinnedBytes: 0,
    deferredBytes: 0,
    overSoftOverflow: false,
    skippedInTransaction: false,
  };
  if (rows.length === 0) {
    stmts.reconcileCommittedBytes(0);
    return empty;
  }

  const newestBytes = new Map<string, number>();
  const pathCounts = new Map<string, number>();
  const bytesBySnapshot = new Map<number, number>();
  let total = 0;
  for (const row of rows) {
    const cost = lineageBytes(row);
    bytesBySnapshot.set(row.snapshot_id, cost);
    newestBytes.set(row.path, cost);
    pathCounts.set(row.path, (pathCounts.get(row.path) ?? 0) + 1);
    total += cost;
  }
  stmts.reconcileCommittedBytes(total);

  let evictionNeeded = total > VACUUM_GLOBAL_BUDGET_BYTES;
  if (!evictionNeeded) {
    for (const [path, count] of pathCounts) {
      if (count > perPathRetention(newestBytes.get(path) ?? VACUUM_LINEAGE_BYTES_PER_LINE)) {
        evictionNeeded = true;
        break;
      }
    }
  }
  if (!evictionNeeded) {
    return {
      evicted: 0,
      totalBytes: total,
      pinnedBytes: 0,
      deferredBytes: 0,
      overSoftOverflow: false,
      skippedInTransaction: false,
    };
  }

  const pinned = new Set(
    stmts
      .listPinned(activeLeaseCutoff(now), retiredGraceCutoff(now), activeLeaseCutoff(now))
      .map((row) => row.snapshot_id),
  );
  for (const id of protectIds) pinned.add(id);

  const evict: number[] = [];
  let pinnedBytes = 0;
  for (const row of rows) {
    const cost = bytesBySnapshot.get(row.snapshot_id) ?? lineageBytes(row);
    if (pinned.has(row.snapshot_id)) {
      pinnedBytes += cost;
      continue;
    }
    const retention = perPathRetention(newestBytes.get(row.path) ?? cost);
    const retained = pathCounts.get(row.path) ?? 0;
    if (total > VACUUM_GLOBAL_BUDGET_BYTES || retained > retention) {
      evict.push(row.snapshot_id);
      total -= cost;
      pathCounts.set(row.path, retained - 1);
    }
  }

  if (evict.length > 0) deleteVacuumSnapshots(db, stmts, evict);
  const deferredBytes = Math.max(0, total - VACUUM_GLOBAL_BUDGET_BYTES);
  const result: VacuumResult = {
    evicted: evict.length,
    totalBytes: total,
    pinnedBytes,
    deferredBytes,
    overSoftOverflow: deferredBytes > VACUUM_SOFT_OVERFLOW_BYTES - VACUUM_GLOBAL_BUDGET_BYTES,
    skippedInTransaction: false,
  };
  return result;
}

/**
 * Delete the evicted snapshots in one transaction. `withTransaction` is the store's single
 * re-entrant owner: at the outermost boundary it opens its own `BEGIN IMMEDIATE`; invoked inside
 * a caller-owned unit it joins that unit instead of raising "cannot start a transaction within a
 * transaction" — nesting-safe, which is exactly why `vacuumSnapshots` refuses to run inside a
 * unit at all (M1: a joined sweep can be partially committed by its caller).
 */
function deleteVacuumSnapshots(db: DatabaseSync, stmts: VacuumStmts, snapshotIds: number[]): void {
  withTransaction(db, () => {
    for (const id of snapshotIds) {
      stmts.deleteSnapshot(id);
    }
  });
}
