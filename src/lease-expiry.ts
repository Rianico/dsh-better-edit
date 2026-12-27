/**
 * The single lease-expiration owner: active cutoff, retired grace, and the deletion
 * predicates the janitor consumes. Grant resolution, the snapshot pin probe, and GC
 * all read their cutoffs and families from here so the three readers cannot disagree.
 * Boundary equality is alive on both axes: a stamp exactly at its cutoff still
 * resolves and still pins; one millisecond older is expired / past grace.
 * @module dsh-better-edit/lease-expiry
 */

import { LEASE_ACTIVE_TTL_MS, LEASE_RETIRED_GRACE_MS } from "./constants.js";
import { isCurrentSnapshotEpoch, snapshotEpochPrefix } from "./snapshot-store/epoch.js";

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

/** `file_snapshots` rows with lines but no lineage — the family unusable on adopt. */
export function danglingSnapshotDeletionPredicate(): SqlDeletionPredicate {
  return {
    sql:
      "line_count > 0 AND NOT EXISTS (SELECT 1 FROM line_lineage ll " +
      "WHERE ll.snapshot_id = file_snapshots.snapshot_id)",
    params: [],
  };
}
