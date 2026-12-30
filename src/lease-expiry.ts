/**
 * The single lease-expiration owner: active cutoff, retired grace, and the deletion
 * predicates the janitor consumes. Grant resolution, the snapshot pin probe, and GC
 * all read their cutoffs and families from here so the three readers cannot disagree.
 * Boundary equality is alive on both axes: a stamp exactly at its cutoff still
 * resolves and still pins; one millisecond older is expired / past grace.
 * @module dsh-better-edit/lease-expiry
 */

import type { DatabaseSync, StatementSync } from "node:sqlite";
import { LEASE_ACTIVE_TTL_MS, LEASE_RETIRED_GRACE_MS } from "./constants.js";
import { isCurrentSnapshotEpoch, snapshotEpochPrefix } from "./snapshot-store/epoch.js";
import {
  SNAPSHOT_LINEAGE_BYTES_PER_LINE,
  SNAPSHOT_LINEAGE_CHUNKED_MODE,
  SNAPSHOT_LINEAGE_CHUNK_LINES,
  lineageChunkHash,
  parseChunkManifest,
  validateSnapshotLineageBlob,
} from "./snapshot-lineage.js";

export { LEASE_ACTIVE_TTL_MS, LEASE_RETIRED_GRACE_MS };

/** The oldest `updated_at` an active lease may carry and still resolve at `now`. */
export function activeLeaseCutoff(now: number): number {
  return now - LEASE_ACTIVE_TTL_MS;
}

/** The oldest `retired_at` a retired lease may carry and still be inside its grace at `now`. */
export function retiredGraceCutoff(now: number): number {
  return now - LEASE_RETIRED_GRACE_MS;
}

/** The two stamps every lease-expiry decision reads. */
export interface LeaseExpiryFields {
  updatedAt: number;
  retiredAt: number | null;
}

/** An active lease past the active cutoff: treated as absent, GC or no GC. */
export function isExpiredActiveLease(lease: LeaseExpiryFields, now: number): boolean {
  return lease.retiredAt === null && lease.updatedAt < activeLeaseCutoff(now);
}

/** A retired lease past the retired grace: its pin and its row are both over. */
export function isRetiredPastGraceLease(lease: LeaseExpiryFields, now: number): boolean {
  return lease.retiredAt !== null && lease.retiredAt < retiredGraceCutoff(now);
}

/** Whether a snapshot hash was minted outside the current snapshot epoch. */
export function isForeignGenerationSnapshotHash(hash: string | null | undefined): boolean {
  return !isCurrentSnapshotEpoch(hash);
}

/**
 * One explicit deletion family for the janitor: a `WHERE` fragment plus its bind
 * parameters, in order. Usable verbatim as `DELETE FROM <family> WHERE ${sql}`.
 */
export interface SqlDeletionPredicate {
  sql: string;
  params: readonly (number | string)[];
}

/** `served_leases` rows active past the active cutoff. */
export function expiredActiveLeaseDeletionPredicate(now: number): SqlDeletionPredicate {
  return { sql: "retired_at IS NULL AND updated_at < ?", params: [activeLeaseCutoff(now)] };
}

/** `served_leases` rows retired past the retired grace. */
export function retiredPastGraceLeaseDeletionPredicate(now: number): SqlDeletionPredicate {
  return { sql: "retired_at IS NOT NULL AND retired_at < ?", params: [retiredGraceCutoff(now)] };
}

/** `served_leases` rows whose snapshot was minted under a foreign epoch. */
export function foreignGenerationLeaseDeletionPredicate(): SqlDeletionPredicate {
  return {
    sql: "served_snapshot_hash NOT LIKE ?",
    params: [`${snapshotEpochPrefix()}%`],
  };
}

/** `file_snapshots` rows minted under a foreign epoch (also fits any `snapshot_hash` column). */
export function foreignGenerationSnapshotDeletionPredicate(): SqlDeletionPredicate {
  return { sql: "snapshot_hash NOT LIKE ?", params: [`${snapshotEpochPrefix()}%`] };
}

/** `served_leases` rows naming a snapshot row that no longer exists. */
export function danglingLeaseDeletionPredicate(): SqlDeletionPredicate {
  return {
    sql:
      "NOT EXISTS (SELECT 1 FROM file_snapshots fs " +
      "WHERE fs.path = served_leases.file_path " +
      "AND fs.snapshot_hash = served_leases.served_snapshot_hash)",
    params: [],
  };
}

const SNAPSHOT_CHUNK_HASH_BYTES = 8;

export interface SnapshotLineageShapeRow {
  line_count: number;
  lineage: Uint8Array | ArrayBuffer | null | undefined;
  lineage_mode: string | null | undefined;
}

function expectedChunkManifestBytes(lineCount: number): number {
  return Math.ceil(lineCount / SNAPSHOT_LINEAGE_CHUNK_LINES) * SNAPSHOT_CHUNK_HASH_BYTES;
}

/** Whether one snapshot row's lineage payload is unusable for its mode (shape only, no chunk lookup). */
export function isDanglingSnapshotLineageRow(row: SnapshotLineageShapeRow): boolean {
  const lineCount = Number(row.line_count);
  if (!Number.isSafeInteger(lineCount)) return true;
  if (lineCount <= 0) return false;
  const lineage = row.lineage;
  if (lineage === null || lineage === undefined) return true;
  const length = lineage.byteLength;
  if (row.lineage_mode === SNAPSHOT_LINEAGE_CHUNKED_MODE) {
    return length !== expectedChunkManifestBytes(lineCount);
  }
  return length !== lineCount * SNAPSHOT_LINEAGE_BYTES_PER_LINE;
}

function chunkHashMatches(data: Uint8Array, expected: Uint8Array): boolean {
  const actual = lineageChunkHash(data);
  if (actual.byteLength !== expected.byteLength) return false;
  for (let index = 0; index < actual.byteLength; index++) {
    if (actual[index] !== expected[index]) return false;
  }
  return true;
}

function chunkLinesAt(lineCount: number, chunkIndex: number): number {
  return Math.min(
    SNAPSHOT_LINEAGE_CHUNK_LINES,
    lineCount - chunkIndex * SNAPSHOT_LINEAGE_CHUNK_LINES,
  );
}

/** Chunked rows whose manifest is shape-valid but whose chunk rows are missing or corrupt. */
export function danglingChunklessSnapshotIds(db: DatabaseSync, limit: number): number[] {
  if (!Number.isSafeInteger(limit) || limit < 1) return [];
  interface CandidateRow {
    snapshot_id: number;
    line_count: number;
    lineage: Uint8Array | null;
    lineage_mode: string | null;
  }
  let rows: CandidateRow[];
  try {
    // SAFETY: the SELECT list names exactly these four columns; node:sqlite rows are untyped.
    rows = db
      .prepare(
        "SELECT snapshot_id, line_count, lineage, lineage_mode FROM file_snapshots " +
          "WHERE lineage_mode = ? AND line_count > 0 ORDER BY snapshot_id ASC",
      )
      .all(SNAPSHOT_LINEAGE_CHUNKED_MODE) as unknown as CandidateRow[];
  } catch {
    return [];
  }
  const ids: number[] = [];
  if (rows.length === 0) return ids;
  let getChunk: StatementSync | undefined;
  try {
    getChunk = db.prepare("SELECT data FROM lineage_chunks WHERE chunk_hash = ?");
  } catch {
    getChunk = undefined;
  }
  for (const row of rows) {
    let dangling = isDanglingSnapshotLineageRow(row);
    const manifest = dangling ? null : parseChunkManifest(row.lineage, row.line_count);
    if (manifest === null) {
      dangling = true;
    } else if (manifest.length > 0) {
      for (let index = 0; index < manifest.length; index++) {
        if (getChunk === undefined) {
          dangling = true;
          break;
        }
        const stored = getChunk.get(manifest[index]!) as { data?: unknown } | undefined;
        const data = stored?.data;
        if (!(data instanceof Uint8Array)) {
          dangling = true;
          break;
        }
        const lines = chunkLinesAt(row.line_count, index);
        if (
          data.byteLength !== lines * SNAPSHOT_LINEAGE_BYTES_PER_LINE ||
          !chunkHashMatches(data, manifest[index]!) ||
          validateSnapshotLineageBlob(data, lines) === null
        ) {
          dangling = true;
          break;
        }
      }
    }
    if (dangling) {
      ids.push(row.snapshot_id);
      if (ids.length >= limit) break;
    }
  }
  return ids;
}

/** `file_snapshots` rows whose packed lineage is absent or length-mismatched — unusable on adopt. */
export function danglingSnapshotDeletionPredicate(): SqlDeletionPredicate {
  return {
    sql:
      "line_count > 0 AND (lineage IS NULL OR CASE WHEN lineage_mode = ? " +
      "THEN length(lineage) != CAST((line_count + ?) / ? AS INTEGER) * ? " +
      "ELSE length(lineage) != line_count * ? END)",
    params: [
      SNAPSHOT_LINEAGE_CHUNKED_MODE,
      SNAPSHOT_LINEAGE_CHUNK_LINES - 1,
      SNAPSHOT_LINEAGE_CHUNK_LINES,
      SNAPSHOT_CHUNK_HASH_BYTES,
      SNAPSHOT_LINEAGE_BYTES_PER_LINE,
    ],
  };
}
