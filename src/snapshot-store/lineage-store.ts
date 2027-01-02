/**
 * v14 identity substrate: the single owner of `file_snapshots`, its `lineage` payload
 * (content-addressed chunk manifest for `lineage_mode = 'chunked'`, legacy packed blob otherwise),
 * `line_id_counters` and the `served_leases` write path. A snapshot, its chunks and the leases
 * bound to it commit as one unit inside the store's re-entrant transaction owner
 * (`snapshot-store/txn.ts`). Ref: docs/adr/0070-perf-absorption-schema-chain-and-digest-migration.md
 */
import { DatabaseSync, type StatementSync } from "node:sqlite";
import {
  canonDigestU32,
  contentChecksum,
  fillLineDigests,
  HASH_RE,
} from "../hashline/hash-assign.js";
import { snapshotEpochPrefix } from "./epoch.js";
import { splitLines } from "../utils.js";
import { withBusyRetry } from "../store-retry.js";
import { pairLineage, type LineageLine } from "./pairing.js";
import { withTransaction } from "./txn.js";
import { emitPluginNotice } from "../notice-channel.js";
import { isExpiredActiveLease } from "../lease-expiry.js";
import { SERVED_LEASE_REFRESH_INTERVAL_MS } from "../constants.js";
import {
  SNAPSHOT_LINEAGE_BYTES_PER_LINE,
  SNAPSHOT_LINEAGE_CHUNKED_MODE,
  anchorWordOf,
  bindCheckedSnapshotLineage,
  clearValidatedLineageChunkCache,
  decodeSnapshotLineage,
  decodeSnapshotLineageRange,
  encodeCheckedSnapshotLineageColumns,
  makeLoadedSnapshotViewFromRow,
  persistLineageChunks,
  reclaimUnreferencedLineageChunks,
  resolveSnapshotLineageBytes,
  resolveSnapshotLineageRangeBytes,
  snapshotLineageAnchorWords,
  snapshotLineageAnchorsMatch,
  type DecodedSnapshotLineageLine,
  type LoadedSnapshotView,
} from "../snapshot-lineage.js";

export function snapshotHashFor(content: string): string {
  return snapshotEpochPrefix() + contentChecksum(content);
}

export class LineageCorruptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LineageCorruptError";
  }
}

export interface CommitLeases {
  sessionKey: string;
  rows: ReadonlyArray<{ position: number; hash: string | null }>;
  /** Re-stamp active leases on the path older than the refresh horizon after retiring absent ones. */
  refreshRemaining?: boolean;
}

export interface CommitSnapshotInput {
  /** Canonical content actually served/hashed. */
  path: string;
  content: string;
  /** Anchors, parallel to splitLines(content). */
  hashes: string[];
  /**
   * Alignment-derived identities for `content`, parallel to `splitLines(content)` with `null`
   * for an unpaired line. Valid evidence skips the second pairing; absent or malformed evidence
   * falls back to authoritative pairing.
   */
  lineIds?: readonly (number | null)[];
  leases?: CommitLeases;
  /** Observed file-version identity; stamped only by authoritative reads (ADR-0043). */
  statKey?: string;
}

/**
 * What one commit did: the canonical row and whether THIS call inserted it. Retention is owed only
 * by an insert — adoption adds no row, so it cannot grow the store's byte budget (ADR-0068).
 */
export interface MaterializedSnapshot {
  snapshotId: number;
  inserted: boolean;
}

export interface LineageRow {
  lineNumber: number;
  lineId: number;
  canonHash: string;
  /** `xxh32` of the raw line; `undefined` on a legacy row, where the carry fails closed. */
  rawHash?: string | undefined;
  anchor: string;
}

export interface LeaseRow {
  lineId: number;
  canonHash: string;
  snapshotHash: string;
  lineNumber: number;
  retiredAt: number | null;
  updatedAt: number;
}

/**
 * One snapshot's resolved packed lineage slice for a requested line range (Wave 3 windowed reads).
 * `bytes` carry packed 16-byte records for lines `[startLine, startLine + bytes.length / 16)`,
 * fetched from only the chunks overlapping that range for chunked rows.
 */
export interface WindowAnchorRange {
  readonly startLine: number;
  readonly endLine: number;
  readonly hashes: readonly string[];
}

export interface StatWindowContext {
  readonly snapshotHash: string;
  readonly statKey: string;
  readonly lineCount: number;
  readonly ranges: readonly WindowAnchorRange[];
}

export interface StatWindowAdoption {
  readonly path: string;
  readonly statKey: string;
  readonly snapshotHash: string;
  readonly lineCount: number;
  readonly ranges: readonly WindowAnchorRange[];
  readonly leases: CommitLeases;
  readonly now?: number;
}

export interface SnapshotRange {
  readonly snapshotId: number;
  readonly snapshotHash: string;
  readonly lineCount: number;
  readonly startLine: number;
  readonly bytes: Uint8Array;
}

export interface LineageStore {
  commitSnapshot(input: CommitSnapshotInput): MaterializedSnapshot;
  lineageFor(path: string, snapshotHash: string): LineageRow[];
  latestLineageFor(path: string): LineageRow[] | undefined;
  positionsByIdentity(path: string, content: string): Map<number, number>;
  /** The packed byte-backed view of one committed snapshot (zero re-decodes up the stack). */
  snapshotViewFor(path: string, snapshotHash: string): LoadedSnapshotView | undefined;
  /** The newest current-epoch snapshot stamped with an observed file stat identity (ADR-0043). */
  statSnapshotFor(path: string, statKey: string): LoadedSnapshotView | undefined;
  /** Packed lineage bytes for one snapshot's inclusive line range, fetching only overlapping chunks. */
  snapshotRangeFor(
    path: string,
    snapshotHash: string,
    startLine: number,
    endLine: number,
  ): SnapshotRange | undefined;
  /** Same range seam for the newest current-epoch snapshot stamped with `statKey`. */
  statSnapshotRangeFor(
    path: string,
    statKey: string,
    startLine: number,
    endLine: number,
  ): SnapshotRange | undefined;
  /** Grant leases for a stat-matched window against the existing committed snapshot, without full anchor assembly. */
  adoptStatWindow(input: StatWindowAdoption): boolean;
  /** Restored anchors plus their packed anchor words, for word-membership undo checks (#464c). */
  anchorWordsFor(
    path: string,
    snapshotHash: string,
  ): { anchors: string[]; words: Set<number> } | undefined;
  leaseFor(sessionKey: string, path: string, anchor: string): LeaseRow | undefined;
  leaseForMany(sessionKey: string, path: string, anchors: readonly string[]): Map<string, LeaseRow>;
  leaseHomes(sessionKey: string, excludePath: string, anchor: string): string[];
  snapshotIdFor(path: string, snapshotHash: string): number | undefined;
  deleteByPath(path: string): void;
}

interface SnapshotRow {
  snapshot_id: number;
  path: string;
  snapshot_hash: string;
  line_count: number;
  lineage: Uint8Array | null;
  lineage_mode: string | null;
  stat_key: string | null;
}

interface CounterRow {
  next_id: number;
}

interface LeaseRecord {
  line_id: number;
  canon_hash: string;
  served_snapshot_hash: string;
  served_line_number: number;
  retired_at: number | null;
  updated_at: number;
}

/** Canonical target DDL for the lineage-owned tables (IF NOT EXISTS, additive). */
export function ensureLineageTables(db: DatabaseSync): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS file_snapshots (" +
      "snapshot_id INTEGER PRIMARY KEY AUTOINCREMENT, " +
      "path TEXT NOT NULL, " +
      "snapshot_hash TEXT NOT NULL, " +
      "line_count INTEGER NOT NULL, " +
      "created_at INTEGER NOT NULL, " +
      "committed INTEGER NOT NULL DEFAULT 1, " +
      "lineage BLOB, " +
      "lineage_mode TEXT, " +
      "stat_key TEXT, " +
      "UNIQUE (path, snapshot_hash)" +
      ")",
  );
  db.exec("CREATE INDEX IF NOT EXISTS idx_snapshots_created ON file_snapshots (created_at)");
  db.exec(
    "CREATE TABLE IF NOT EXISTS lineage_chunks (" +
      "chunk_hash BLOB PRIMARY KEY, " +
      "data BLOB NOT NULL" +
      ")",
  );
  const snapshotColumns = db.prepare("PRAGMA table_info(file_snapshots)").all() as {
    name: string;
  }[];
  if (snapshotColumns.some((column) => column.name === "stat_key")) {
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_snapshots_path_stat ON file_snapshots (path, stat_key)",
    );
  }
  db.exec(
    "CREATE TABLE IF NOT EXISTS line_id_counters (" +
      "path TEXT PRIMARY KEY, " +
      "next_id INTEGER NOT NULL" +
      ")",
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS served_leases (" +
      "session_id TEXT NOT NULL, " +
      "file_path TEXT NOT NULL, " +
      "anchor TEXT NOT NULL, " +
      "line_id INTEGER NOT NULL, " +
      "canon_hash TEXT NOT NULL, " +
      "served_snapshot_hash TEXT NOT NULL, " +
      "served_line_number INTEGER NOT NULL, " +
      "updated_at INTEGER NOT NULL, " +
      "retired_at INTEGER, " +
      "PRIMARY KEY (session_id, file_path, anchor)" +
      ")",
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_leases_line " +
      "ON served_leases (session_id, file_path, line_id)",
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_leases_line_num " +
      "ON served_leases (session_id, file_path, served_line_number)",
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_leases_file_retired " +
      "ON served_leases (file_path, retired_at)",
  );
  // Ref: docs/adr/0068-retention-runs-only-on-fresh-snapshot-commits.md — the pin probe matches (file_path, served_snapshot_hash); the trailing retired_at/updated_at keep it covering.
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_leases_file_snapshot " +
      "ON served_leases (file_path, served_snapshot_hash, retired_at, updated_at)",
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_leases_session_anchor " +
      "ON served_leases (session_id, anchor)",
  );
}

function pairLineIds(
  prev: readonly DecodedSnapshotLineageLine[],
  currCanons: Uint32Array,
  currRaws: Uint32Array,
): (number | null)[] {
  const prevById = new Map<number, number>();
  const prevLines: LineageLine[] = prev.map((line) => {
    prevById.set(line.lineNumber, line.lineId);
    return {
      lineNumber: line.lineNumber,
      canonHash: line.canonHash,
      rawHash: line.rawHash ?? undefined,
    };
  });
  const currLines: LineageLine[] = Array.from({ length: currCanons.length }, (_, index) => ({
    lineNumber: index + 1,
    canonHash: currCanons[index]!,
    rawHash: currRaws[index]!,
  }));
  const pairing = pairLineage(prevLines, currLines);
  const prevByCurr = new Map<number, number>();
  for (const [prevLine, currLine] of pairing) prevByCurr.set(currLine, prevLine);
  return Array.from({ length: currCanons.length }, (_, index) => {
    const prevLine = prevByCurr.get(index + 1);
    if (prevLine === undefined) return null;
    return prevById.get(prevLine) ?? null;
  });
}

function alignedLineIdsFor(
  lineIds: readonly (number | null)[] | undefined,
  lineCount: number,
): readonly (number | null)[] | undefined {
  if (lineIds === undefined || lineIds.length !== lineCount) return undefined;
  for (const lineId of lineIds) {
    if (lineId === null) continue;
    if (!Number.isSafeInteger(lineId) || lineId < 0 || lineId > 0xffffffff) return undefined;
  }
  return lineIds;
}

function resolvedSnapshotRowBytes(db: DatabaseSync, row: SnapshotRow): Uint8Array | null {
  return resolveSnapshotLineageBytes(db, row.lineage_mode, row.lineage, row.line_count);
}

function diagnoseUnusableLineage(
  row: SnapshotRow,
  lineCount: number,
  path: string,
  resolvedBytes: Uint8Array | null,
): LineageCorruptError | undefined {
  if (row.line_count !== lineCount) {
    return new LineageCorruptError(
      `commitSnapshot(${path}): stored lineage has ${row.line_count} lines for ${lineCount} lines`,
    );
  }
  if (resolvedBytes === null) {
    return new LineageCorruptError(
      `commitSnapshot(${path}): snapshot row has invalid packed lineage`,
    );
  }
  return undefined;
}

function rowView(db: DatabaseSync, row: SnapshotRow): LoadedSnapshotView | undefined {
  const bytes = resolvedSnapshotRowBytes(db, row);
  if (bytes === null) return undefined;
  return (
    makeLoadedSnapshotViewFromRow({
      path: row.path,
      snapshotId: row.snapshot_id,
      snapshotHash: row.snapshot_hash,
      lineCount: row.line_count,
      lineage: bytes,
    }) ?? undefined
  );
}

function rangeFromRow(
  db: DatabaseSync,
  row: SnapshotRow | undefined,
  startLine: number,
  endLine: number,
): SnapshotRange | undefined {
  if (row === undefined) return undefined;
  if (!Number.isSafeInteger(row.line_count) || row.line_count < 0) return undefined;
  if (
    !Number.isSafeInteger(startLine) ||
    !Number.isSafeInteger(endLine) ||
    startLine < 1 ||
    endLine < startLine
  ) {
    return undefined;
  }
  const startIndex = Math.min(startLine - 1, row.line_count);
  const endIndexExclusive = Math.min(endLine, row.line_count);
  const bytes = resolveSnapshotLineageRangeBytes(
    db,
    row.lineage_mode,
    row.lineage,
    row.line_count,
    startIndex,
    endIndexExclusive,
  );
  if (bytes === null) return undefined;
  return {
    snapshotId: row.snapshot_id,
    snapshotHash: row.snapshot_hash,
    lineCount: row.line_count,
    startLine: startIndex + 1,
    bytes,
  };
}

function sqlBlob(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  // SAFETY: every packed encoding allocates a plain ArrayBuffer-backed Uint8Array.
  return bytes as Uint8Array<ArrayBuffer>;
}

function rowsOf(entries: readonly DecodedSnapshotLineageLine[]): LineageRow[] {
  return entries.map((entry) => ({
    lineNumber: entry.lineNumber,
    lineId: entry.lineId,
    canonHash: String(entry.canonHash),
    rawHash: entry.rawHash === null ? undefined : String(entry.rawHash),
    anchor: entry.anchor,
  }));
}

export function createLineageStore(db: DatabaseSync): LineageStore {
  ensureLineageTables(db);
  const getSnapshotStmt = db.prepare(
    "SELECT snapshot_id, path, snapshot_hash, line_count, lineage, lineage_mode, stat_key " +
      "FROM file_snapshots WHERE path = ? AND snapshot_hash = ?",
  );
  const latestSnapshotStmt = db.prepare(
    "SELECT snapshot_id, path, snapshot_hash, line_count, lineage, lineage_mode, stat_key " +
      "FROM file_snapshots WHERE path = ? AND snapshot_hash LIKE ? " +
      "ORDER BY snapshot_id DESC LIMIT 1",
  );
  const statSnapshotStmt = db.prepare(
    "SELECT snapshot_id, path, snapshot_hash, line_count, lineage, lineage_mode, stat_key " +
      "FROM file_snapshots WHERE path = ? AND stat_key = ? AND committed = 1 " +
      "AND snapshot_hash LIKE ? ORDER BY created_at DESC, snapshot_id DESC LIMIT 1",
  );
  const currentEpochLike = `${snapshotEpochPrefix()}%`;
  const getCounterStmt = db.prepare("SELECT next_id FROM line_id_counters WHERE path = ?");
  const upsertCounterStmt = db.prepare(
    "INSERT INTO line_id_counters (path, next_id) VALUES (?, ?) " +
      "ON CONFLICT(path) DO UPDATE SET next_id = excluded.next_id",
  );
  const insertSnapshotStmt = db.prepare(
    "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, lineage, lineage_mode, stat_key) " +
      "VALUES (?, ?, ?, ?, 1, ?, 'chunked', ?)",
  );
  const updateSnapshotLineageStmt = db.prepare(
    "UPDATE file_snapshots SET lineage = ?, lineage_mode = 'chunked' WHERE snapshot_id = ?",
  );
  const updateSnapshotStatKeyStmt = db.prepare(
    "UPDATE file_snapshots SET stat_key = ? WHERE snapshot_id = ?",
  );
  const upsertLeaseStmt = db.prepare(
    "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, " +
      "served_snapshot_hash, served_line_number, updated_at, retired_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL) " +
      "ON CONFLICT(session_id, file_path, anchor) DO UPDATE SET line_id = excluded.line_id, " +
      "canon_hash = excluded.canon_hash, served_snapshot_hash = excluded.served_snapshot_hash, " +
      "served_line_number = excluded.served_line_number, updated_at = excluded.updated_at, " +
      "retired_at = NULL",
  );
  const getLeaseStmt = db.prepare(
    "SELECT line_id, canon_hash, served_snapshot_hash, served_line_number, retired_at, updated_at " +
      "FROM served_leases WHERE session_id = ? AND file_path = ? AND anchor = ?",
  );
  const leaseManyStmts = new Map<number, StatementSync>();
  function getLeaseManyStmt(count: number): StatementSync {
    let stmt = leaseManyStmts.get(count);
    if (stmt === undefined) {
      const marks = Array.from({ length: count }, () => "?").join(", ");
      stmt = db.prepare(
        "SELECT anchor, line_id, canon_hash, served_snapshot_hash, served_line_number, retired_at, updated_at " +
          `FROM served_leases WHERE session_id = ? AND file_path = ? AND anchor IN (${marks})`,
      );
      leaseManyStmts.set(count, stmt);
    }
    return stmt;
  }
  const getLeaseHomesStmt = db.prepare(
    "SELECT file_path, updated_at, retired_at FROM served_leases WHERE session_id = ? AND anchor = ? AND file_path != ?",
  );
  const activeLeaseRowsStmt = db.prepare(
    "SELECT rowid AS lease_rowid, line_id FROM served_leases WHERE file_path = ? AND retired_at IS NULL",
  );
  let retireProbeStmt: StatementSync | undefined;
  try {
    retireProbeStmt = db.prepare(
      "SELECT 1 AS absent FROM served_leases WHERE file_path = ? AND retired_at IS NULL " +
        "AND (typeof(line_id) <> 'integer' OR line_id NOT IN (SELECT value FROM json_each(?))) LIMIT 1",
    );
  } catch {
    retireProbeStmt = undefined;
  }
  const retireLeaseRowStmt = db.prepare("UPDATE served_leases SET retired_at = ? WHERE rowid = ?");
  const refreshActiveLeasesStmt = db.prepare(
    "UPDATE served_leases SET served_snapshot_hash = ?, updated_at = ? " +
      "WHERE session_id = ? AND file_path = ? AND retired_at IS NULL AND updated_at < ?",
  );
  const activeLeaseIdentitiesStmt = db.prepare(
    "SELECT anchor, line_id, canon_hash, served_snapshot_hash, served_line_number, retired_at, updated_at " +
      "FROM served_leases WHERE session_id = ? AND file_path = ? AND retired_at IS NULL LIMIT ?",
  );
  const deleteSnapshotsByPathStmt = db.prepare("DELETE FROM file_snapshots WHERE path = ?");
  const deleteCountersByPathStmt = db.prepare("DELETE FROM line_id_counters WHERE path = ?");
  const deleteLeasesByPathStmt = db.prepare("DELETE FROM served_leases WHERE file_path = ?");
  const deleteSnapshotByIdStmt = db.prepare("DELETE FROM file_snapshots WHERE snapshot_id = ?");

  function probeHasAbsentLease(path: string, lineIds: ReadonlySet<number>): boolean {
    const probe = retireProbeStmt;
    if (probe === undefined) return true;
    const probed: number[] = [];
    for (const lineId of lineIds) {
      if (!Number.isSafeInteger(lineId)) return true;
      probed.push(lineId);
    }
    try {
      return probe.get(path, JSON.stringify(probed)) !== undefined;
    } catch {
      return true;
    }
  }

  function retireAbsentLeases(
    snapshotId: number,
    path: string,
    now: number,
    lineIds: ReadonlySet<number>,
  ): void {
    if (!probeHasAbsentLease(path, lineIds)) return;
    // SAFETY: the SELECT list names these two columns; node:sqlite rows are untyped.
    const rows = activeLeaseRowsStmt.all(path) as unknown as {
      lease_rowid: number;
      line_id: number;
    }[];
    const absent = rows.filter((row) => !lineIds.has(row.line_id));
    if (absent.length === 0) return;
    withBusyRetry(() => {
      for (const row of absent) retireLeaseRowStmt.run(now, row.lease_rowid);
    });
    void snapshotId;
  }

  function grantLeases(
    snapshotHash: string,
    path: string,
    leases: CommitLeases,
    now: number,
    anchors: readonly string[],
    lineIds: ArrayLike<number>,
    canonHashes: ArrayLike<number>,
  ): boolean {
    const byAnchor = new Map<string, { lineId: number; canonHash: string }>();
    for (let index = 0; index < anchors.length; index++) {
      const anchor = anchors[index]!;
      if (!byAnchor.has(anchor)) {
        byAnchor.set(anchor, {
          lineId: lineIds[index]!,
          canonHash: String(canonHashes[index]!),
        });
      }
    }
    const desired = new Map<string, { lineId: number; canonHash: string; lineNumber: number }>();
    for (const row of leases.rows) {
      if (row.hash === null) continue;
      const hit = byAnchor.get(row.hash);
      if (!hit) continue;
      desired.set(row.hash, {
        lineId: hit.lineId,
        canonHash: hit.canonHash,
        lineNumber: row.position + 1,
      });
    }
    const refreshBefore = now - SERVED_LEASE_REFRESH_INTERVAL_MS;
    let needsRefresh = false;
    let matched = false;
    try {
      // SAFETY: the SELECT list names exactly these seven untyped node:sqlite columns.
      const rawRows = activeLeaseIdentitiesStmt.all(
        leases.sessionKey,
        path,
        desired.size + 1,
      ) as unknown as Array<Record<string, unknown>>;
      if (Array.isArray(rawRows) && rawRows.length === desired.size) {
        const existing = new Map<string, Record<string, unknown>>();
        let shapeOk = true;
        for (const row of rawRows) {
          if (
            row === null ||
            typeof row !== "object" ||
            typeof row.anchor !== "string" ||
            typeof row.line_id !== "number" ||
            !Number.isSafeInteger(row.line_id) ||
            typeof row.canon_hash !== "string" ||
            typeof row.served_snapshot_hash !== "string" ||
            typeof row.served_line_number !== "number" ||
            !Number.isSafeInteger(row.served_line_number) ||
            row.retired_at !== null ||
            typeof row.updated_at !== "number" ||
            !Number.isFinite(row.updated_at) ||
            existing.has(row.anchor)
          ) {
            shapeOk = false;
            break;
          }
          existing.set(row.anchor, row);
        }
        if (shapeOk) {
          let allMatch = true;
          for (const [anchor, grant] of desired) {
            const row = existing.get(anchor);
            if (
              row === undefined ||
              row.line_id !== grant.lineId ||
              row.canon_hash !== grant.canonHash ||
              row.served_snapshot_hash !== snapshotHash ||
              row.served_line_number !== grant.lineNumber
            ) {
              allMatch = false;
              break;
            }
            if ((row.updated_at as number) < refreshBefore) needsRefresh = true;
            existing.delete(anchor);
          }
          if (allMatch && existing.size === 0) matched = true;
        }
      }
    } catch {
      matched = false;
    }
    if (matched) {
      if (needsRefresh) {
        withBusyRetry(() => {
          refreshActiveLeasesStmt.run(snapshotHash, now, leases.sessionKey, path, refreshBefore);
        });
      }
      return true;
    }
    for (const row of leases.rows) {
      if (row.hash === null) continue;
      const hit = byAnchor.get(row.hash);
      if (!hit) continue;
      withBusyRetry(() => {
        upsertLeaseStmt.run(
          leases.sessionKey,
          path,
          row.hash,
          hit.lineId,
          hit.canonHash,
          snapshotHash,
          row.position + 1,
          now,
        );
      });
    }
    return false;
  }

  function refreshRemainingLeases(
    snapshotHash: string,
    path: string,
    leases: CommitLeases,
    now: number,
  ): void {
    const refreshBefore = now - SERVED_LEASE_REFRESH_INTERVAL_MS;
    withBusyRetry(() => {
      refreshActiveLeasesStmt.run(snapshotHash, now, leases.sessionKey, path, refreshBefore);
    });
  }

  function latestEntries(path: string): DecodedSnapshotLineageLine[] {
    const latest = latestSnapshotStmt.get(path, currentEpochLike) as SnapshotRow | undefined;
    if (latest === undefined) return [];
    const bytes = resolvedSnapshotRowBytes(db, latest);
    if (bytes === null) return [];
    return decodeSnapshotLineage(bytes);
  }

  function latestChunkedPredecessor(
    path: string,
  ): { manifest: Uint8Array | null; lineCount: number } | undefined {
    const latest = latestSnapshotStmt.get(path, currentEpochLike) as SnapshotRow | undefined;
    if (latest === undefined || latest.lineage_mode !== SNAPSHOT_LINEAGE_CHUNKED_MODE) {
      return undefined;
    }
    return { manifest: latest.lineage, lineCount: latest.line_count };
  }

  return {
    commitSnapshot(input) {
      const snapshotHash = snapshotHashFor(input.content);
      const now = Date.now();
      let committed: MaterializedSnapshot | undefined;
      try {
        withTransaction(db, () => {
          const existingRow = getSnapshotStmt.get(input.path, snapshotHash) as
            | SnapshotRow
            | undefined;
          let snapshotId: number | undefined;
          let inserted = false;
          let anchors: readonly string[] = input.hashes;
          let lineIds: number[] = [];
          let canonHashes: number[] = [];
          if (existingRow !== undefined) {
            const existingBytes = resolvedSnapshotRowBytes(db, existingRow);
            const unusable = diagnoseUnusableLineage(
              existingRow,
              input.hashes.length,
              input.path,
              existingBytes,
            );
            if (unusable === undefined && existingBytes !== null) {
              snapshotId = existingRow.snapshot_id;
              let blob = existingBytes;
              if (!snapshotLineageAnchorsMatch(blob, input.hashes)) {
                const records = decodeSnapshotLineage(blob);
                const nextBlob = encodeCheckedSnapshotLineageColumns(
                  input.hashes,
                  records.map((record) => record.lineId),
                  records.map((record) => record.canonHash),
                  records.map((record) => record.rawHash),
                );
                const predecessor =
                  existingRow.lineage_mode === SNAPSHOT_LINEAGE_CHUNKED_MODE
                    ? { manifest: existingRow.lineage, lineCount: existingRow.line_count }
                    : undefined;
                const manifest = persistLineageChunks(db, nextBlob, predecessor, {
                  anchorsValidated: true,
                });
                const adoptedId = snapshotId;
                withBusyRetry(() => {
                  updateSnapshotLineageStmt.run(sqlBlob(manifest), adoptedId);
                });
                blob = nextBlob;
              }
              const statKey = input.statKey;
              if (statKey !== undefined && existingRow.stat_key !== statKey) {
                const adoptedId = snapshotId;
                withBusyRetry(() => {
                  updateSnapshotStatKeyStmt.run(statKey, adoptedId);
                });
              }
              const records = decodeSnapshotLineage(blob);
              lineIds = records.map((record) => record.lineId);
              canonHashes = records.map((record) => record.canonHash);
            } else if (unusable !== undefined) {
              emitPluginNotice(
                `dsh-better-edit: repairing corrupt lineage for ${input.path} ` +
                  `(snapshot ${snapshotHash}): ${unusable.message} — discarded the unusable ` +
                  `family and re-materialized it fresh; leases on discarded identities retire.`,
              );
              withBusyRetry(() => {
                deleteSnapshotByIdStmt.run(existingRow.snapshot_id);
              });
            }
          }
          if (snapshotId === undefined) {
            const lines = splitLines(input.content);
            if (input.hashes.length !== lines.length) {
              throw new Error(
                `commitSnapshot(${input.path}): ${input.hashes.length} hashes for ${lines.length} lines`,
              );
            }
            const canonU32 = new Uint32Array(lines.length);
            const rawU32 = new Uint32Array(lines.length);
            fillLineDigests(lines, canonU32, rawU32);
            const supplied = alignedLineIdsFor(input.lineIds, lines.length);
            const inherited = supplied ?? pairLineIds(latestEntries(input.path), canonU32, rawU32);
            const counter = getCounterStmt.get(input.path) as CounterRow | undefined;
            let fresh = counter === undefined ? 1 : counter.next_id;
            const freshCount = inherited.filter((id) => id === null).length;
            withBusyRetry(() => {
              upsertCounterStmt.run(input.path, fresh + freshCount);
            });
            lineIds = [];
            lineIds.length = lines.length;
            for (let index = 0; index < lines.length; index++) {
              let lineId = inherited[index];
              if (lineId === null || lineId === undefined) {
                lineId = fresh;
                fresh += 1;
              }
              lineIds[index] = lineId;
            }
            canonHashes = Array.from(canonU32);
            const packed = encodeCheckedSnapshotLineageColumns(
              input.hashes,
              lineIds,
              canonU32,
              rawU32,
            );
            const manifest = persistLineageChunks(
              db,
              packed,
              latestChunkedPredecessor(input.path),
              { anchorsValidated: true },
            );
            const info = withBusyRetry(() =>
              insertSnapshotStmt.run(
                input.path,
                snapshotHash,
                lines.length,
                now,
                sqlBlob(manifest),
                input.statKey ?? null,
              ),
            );
            const bound = bindCheckedSnapshotLineage(packed, lines.length, {
              snapshotId: Number(info.lastInsertRowid),
              snapshotHash,
            });
            snapshotId = bound.snapshotId;
            inserted = true;
          }
          const lineIdSet = new Set(lineIds);
          let leaseFastPath = false;
          if (input.leases !== undefined) {
            leaseFastPath = grantLeases(
              snapshotHash,
              input.path,
              input.leases,
              now,
              anchors,
              lineIds,
              canonHashes,
            );
          }
          retireAbsentLeases(snapshotId, input.path, now, lineIdSet);
          if (input.leases?.refreshRemaining === true && !leaseFastPath) {
            refreshRemainingLeases(snapshotHash, input.path, input.leases, now);
          }
          committed = { snapshotId, inserted };
        });
      } catch (error) {
        clearValidatedLineageChunkCache(db);
        throw error;
      }
      // SAFETY: withTransaction runs its callback exactly once and rethrows any failure (txn.ts).
      return committed!;
    },

    snapshotViewFor(path, snapshotHash) {
      const row = getSnapshotStmt.get(path, snapshotHash) as SnapshotRow | undefined;
      if (row === undefined) return undefined;
      return rowView(db, row);
    },

    statSnapshotFor(path, statKey) {
      const row = statSnapshotStmt.get(path, statKey, currentEpochLike) as SnapshotRow | undefined;
      if (row === undefined) return undefined;
      return rowView(db, row);
    },

    snapshotRangeFor(path, snapshotHash, startLine, endLine) {
      const row = getSnapshotStmt.get(path, snapshotHash) as SnapshotRow | undefined;
      return rangeFromRow(db, row, startLine, endLine);
    },

    statSnapshotRangeFor(path, statKey, startLine, endLine) {
      const row = statSnapshotStmt.get(path, statKey, currentEpochLike) as SnapshotRow | undefined;
      return rangeFromRow(db, row, startLine, endLine);
    },

    adoptStatWindow(input) {
      let adopted = false;
      try {
        withTransaction(db, () => {
          const row = statSnapshotStmt.get(input.path, input.statKey, currentEpochLike) as
            | SnapshotRow
            | undefined;
          if (
            row === undefined ||
            row.snapshot_hash !== input.snapshotHash ||
            row.line_count !== input.lineCount
          ) {
            return;
          }
          const anchors: string[] = [];
          const lineIds: number[] = [];
          const canonHashes: number[] = [];
          const seen = new Set<string>();
          for (const range of input.ranges) {
            const expected = range.endLine - range.startLine + 1;
            if (
              !Number.isSafeInteger(range.startLine) ||
              !Number.isSafeInteger(range.endLine) ||
              range.startLine < 1 ||
              range.endLine < range.startLine ||
              range.endLine > input.lineCount ||
              range.hashes.length !== expected
            ) {
              return;
            }
            const snapshotRange = rangeFromRow(db, row, range.startLine, range.endLine);
            if (
              snapshotRange === undefined ||
              snapshotRange.startLine !== range.startLine ||
              snapshotRange.bytes.byteLength !== expected * SNAPSHOT_LINEAGE_BYTES_PER_LINE
            ) {
              return;
            }
            const records = decodeSnapshotLineageRange(snapshotRange.bytes, 1, expected);
            if (records.length !== expected) return;
            for (let index = 0; index < records.length; index++) {
              const record = records[index]!;
              const anchor = range.hashes[index]!;
              if (record.anchor !== anchor || !HASH_RE.test(anchor) || seen.has(anchor)) {
                return;
              }
              seen.add(anchor);
              anchors.push(anchor);
              lineIds.push(record.lineId);
              canonHashes.push(record.canonHash);
            }
          }
          const now = input.now ?? Date.now();
          const leaseFastPath = grantLeases(
            input.snapshotHash,
            input.path,
            input.leases,
            now,
            anchors,
            lineIds,
            canonHashes,
          );
          if (input.leases.refreshRemaining === true && !leaseFastPath) {
            refreshRemainingLeases(input.snapshotHash, input.path, input.leases, now);
          }
          adopted = true;
        });
        return adopted;
      } catch (error) {
        clearValidatedLineageChunkCache(db);
        throw error;
      }
    },

    anchorWordsFor(path, snapshotHash) {
      const row = getSnapshotStmt.get(path, snapshotHash) as SnapshotRow | undefined;
      if (row === undefined) return undefined;
      const bytes = resolvedSnapshotRowBytes(db, row);
      if (bytes === null) return undefined;
      const words = snapshotLineageAnchorWords(bytes);
      if (words === null) return undefined;
      const anchors = decodeSnapshotLineage(bytes).map((entry) => entry.anchor);
      return { anchors, words };
    },

    lineageFor(path, snapshotHash) {
      const row = getSnapshotStmt.get(path, snapshotHash) as SnapshotRow | undefined;
      if (row === undefined) return [];
      const bytes = resolvedSnapshotRowBytes(db, row);
      if (bytes === null) return [];
      return rowsOf(decodeSnapshotLineage(bytes));
    },

    latestLineageFor(path) {
      const latest = latestSnapshotStmt.get(path, currentEpochLike) as SnapshotRow | undefined;
      if (latest === undefined) return undefined;
      const bytes = resolvedSnapshotRowBytes(db, latest);
      if (bytes === null) return undefined;
      const records = decodeSnapshotLineage(bytes);
      if (records.length === 0) return undefined;
      const anchors = new Set<string>();
      for (const record of records) {
        if (!HASH_RE.test(record.anchor) || anchors.has(record.anchor)) return undefined;
        anchors.add(record.anchor);
      }
      return rowsOf(records);
    },

    positionsByIdentity(path, content) {
      const current = getSnapshotStmt.get(path, snapshotHashFor(content)) as
        | SnapshotRow
        | undefined;
      if (current !== undefined) {
        const map = new Map<number, number>();
        const bytes = resolvedSnapshotRowBytes(db, current);
        if (bytes !== null) {
          for (const row of decodeSnapshotLineage(bytes)) {
            map.set(row.lineId, row.lineNumber);
          }
        }
        return map;
      }
      const previous = latestEntries(path);
      if (previous.length === 0) return new Map();
      const currentLines = splitLines(content);
      const canonU32 = new Uint32Array(currentLines.length);
      const rawU32 = new Uint32Array(currentLines.length);
      fillLineDigests(currentLines, canonU32, rawU32);
      const inherited = pairLineIds(previous, canonU32, rawU32);
      const map = new Map<number, number>();
      for (let index = 0; index < currentLines.length; index++) {
        const lineId = inherited[index];
        if (lineId !== null && lineId !== undefined) map.set(lineId, index + 1);
      }
      return map;
    },

    leaseFor(sessionKey, path, anchor) {
      const row = getLeaseStmt.get(sessionKey, path, anchor) as LeaseRecord | undefined;
      if (row === undefined) return undefined;
      return {
        lineId: row.line_id,
        canonHash: row.canon_hash,
        snapshotHash: row.served_snapshot_hash,
        lineNumber: row.served_line_number,
        retiredAt: row.retired_at,
        updatedAt: row.updated_at,
      };
    },
    leaseForMany(sessionKey, path, anchors) {
      const out = new Map<string, LeaseRow>();
      if (anchors.length === 0) return out;
      const unique = Array.from(new Set(anchors));
      const LEASE_LOOKUP_CHUNK = 400;
      for (let start = 0; start < unique.length; start += LEASE_LOOKUP_CHUNK) {
        const chunk = unique.slice(start, start + LEASE_LOOKUP_CHUNK);
        const stmt = getLeaseManyStmt(chunk.length);
        // SAFETY: the SELECT lists these seven untyped columns in order.
        const rows = stmt.all(sessionKey, path, ...chunk) as unknown as {
          anchor: string;
          line_id: number;
          canon_hash: string;
          served_snapshot_hash: string;
          served_line_number: number;
          retired_at: number | null;
          updated_at: number;
        }[];
        for (const row of rows) {
          out.set(row.anchor, {
            lineId: row.line_id,
            canonHash: row.canon_hash,
            snapshotHash: row.served_snapshot_hash,
            lineNumber: row.served_line_number,
            retiredAt: row.retired_at,
            updatedAt: row.updated_at,
          });
        }
      }
      return out;
    },

    leaseHomes(sessionKey, excludePath, anchor) {
      const rows = getLeaseHomesStmt.all(sessionKey, anchor, excludePath) as {
        file_path: string;
        updated_at: number;
        retired_at: number | null;
      }[];
      const now = Date.now();
      return [
        ...new Set(
          rows
            .filter(
              (row) =>
                !isExpiredActiveLease(
                  { updatedAt: row.updated_at, retiredAt: row.retired_at },
                  now,
                ),
            )
            .map((row) => row.file_path),
        ),
      ];
    },

    snapshotIdFor(path, snapshotHash) {
      return (getSnapshotStmt.get(path, snapshotHash) as { snapshot_id: number } | undefined)
        ?.snapshot_id;
    },

    deleteByPath(path) {
      withTransaction(db, () => {
        withBusyRetry(() => {
          deleteSnapshotsByPathStmt.run(path);
        });
        withBusyRetry(() => {
          deleteCountersByPathStmt.run(path);
        });
        withBusyRetry(() => {
          deleteLeasesByPathStmt.run(path);
        });
        reclaimUnreferencedLineageChunks(db);
      });
    },
  };
}

export { canonDigestU32, anchorWordOf };
