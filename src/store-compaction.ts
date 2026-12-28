/**
 * Gated post-sweep SQLite compaction (#391): after a successful janitor GC
 * pass, `VACUUM` returns freelist pages to disk only in autocommit, only
 * when free pages are at least 25% of the file and at least 1 MiB, under a
 * short busy budget that is restored afterward. The outcome is structured
 * (`completed`/`skipped`/`in-transaction`/`no-free-pages`/
 * `below-threshold`/`busy`/`failed`) with bytes before and reclaimed, and
 * compaction never throws out of a lifecycle handler.
 * @module dsh-better-edit/store-compaction
 */
import type { DatabaseSync } from "node:sqlite";

/** Minimum free share of the file before compaction pays: 25%. */
export const COMPACTION_MIN_FREE_RATIO = 0.25;

/** Minimum free bytes before compaction pays: 1 MiB. */
export const COMPACTION_MIN_FREE_BYTES = 1024 * 1024;

/** Short busy budget for the `VACUUM` attempt; the prior timeout is restored after. */
export const COMPACTION_BUSY_TIMEOUT_MS = 250;

export type CompactionReason =
  | "completed"
  | "skipped"
  | "in-transaction"
  | "no-free-pages"
  | "below-threshold"
  | "busy"
  | "failed";

/** The structured compaction outcome: why it stopped, and the size movement it observed. */
export interface CompactionOutcome {
  reason: CompactionReason;
  bytesBefore: number;
  bytesAfter: number;
  reclaimedBytes: number;
  freePages: number;
  pageSize: number;
  pageCount: number;
}

/**
 * The store face compaction needs, typed structurally so the gate is testable
 * against a fake and a real sqlite file without importing the hash-store cycle.
 */
export interface CompactionStoreFace {
  isInTransaction(): boolean;
  pageSize(): number;
  pageCount(): number;
  freelistCount(): number;
  getBusyTimeout(): number;
  setBusyTimeout(ms: number): void;
  vacuum(): void;
}

/** The zero outcome for a pass that never reached the compaction seam. */
export function skippedCompactionOutcome(): CompactionOutcome {
  return {
    reason: "skipped",
    bytesBefore: 0,
    bytesAfter: 0,
    reclaimedBytes: 0,
    freePages: 0,
    pageSize: 0,
    pageCount: 0,
  };
}

function isBusyError(error: unknown): boolean {
  if (error && typeof error === "object") {
    const errcode = (error as { errcode?: unknown }).errcode;
    if (typeof errcode === "number") return errcode === 5 || errcode === 6;
  }
  return error instanceof Error && /busy|locked/i.test(error.message);
}

/**
 * Restore the caller's busy timeout; `false` when the restore itself threw.
 * The outcome must surface that the store was left under the short budget:
 * a successful `VACUUM` whose restore failed downgrades to `failed`.
 */
function restoreBusyTimeout(face: CompactionStoreFace, previous: number): boolean {
  try {
    face.setBusyTimeout(previous);
    return true;
  } catch {
    return false;
  }
}

/**
 * Run the gated compaction against one store face. Never throws: gate reads
 * fold into `failed`, a busy/locked `VACUUM` into `busy`, any other vacuum
 * error into `failed`. The caller's busy timeout is restored after every
 * vacuum attempt, succeeded or not.
 */
export function compactStore(
  face: CompactionStoreFace,
  floorBytes: number = COMPACTION_MIN_FREE_BYTES,
): CompactionOutcome {
  let pageSize = 0;
  let pageCount = 0;
  let freePages = 0;
  let bytesBefore = 0;
  try {
    pageSize = face.pageSize();
    pageCount = face.pageCount();
    freePages = face.freelistCount();
    bytesBefore = pageSize * pageCount;
    const base: CompactionOutcome = {
      reason: "skipped",
      bytesBefore,
      bytesAfter: bytesBefore,
      reclaimedBytes: 0,
      freePages,
      pageSize,
      pageCount,
    };
    if (face.isInTransaction()) return { ...base, reason: "in-transaction" };
    if (freePages === 0) return { ...base, reason: "no-free-pages" };
    const freeBytes = freePages * pageSize;
    if (freeBytes < floorBytes || freeBytes < COMPACTION_MIN_FREE_RATIO * bytesBefore) {
      return { ...base, reason: "below-threshold" };
    }
    const previousTimeout = face.getBusyTimeout();
    face.setBusyTimeout(COMPACTION_BUSY_TIMEOUT_MS);
    try {
      face.vacuum();
    } catch (error) {
      const restored = restoreBusyTimeout(face, previousTimeout);
      return {
        ...base,
        // HACK: a failed restore surfaces even on the error path, never masked as busy
        reason: restored && isBusyError(error) ? "busy" : "failed",
        bytesAfter: bytesBefore,
      };
    }
    const restored = restoreBusyTimeout(face, previousTimeout);
    const afterPages = face.pageCount();
    const bytesAfter = pageSize * afterPages;
    return {
      ...base,
      // HACK: a failed restore leaves the 250 ms budget in force, so even a ran vacuum reports failed
      reason: restored ? "completed" : "failed",
      bytesAfter,
      reclaimedBytes: Math.max(0, bytesBefore - bytesAfter),
      pageCount: afterPages,
    };
  } catch {
    return {
      reason: "failed",
      bytesBefore,
      bytesAfter: bytesBefore,
      reclaimedBytes: 0,
      freePages,
      pageSize,
      pageCount,
    };
  }
}

function pragmaInt(db: DatabaseSync, pragma: string): number {
  const row = db.prepare(`PRAGMA ${pragma}`).get() as Record<string, number> | undefined;
  if (!row) return 0;
  const value = Object.values(row)[0];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** The sqlite-backed compaction face over an open connection. */
export function createDbCompactionFace(db: DatabaseSync): CompactionStoreFace {
  return {
    isInTransaction: () => db.isTransaction,
    pageSize: () => pragmaInt(db, "page_size"),
    pageCount: () => pragmaInt(db, "page_count"),
    freelistCount: () => pragmaInt(db, "freelist_count"),
    getBusyTimeout: () => pragmaInt(db, "busy_timeout"),
    setBusyTimeout: (ms) => {
      if (!Number.isInteger(ms) || ms < 0)
        throw new Error(`compaction: invalid busy timeout ${ms}`);
      db.exec(`PRAGMA busy_timeout = ${ms}`);
    },
    vacuum: () => {
      db.exec("VACUUM");
    },
  };
}
