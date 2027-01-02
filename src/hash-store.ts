/**
 * The hash store — ONE deep persistence module for the hashline domain.
 *
 * Owns the sqlite db, the schema and migrations, corruption quarantine, WAL,
 * and the undo/served row APIs. Hash snapshots and lineage live in
 * snapshot-store (shared busy-retry policy in store-retry), adapted here so
 * the HashStore surface stays stable for its duck-typed callers; callers use
 * domain methods, never SQL.
 *
 * Corrupt-row handling (parse the JSON column → validate against the hash
 * alphabet → delete the corrupt row) lives here, once, for every row family.
 */

import { randomBytes } from "node:crypto";
import { link, open, rename, mkdir, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { format } from "node:util";
import {
  hashStorePath,
  storeConfigFilePath,
  storeFileSiblings,
  storeIdentityFor,
} from "./store-tenancy.js";
import { adoptIfNeeded, storedVersion } from "./store-adoption.js";
import { onStoreOpen, setStoresGetter } from "./store-lifecycle.js";
import {
  awaitDrainingClose,
  configureStoreLifecycle,
  isStoreRebuildExclusive,
  ownerCount,
  releaseStore,
  tryRunStoreRebuild,
  withStoreScope,
} from "./store-lifecycle-slot.js";
import { workspaceCwd } from "./workspace-context.js";
import { errCode, splitLines } from "./utils.js";
import { initHasher, HASH_CLASS, HASH_RE } from "./hashline/hash-assign.js";
import { HASH_STORE_VERSION, HASH_STORE_BUSY_TIMEOUT } from "./constants.js";
import { isValidOutlineFoldRange, type OutlineFoldRange } from "./outline-folds.js";
export type { OutlineFoldRange } from "./outline-folds.js";
import { DomainError } from "./domain-errors.js";
import { isCorruptionError } from "./store-corruption.js";

export { isCorruptionError } from "./store-corruption.js";
import {
  isValidHashList,
  reportVacuum,
  vacuumSnapshots as runVacuumSnapshots,
  type VacuumResult,
} from "./snapshot-store/index.js";
import { resolveBusyBudget, withBusyRetry, type BusyBudget } from "./store-retry.js";
import { emitPluginNotice, sanitizeNoticeMessage, sanitizeNoticeText } from "./notice-channel.js";
import {
  createLineageStore,
  ensureLineageTables,
  snapshotHashFor,
  type LineageRow,
  type LineageStore,
  type MaterializedSnapshot,
  type SnapshotRange,
} from "./snapshot-store/lineage-store.js";
import {
  isCurrentSnapshotEpoch,
  snapshotEpochKey,
  snapshotEpochPrefix,
} from "./snapshot-store/epoch.js";
import { ensureSnapshotCommittedBytesCounter } from "./snapshot-store/committed-bytes.js";
export { SNAPSHOT_COMMITTED_BYTES_TABLE } from "./snapshot-store/committed-bytes.js";
import { ensureSnapshotChunkBytesCounter } from "./snapshot-store/chunk-bytes.js";
import {
  SNAPSHOT_LINEAGE_CHUNKED_MODE,
  clearValidatedLineageChunkCache,
  decodeSnapshotLineageAnchors,
  migrateLineageToChunked,
  migrateLineageToPackedColumns,
  reclaimUnreferencedLineageChunks,
  resolveSnapshotLineageBytes,
  snapshotLineageDedupedMirrorEquals,
  type LoadedSnapshotView,
} from "./snapshot-lineage.js";
import {
  decodeMirrorPayload,
  dedupServedAnchors,
  encodeSpansPayload,
  parseLegacyServedList,
  type ServedMirrorMode,
} from "./served-mirror-codec.js";
import { SERVED_MAX_LINES } from "./hashline/geometry.js";
import {
  foreignGenerationLeaseDeletionPredicate,
  foreignGenerationSnapshotDeletionPredicate,
} from "./lease-expiry.js";
import { withTransaction } from "./snapshot-store/txn.js";

/** A served-row array: per-position hash, or null for never-served slots. */
export function isValidCanonsList(value: unknown): value is (string | null)[] {
  if (!Array.isArray(value)) return false;
  for (const entry of value) {
    if (entry === null) continue;
    if (typeof entry !== "string") return false;
  }
  return true;
}

/**
 * Canonical canons-column encoding: dense JSON array when the list has no holes, otherwise the
 * sparse spans payload `{"len":N,"at":{...}}` whenever it serializes smaller. One deterministic
 * encoder keeps byte-equality meaningful for no-op write skips; legacy dense arrays stay readable
 * through `decodeCanonsPayload` (no schema change).
 */
export function encodeCanonsPayload(canons: readonly (string | null)[]): string {
  if (!isValidCanonsList(canons)) throw new TypeError("invalid canons list");
  const dense = JSON.stringify(canons);
  let hasHole = false;
  for (const entry of canons) {
    if (entry === null) {
      hasHole = true;
      break;
    }
  }
  if (!hasHole) return dense;
  const at: Record<string, string> = {};
  for (let index = 0; index < canons.length; index++) {
    const entry = canons[index];
    if (entry !== null && entry !== undefined) at[String(index)] = entry;
  }
  const sparse = JSON.stringify({ len: canons.length, at });
  return sparse.length < dense.length ? sparse : dense;
}

/** Decode a canons column payload (legacy dense array or sparse spans); undefined fails closed. */
export function decodeCanonsPayload(raw: string): (string | null)[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
  if (Array.isArray(parsed)) return isValidCanonsList(parsed) ? parsed : undefined;
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  const len = record["len"];
  const at = record["at"];
  if (typeof len !== "number" || !Number.isSafeInteger(len) || len < 0 || len > SERVED_MAX_LINES) {
    return undefined;
  }
  if (typeof at !== "object" || at === null || Array.isArray(at)) return undefined;
  const out: (string | null)[] = Array.from({ length: len }, () => null);
  for (const [key, value] of Object.entries(at as Record<string, unknown>)) {
    if (!/^(0|[1-9][0-9]*)$/.test(key)) return undefined;
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || index >= len) return undefined;
    if (typeof value !== "string") return undefined;
    out[index] = value;
  }
  return out;
}

function canonicalCanonsJson(raw: string): string | undefined {
  const decoded = decodeCanonsPayload(raw);
  if (decoded === undefined) return undefined;
  return encodeCanonsPayload(decoded);
}

export function isValidServedList(value: unknown): value is (string | null)[] {
  if (!Array.isArray(value)) return false;
  for (const entry of value) {
    if (entry === null) continue;
    if (typeof entry !== "string" || !HASH_RE.test(entry)) return false;
  }
  return true;
}

/** The undo row contract shared by undo-edit and the store. */
export interface UndoRecord {
  content: string;
  bom: string;
  ending: string;
  hashes: string[];
  resultContent: string;
  /**
   * The one terminator the edit WROTE (#171), or null/absent on a pre-#171 row. The revert restores
   * at this ending, not at `ending` (`detectEnding`'s pre-image answer), or a mixed pre-image would
   * come back re-spelled.
   */
  effectiveEnding?: string | null;
  /** 1 when the pre-image spelled more than one terminator kind; null/absent means "not recorded". */
  preImageMixed?: number | null;
  /**
   * The codec the migrating write abandoned (#191), or null/absent on a pre-#191 row and on any
   * row whose write migrated nothing. Null means "not recorded" — never a claim.
   */
  migratedFrom?: string | null;
  /** 1 when the abandoned codec carried a BOM the UTF-8 revert cannot restore; null = not recorded. */
  migratedFromBOM?: number | null;
  /**
   * The E3 cut-correlation key (#263): the `transaction_id` shared by the member rows of one
   * cut, null on every ordinary single-file row. Absent on a pre-v11 row (NULL is stored).
   */
  transactionId?: string | null;
}

/** The v7 undo row contract: legacy state plus the snapshot pin. */
export interface FileUndoRecord {
  content: string;
  bom: string;
  ending: string;
  hashes: string[];
  resultContent: string;
  snapshotHash: string | null;
  updatedAt: number;
  /** The owning session key; absent on a legacy pre-#254 row (NULL is stored, never invented). */
  sessionId?: string | null;
  /** Same pair property as `UndoRecord.effectiveEnding` — both rows carry it or neither does. */
  effectiveEnding?: string | null;
  /** Same pair property as `UndoRecord.preImageMixed`. */
  preImageMixed?: number | null;
  /** Same pair property as `UndoRecord.migratedFrom`. */
  migratedFrom?: string | null;
  /** Same pair property as `UndoRecord.migratedFromBOM`. */
  migratedFromBOM?: number | null;
  /**
   * The E3 cut-correlation key (#263): the `transaction_id` shared by the member rows of one
   * cut, NULL on every ordinary single-file row and on every pre-v11 row.
   */
  transactionId?: string | null;
}

/**
 * The v7 undo WRITE input: everything `writeUndo` stores except `updatedAt`.
 * The row's stamp is owned by the store clock (`writeUndoImpl`), so a caller-supplied
 * timestamp would be a required field that is never read.
 */
export type FileUndoWrite = Omit<FileUndoRecord, "updatedAt">;

/** A `file_undo` row exactly as selected (all columns non-nullable except the pin, the #171 pair and the session key). */
interface FileUndoRow {
  content: string;
  bom: string;
  ending: string;
  hashes: string;
  result_content: string;
  snapshot_hash: string | null;
  updated_at: number;
  effective_ending: string | null;
  pre_image_mixed: number | null;
  migrated_from: string | null;
  migrated_from_bom: number | null;
  session_id: string | null;
  transaction_id: string | null;
}

/**
 * Map a raw `file_undo` SELECT row to `FileUndoRow`, validating every column at the
 * boundary. Replaces an `as unknown as FileUndoRow` double cast that the compiler cannot
 * check (node:sqlite returns `Record<string, unknown>`): a SELECT/mapper drift used to
 * surface as a silently `undefined` field instead of an error.
 */
function mapFileUndoRow(row: Record<string, unknown>): FileUndoRow {
  const content = row["content"];
  const bom = row["bom"];
  const ending = row["ending"];
  const hashes = row["hashes"];
  const resultContent = row["result_content"];
  const snapshotHash = row["snapshot_hash"];
  const updatedAt = row["updated_at"];
  const effectiveEnding = row["effective_ending"];
  const preImageMixed = row["pre_image_mixed"];
  const migratedFrom = row["migrated_from"];
  const migratedFromBOM = row["migrated_from_bom"];
  const sessionId = row["session_id"];
  const transactionId = row["transaction_id"];
  if (
    typeof content !== "string" ||
    typeof bom !== "string" ||
    typeof ending !== "string" ||
    typeof hashes !== "string" ||
    typeof resultContent !== "string" ||
    !(snapshotHash === null || typeof snapshotHash === "string") ||
    typeof updatedAt !== "number" ||
    !(effectiveEnding === null || typeof effectiveEnding === "string") ||
    !(preImageMixed === null || typeof preImageMixed === "number") ||
    !(migratedFrom === null || typeof migratedFrom === "string") ||
    !(migratedFromBOM === null || typeof migratedFromBOM === "number") ||
    !(sessionId === null || typeof sessionId === "string") ||
    !(transactionId === null || typeof transactionId === "string")
  ) {
    throw new TypeError("invalid file_undo row shape");
  }
  return {
    content,
    bom,
    ending,
    hashes,
    result_content: resultContent,
    snapshot_hash: snapshotHash,
    updated_at: updatedAt,
    effective_ending: effectiveEnding,
    pre_image_mixed: preImageMixed,
    migrated_from: migratedFrom,
    migrated_from_bom: migratedFromBOM,
    session_id: sessionId,
    transaction_id: transactionId,
  };
}

type SqlParams = (string | number)[];

interface Prepared {
  allPaths: (...params: SqlParams) => Record<string, unknown>[];
  fileUndoPruneOlderThan: (...params: SqlParams) => void;
  fileUndoUpsert: (...params: (string | number | null)[]) => void;
  fileUndoGet: (...params: SqlParams) => FileUndoRow | undefined;
  fileUndoGetTransaction: (...params: SqlParams) => Record<string, unknown>[];
  fileUndoDelete: (...params: SqlParams) => void;
  fileUndoDeleteTransaction: (...params: SqlParams) => void;
  fileUndoDeleteTransactionRows: (...params: SqlParams) => void;
  fileUndoDeletePath: (...params: SqlParams) => void;
  servedMetaMirrorGet: (...params: SqlParams) => Record<string, unknown> | undefined;
  servedMetaReportedGet: (...params: SqlParams) => Record<string, unknown> | undefined;
  servedMetaRetiredGet: (...params: SqlParams) => Record<string, unknown> | undefined;
  servedMetaCanonsGet: (...params: SqlParams) => Record<string, unknown> | undefined;
  servedMetaCardsGet: (...params: SqlParams) => Record<string, unknown> | undefined;
  servedMetaOutlineFoldsGet: (...params: SqlParams) => Record<string, unknown> | undefined;
  servedMetaUpsert: (...params: SqlParams) => void;
  servedMetaMirrorUpsert: (...params: (string | number | null)[]) => void;
  servedMetaClearMirror: (...params: SqlParams) => void;
  servedMetaRefreshMirrorUpdatedAt: (...params: SqlParams) => void;
  servedLeasesDeletePair: (...params: SqlParams) => void;
  servedSnapshotBinding: (...params: SqlParams) => MirrorSnapshotBindingRow | undefined;
  servedMetaReportedUpsert: (...params: SqlParams) => void;
  servedMetaReportedClear: (...params: SqlParams) => void;
  servedMetaRetiredUpsert: (...params: SqlParams) => void;
  servedMetaRetiredClear: (...params: SqlParams) => void;
  servedMetaCanonsUpsert: (...params: SqlParams) => void;
  servedMetaCanonsClear: (...params: SqlParams) => void;
  servedMetaCardsUpsert: (...params: SqlParams) => void;
  servedMetaCardsClear: (...params: SqlParams) => void;
  servedMetaOutlineFoldsUpsert: (...params: SqlParams) => void;
  servedMetaOutlineFoldsClear: (...params: SqlParams) => void;
  servedMetaDelete: (...params: SqlParams) => void;
  servedMetaDeletePath: (...params: SqlParams) => void;
  servedMetaWipe: (...params: SqlParams) => void;
  servedMetaPruneOlderThan: (...params: SqlParams) => void;
  cutIntentUpsert: (...params: (string | number | null)[]) => void;
  cutIntentList: () => { txn_id: string; target_path: string; direction: string | null }[];
  cutIntentDelete: (...params: SqlParams) => void;
}

/**
 * The domain face of the hash store. Each row family gets a narrow API;
 * corruption healing (parse → validate → delete) happens inside the getters.
 */
export interface HashStore {
  readonly engine: "node:sqlite";

  /**
   * The stored anchors for a path+content, or undefined on a miss. Lineage is the ONLY source:
   * a row family that does not tile the content exactly is a miss (the v7 repair-at-detection
   * path heals it on the next materialization). `deleteCorrupt` is accepted for the read path's
   * historical call shape and no longer changes this method.
   */
  getSnapshot(path: string, content: string, deleteCorrupt?: boolean): string[] | undefined;
  getSnapshotView(path: string, content: string): LoadedSnapshotView | undefined;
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
  /**
   * Materialize the v7 snapshot family for a path. `content` is REQUIRED: the legacy `snapshots`
   * shell is a v6 shell and is never written by v7, so a contentless write has nothing to store.
   * `checksum`/`lineCount` stay in the signature for call-site compatibility; the epoch key is
   * derived from `content`. `lineIds` carries alignment-derived identities for `content` so
   * materialization persists them instead of pairing the content a second time.
   */
  upsertSnapshot(
    path: string,
    checksum: string,
    lineCount: number,
    hashes: string[],
    content?: string,
    statKey?: string,
    lineIds?: readonly (number | null)[],
  ): void;
  /**
   * The newest committed lineage for a path, in line order — the evidence a checksum-miss read
   * pairs drifted content against. `undefined` when the path has no committed snapshot, its
   * lineage is empty, or its rows are unusable, so the read falls back to fresh allocation.
   * READ-ONLY: no snapshot row, no lease write.
   */
  latestLineageFor(path: string): LineageRow[] | undefined;
  /** Every path referenced by any v7 row family (`file_snapshots` ∪ `file_undo` ∪ served). */
  allKnownPaths(): { path: string }[];

  /** The undo row owned by one session for a path, healing a corrupt row (parse → validate → delete). */
  getUndo(path: string, sessionKey: string): UndoRecord | undefined;
  pruneUndoOlderThan(ts: number): void;
  /** The single undo writer: write-back-or-delete the one row in one transaction. */
  writeUndo(path: string, record: FileUndoWrite): void;
  /** Remove the undo row owned by one session for a path. */
  deleteUndoPair(path: string, sessionKey: string): void;
  /** Purge every session's undo row for a path — the seam for callers with no session in scope. */
  deleteUndoForPath(path: string): void;
  /**
   * The durable half-applied-cut marker (E3, #263): one row per open cut transaction. Written
   * before the first rename, deleted after the last; a surviving row means the next live apply
   * must converge the transaction (repair on the next live apply). `direction` is null on a forward cut.
   */
  writeCutIntent(txnId: string, targetPath: string, direction?: string | null): void;
  /** Drop the durable marker once the transaction's last rename landed. */
  deleteCutIntent(txnId: string): void;
  /** Every open cut marker, oldest first — the repair seam. */
  listCutIntents(): CutIntent[];
  /** The v7 undo row owned by one session (same healing contract as `getUndo`, plus the pin/stamp). */
  getFileUndo(path: string, sessionKey: string): FileUndoRecord | undefined;
  /** Every member row of one cut transaction, oldest path first — the repair read. */
  getUndoTransaction(txnId: string): CutTransactionMember[];
  /** Drop one session's member rows of a cut transaction — the correlated-undo clear seam. */
  deleteUndoTransaction(txnId: string, sessionKey: string): void;
  /** Drop every member row of a cut transaction — the repair seam (repair has no session). */
  deleteUndoTransactionRows(txnId: string): void;
  /** Delete every row family's entries for paths that no longer exist on disk. */
  pruneMissing(): Promise<void>;
  /**
   * Run the snapshot retention pass and return its result. The caller (a trigger) owns the report:
   * it calls `reportVacuum(result, context)` so exactly one site decides what an operator sees.
   */
  vacuumSnapshots(): VacuumResult;
}

/** One durable half-applied-cut marker (E3, #263): the open transaction and its target. */
export interface CutIntent {
  txnId: string;
  targetPath: string;
  direction: string | null;
}
/**
 * One member row of a correlated cut transaction (E3, #263): the undo row plus its path.
 * Repair reads the whole transaction by `transaction_id` across sessions; an invalid row
 * throws instead of healing, so repair keeps the intent rather than acting on partial evidence.
 */
export interface CutTransactionMember extends FileUndoRecord {
  path: string;
}
/**
 * Served persistence — internal, owned by SessionView. Not part of the public HashStore API.
 * SessionView is the sole owner of the served merge invariant; HashStore is the persistence adapter.
 */
export interface ServedMirrorState {
  values: (string | null)[];
  mode: ServedMirrorMode | null;
  snapshotId: number | null;
  snapshotHash: string | null;
  updatedAt: number | null;
  invalidated: boolean;
}

export interface ServedMirrorInput {
  values: readonly (string | null)[];
  snapshotId?: number | null;
  snapshotHash?: string | null;
}

interface MirrorSnapshotBindingRow {
  snapshot_id: number;
  path: string;
  snapshot_hash: string;
  line_count: number;
  lineage: Uint8Array | null;
  lineage_mode: string | null;
  chunk_generation?: number | null;
}

export interface ServedPersistence {
  getServed(sessionKey: string, path: string): (string | null)[];
  getServedMirrorState(sessionKey: string, path: string): ServedMirrorState;
  writeServedMirror(sessionKey: string, path: string, input: ServedMirrorInput): void;
  refreshServedMirrorUpdatedAt(
    sessionKey: string,
    path: string,
    updatedAt: number,
    refreshBefore: number,
  ): void;
  getServedReported(sessionKey: string, path: string): Set<string>;
  /** True when the row exists and its reported column is non-NULL (a clear would change state). */
  hasServedReported(sessionKey: string, path: string): boolean;
  /** True when the stored canons bytes equal the canonical encoding of `canonsJson`. */
  servedCanonsMatch(sessionKey: string, path: string, canonsJson: string): boolean;
  getAnchorReservations(sessionKey: string, path: string): AnchorReservations;
  getRetiredAnchors(sessionKey: string, path: string): Set<string>;
  getRetiredEntries(sessionKey: string, path: string): RetiredEntry[];
  getServedCanons(sessionKey: string, path: string): (string | null)[];
  getCards(sessionKey: string, path: string): Set<number>;
  upsertCards(sessionKey: string, path: string, cardsJson: string): void;
  clearCards(sessionKey: string, path: string): void;
  getOutlineFolds(sessionKey: string, path: string): OutlineFoldRange[];
  upsertOutlineFolds(sessionKey: string, path: string, foldsJson: string): void;
  clearOutlineFolds(sessionKey: string, path: string): void;
  upsertServed(sessionKey: string, path: string, hashesJson: string): void;
  upsertServedReported(sessionKey: string, path: string, reportedJson: string): void;
  clearServedReported(sessionKey: string, path: string): void;
  upsertRetiredAnchors(sessionKey: string, path: string, hashesJson: string): void;
  clearRetiredAnchors(sessionKey: string, path: string): void;
  upsertServedCanons(sessionKey: string, path: string, canonsJson: string): void;
  clearServedCanons(sessionKey: string, path: string): void;
  deleteServed(sessionKey: string, path: string): void;
  deleteServedByPath(path: string): void;
  wipeServed(sessionKey: string): void;
  pruneServedOlderThan(ts: number): void;
}

export interface AnchorReservations {
  reservedHashes: Set<string>;
  retiredHashes: Set<string>;
}

export type DeathPos = number | null;

export interface RetiredEntry {
  hash: string;
  deathPos: DeathPos;
}

export function isValidRetiredEntry(value: unknown): value is RetiredEntry {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.hash === "string" &&
    (v.deathPos === null || typeof v.deathPos === "number") &&
    HASH_RE.test(v.hash)
  );
}

export function isValidRetiredEntries(value: unknown): value is RetiredEntry[] {
  if (!Array.isArray(value)) return false;
  for (const e of value) if (!isValidRetiredEntry(e)) return false;
  return true;
}

function coerceRetiredEntry(e: unknown): RetiredEntry | null {
  if (typeof e === "string" && HASH_RE.test(e)) return { hash: e, deathPos: null };
  if (typeof e !== "object" || e === null || !("hash" in (e as Record<string, unknown>)))
    return null;
  const ee = e as Record<string, unknown>;
  if (typeof ee.hash !== "string" || !HASH_RE.test(ee.hash)) return null;
  const rawPos = ee.deathPos;
  const deathPos: DeathPos =
    typeof rawPos === "number" && rawPos !== -1 ? (rawPos as number) : null;
  return { hash: ee.hash, deathPos };
}

function parseRetiredJson(raw: string | null | undefined): RetiredEntry[] {
  if (raw === null || raw === undefined || raw === "") return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) return [];
    if (isValidRetiredEntries(parsed)) {
      return (parsed as RetiredEntry[]).map((e) =>
        e.deathPos === -1 ? { hash: e.hash, deathPos: null } : e,
      );
    }
    const out: RetiredEntry[] = [];
    for (const e of parsed as unknown[]) {
      const coerced = coerceRetiredEntry(e);
      if (coerced) out.push(coerced);
    }
    if (out.length > 0) return out;
    if (isValidHashList(parsed))
      return (parsed as string[]).map((h) => ({ hash: h, deathPos: null }));
    return [];
  } catch {
    return [];
  }
}

export type InternalHashStore = HashStore & ServedPersistence & LineageStore;

/** Load the store as served persistence — internal, for SessionView only. */
// SAFETY: loadHashStore returns InternalHashStore (HashStore & ServedPersistence & LineageStore) — cast narrows to served view, validated via ServedPersistence interface; safe because InternalHashStore extends all three.
export function loadServedStore(cwd?: string): Promise<ServedPersistence> {
  return loadHashStore(cwd) as unknown as Promise<ServedPersistence>;
}

function openDbWithBusyRetry(
  storePath: string,
  budget?: BusyBudget,
): {
  db: DatabaseSync;
  stmts: Prepared;
} {
  return withBusyRetry(() => openDb(storePath, budget), budget);
}

/**
 * Bounded parsed-mirror cache (#411/#409, #434): hits are validated against the exact stored raw
 * payload for spans/legacy rows, or a dense row's binding identity (`snapshotId` + `snapshotHash` +
 * snapshot line count + lineage bytes fingerprint + chunk generation) — never an unrelated
 * `updated_at`. The map is keyed by `(session, path)`; mirror-column writes forget only the
 * affected key (path/session bulk deletes forget their own entries), unrelated meta-column writes
 * leave every entry warm, and a full sweep/rebuild/migration clears it wholesale. External row or
 * snapshot mutations fail validation on the next read.
 */
const SERVED_MIRROR_CACHE_MAX_ENTRIES = 8;

interface CachedServedMirror {
  readonly raw: string;
  readonly values: readonly (string | null)[];
}

const servedMirrorCaches = new WeakMap<DatabaseSync, Map<string, CachedServedMirror>>();

function servedMirrorCacheKey(sessionKey: string, path: string): string {
  return JSON.stringify([sessionKey, path]);
}

function invalidateServedMirrorCache(db: DatabaseSync): void {
  servedMirrorCaches.get(db)?.clear();
}

function forgetServedMirror(db: DatabaseSync, sessionKey: string, path: string): void {
  servedMirrorCaches.get(db)?.delete(servedMirrorCacheKey(sessionKey, path));
}

function forgetServedMirrorPair(db: DatabaseSync, params: readonly unknown[]): void {
  const sessionKey = params[0];
  const path = params[1];
  if (typeof sessionKey === "string" && typeof path === "string") {
    forgetServedMirror(db, sessionKey, path);
  }
}

function forgetServedMirrorMatching(
  db: DatabaseSync,
  matches: (sessionKey: string, path: string) => boolean,
): void {
  const cache = servedMirrorCaches.get(db);
  if (cache === undefined) return;
  for (const key of cache.keys()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(key) as unknown;
    } catch {
      cache.delete(key);
      continue;
    }
    if (!Array.isArray(parsed) || parsed.length !== 2) continue;
    const [sessionKey, path] = parsed as [unknown, unknown];
    if (typeof sessionKey === "string" && typeof path === "string" && matches(sessionKey, path)) {
      cache.delete(key);
    }
  }
}

function forgetServedMirrorPath(db: DatabaseSync, path: string): void {
  forgetServedMirrorMatching(db, (_sessionKey, candidate) => candidate === path);
}

function forgetServedMirrorSession(db: DatabaseSync, sessionKey: string): void {
  forgetServedMirrorMatching(db, (candidate) => candidate === sessionKey);
}

function metaColumnPresent(row: Record<string, unknown> | undefined, column: string): boolean {
  if (row === undefined) return false;
  const value = row[column];
  return value !== null && value !== undefined;
}

function lineageBlobFingerprint(blob: Uint8Array | ArrayBuffer | null | undefined): string {
  if (blob === null || blob === undefined) return "none";
  const bytes = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < bytes.byteLength; index++) {
    const byte = bytes[index]!;
    first = Math.imul(first ^ byte, 0x01000193) >>> 0;
    second = Math.imul(second ^ byte, 0x01000193 + 2) >>> 0;
  }
  return `${bytes.byteLength}:${first.toString(36)}:${second.toString(36)}`;
}

function cachedServedMirror(
  db: DatabaseSync,
  sessionKey: string,
  path: string,
  raw: string,
): readonly (string | null)[] | undefined {
  const cache = servedMirrorCaches.get(db);
  if (cache === undefined) return undefined;
  const key = servedMirrorCacheKey(sessionKey, path);
  const entry = cache.get(key);
  if (entry === undefined) return undefined;
  if (entry.raw !== raw) {
    cache.delete(key);
    return undefined;
  }
  cache.delete(key);
  cache.set(key, entry);
  return entry.values;
}

function rememberServedMirror(
  db: DatabaseSync,
  sessionKey: string,
  path: string,
  raw: string,
  values: readonly (string | null)[],
): readonly (string | null)[] {
  const frozen = Object.freeze([...values]);
  let cache = servedMirrorCaches.get(db);
  if (cache === undefined) {
    cache = new Map();
    servedMirrorCaches.set(db, cache);
  }
  const key = servedMirrorCacheKey(sessionKey, path);
  cache.delete(key);
  cache.set(key, { raw, values: frozen });
  while (cache.size > SERVED_MIRROR_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return frozen;
}

/** One open store per store path (per workspace); parallel sessions share per-workspace dbs. */
const stores = new Map<
  string,
  { path: string; db: DatabaseSync; stmts: Prepared; store: InternalHashStore }
>();
const openings = new Map<string, Promise<HashStore>>();
/**
 * Per-opening progress for the entry currently in `openings`: `begun` flips when the
 * opening scope actually enters its body. An entry still waiting at the rebuild
 * barrier has not begun, and joining it from inside that hold would deadlock.
 */
interface OpeningMeta {
  begun: boolean;
}
const openingMeta = new Map<string, OpeningMeta>();
/** Per-path release epochs: a load that began before a bump must not reopen the closed handle. */
const releaseEpochs = new Map<string, number>();

function releaseEpochFor(storePath: string): number {
  return releaseEpochs.get(storePath) ?? 0;
}

function bumpReleaseEpoch(storePath: string): void {
  releaseEpochs.set(storePath, releaseEpochFor(storePath) + 1);
}
setStoresGetter(
  () => stores as Map<string, { path: string }>,
  () => openings as Map<string, Promise<any>>,
);
configureStoreLifecycle({ close: closeStoreAtPath, isOpen: isStoreOpenAtPath });

const NO_OWN_OVERRIDE = Symbol("noOwnOverride");

type PropertyValue =
  | Function
  | string
  | number
  | boolean
  | bigint
  | symbol
  | null
  | undefined
  | object;

interface OwnOverrideBinding {
  override: PropertyValue;
  bound: PropertyValue;
}

function readProperty(
  target: DatabaseSync | StatementSync | NodeJS.Iterator<unknown> | Record<string, PropertyValue>,
  property: string | symbol,
): PropertyValue {
  // SAFETY: property is a guarded method name or an own-property access on a DatabaseSync/StatementSync/iterator.
  return (target as unknown as Record<string | symbol, PropertyValue>)[property];
}

const useTimeHeal = new Map<string, { generation: DatabaseSync; promise: Promise<void> }>();

function newOwnOverrideBinding(): OwnOverrideBinding {
  return { override: NO_OWN_OVERRIDE, bound: undefined };
}

function bindOwnOverride(
  target: DatabaseSync | StatementSync,
  property: string,
  binding: OwnOverrideBinding,
): PropertyValue {
  const override = readProperty(target, property);
  if (binding.override !== override) {
    binding.override = override;
    binding.bound = typeof override === "function" ? override.bind(target) : override;
  }
  return binding.bound;
}

function livePrototypeMethod(
  target: DatabaseSync | StatementSync,
  property: string,
): (...args: unknown[]) => unknown {
  // SAFETY: target is a DatabaseSync or StatementSync whose prototype method exists by contract.
  const prototype = Object.getPrototypeOf(target) as Record<string, PropertyValue>;
  const method = readProperty(prototype, property);
  if (typeof method !== "function") {
    throw new Error(`Missing method ${property} on ${target.constructor.name}`);
  }
  // SAFETY: typeof check narrowed method to the callable shape of a prototype method.
  return method as (...args: unknown[]) => unknown;
}

function guardDatabaseHandle(raw: DatabaseSync, storePath: string): DatabaseSync {
  let guarded!: DatabaseSync;
  let cachedPrepare: ((sql: string) => StatementSync) | undefined;
  let cachedExec: ((sql: string) => void) | undefined;
  let ownPrepareBinding: OwnOverrideBinding | undefined;
  let ownExecBinding: OwnOverrideBinding | undefined;
  guarded = new Proxy(raw, {
    get(target, property) {
      if (property === "prepare" || property === "exec") {
        if (Object.prototype.hasOwnProperty.call(target, property)) {
          return bindOwnOverride(
            target,
            property,
            property === "prepare"
              ? (ownPrepareBinding ??= newOwnOverrideBinding())
              : (ownExecBinding ??= newOwnOverrideBinding()),
          );
        }
        if (property === "prepare") {
          return (cachedPrepare ??= (sql: string) => {
            let statement: StatementSync;
            try {
              // SAFETY: livePrototypeMethod("prepare") resolves DatabaseSync.prepare and returns a StatementSync for valid SQL.
              statement = livePrototypeMethod(target, "prepare").apply(target, [
                sql,
              ]) as StatementSync;
            } catch (error) {
              triggerUseTimeHeal(guarded, storePath, error);
              throw error;
            }
            return guardStatement(statement, guarded, storePath);
          });
        }
        return (cachedExec ??= (sql: string) => {
          try {
            livePrototypeMethod(target, "exec").apply(target, [sql]);
          } catch (error) {
            triggerUseTimeHeal(guarded, storePath, error);
            throw error;
          }
        });
      }
      const value = readProperty(target, property);
      if (typeof value !== "function") return value;
      // SAFETY: typeof check narrowed value to Function, which owns bind.
      return (value as Function).bind(target);
    },
  });
  return guarded;
}

function makeGuardedMethod(
  target: StatementSync,
  property: string,
  generation: DatabaseSync,
  storePath: string,
): (...args: unknown[]) => unknown {
  if (property === "iterate") {
    return (...args: unknown[]) => {
      try {
        // SAFETY: livePrototypeMethod("iterate") resolves StatementSync.iterate, whose result is a NodeJS.Iterator.
        return guardIterator(
          livePrototypeMethod(target, property).apply(target, args) as NodeJS.Iterator<unknown>,
          generation,
          storePath,
        );
      } catch (error) {
        triggerUseTimeHeal(generation, storePath, error);
        throw error;
      }
    };
  }
  return (...args: unknown[]) => {
    try {
      return livePrototypeMethod(target, property).apply(target, args);
    } catch (error) {
      triggerUseTimeHeal(generation, storePath, error);
      throw error;
    }
  };
}

function guardStatement(
  statement: StatementSync,
  generation: DatabaseSync,
  storePath: string,
): StatementSync {
  let cachedGet: ((...args: unknown[]) => unknown) | undefined;
  let cachedAll: ((...args: unknown[]) => unknown) | undefined;
  let cachedRun: ((...args: unknown[]) => unknown) | undefined;
  let cachedIterate: ((...args: unknown[]) => unknown) | undefined;
  let ownGetBinding: OwnOverrideBinding | undefined;
  let ownAllBinding: OwnOverrideBinding | undefined;
  let ownRunBinding: OwnOverrideBinding | undefined;
  let ownIterateBinding: OwnOverrideBinding | undefined;
  return new Proxy(statement, {
    get(target, property) {
      if (
        property === "get" ||
        property === "all" ||
        property === "run" ||
        property === "iterate"
      ) {
        if (Object.prototype.hasOwnProperty.call(target, property)) {
          if (property === "get")
            return bindOwnOverride(target, property, (ownGetBinding ??= newOwnOverrideBinding()));
          if (property === "all")
            return bindOwnOverride(target, property, (ownAllBinding ??= newOwnOverrideBinding()));
          if (property === "run")
            return bindOwnOverride(target, property, (ownRunBinding ??= newOwnOverrideBinding()));
          return bindOwnOverride(target, property, (ownIterateBinding ??= newOwnOverrideBinding()));
        }
        if (property === "get")
          return (cachedGet ??= makeGuardedMethod(target, property, generation, storePath));
        if (property === "all")
          return (cachedAll ??= makeGuardedMethod(target, property, generation, storePath));
        if (property === "run")
          return (cachedRun ??= makeGuardedMethod(target, property, generation, storePath));
        return (cachedIterate ??= makeGuardedMethod(target, property, generation, storePath));
      }
      const value = readProperty(target, property);
      if (typeof value !== "function") return value;
      // SAFETY: typeof check narrowed value to Function, which owns bind.
      return (value as Function).bind(target);
    },
  });
}

function guardIterator(
  iterator: NodeJS.Iterator<unknown>,
  generation: DatabaseSync,
  storePath: string,
): NodeJS.Iterator<unknown> {
  // SAFETY: NodeJS.Iterator.next is a bound method callable with the same arguments.
  const rawNext = iterator.next.bind(iterator) as (...args: unknown[]) => unknown;
  let guarded!: NodeJS.Iterator<unknown>;
  let cachedIteratorMethod: (() => NodeJS.Iterator<unknown>) | undefined;
  guarded = new Proxy(iterator, {
    get(target, property) {
      if (property === Symbol.iterator) {
        return (cachedIteratorMethod ??= () => guarded);
      }
      if (property === "next" && Object.prototype.hasOwnProperty.call(target, property)) {
        const override = readProperty(target, property);
        return typeof override === "function" ? override.bind(target) : override;
      }
      const value = readProperty(target, property);
      if (typeof value !== "function") return value;
      if (property !== "next") {
        // SAFETY: typeof check narrowed value to Function, which owns bind.
        return (value as Function).bind(target);
      }
      return (...args: unknown[]) => {
        try {
          return rawNext(...args);
        } catch (error) {
          triggerUseTimeHeal(generation, storePath, error);
          throw error;
        }
      };
    },
  });
  return guarded;
}

function triggerUseTimeHeal(generation: DatabaseSync, storePath: string, error: unknown): void {
  if (!isCorruptionError(error)) return;
  if (useTimeHeal.has(storePath)) return;
  const cached = stores.get(storePath);
  if (cached === undefined || cached.db !== generation) return;
  const promise = runUseTimeHeal(storePath, generation);
  useTimeHeal.set(storePath, { generation, promise });
}

function runUseTimeHeal(storePath: string, generation: DatabaseSync): Promise<void> {
  return (async () => {
    try {
      await Promise.resolve();
      const cached = stores.get(storePath);
      if (cached === undefined || cached.db !== generation) return;
      await rebuildStoreAtPath(storePath);
    } catch (error) {
      emitPluginNotice(
        `dsh-better-edit: use-time quarantine failed for ${sanitizeNoticeText(storePath)}: ${sanitizeNoticeMessage(error)}`,
      );
    } finally {
      const armed = useTimeHeal.get(storePath);
      if (armed !== undefined && armed.generation === generation) useTimeHeal.delete(storePath);
    }
  })();
}
function openDb(storePath: string, budget?: BusyBudget): { db: DatabaseSync; stmts: Prepared } {
  const timeoutMs =
    budget === undefined ? HASH_STORE_BUSY_TIMEOUT : resolveBusyBudget(budget).timeoutMs;
  const raw = new DatabaseSync(storePath, {
    timeout: timeoutMs,
  });
  const db = guardDatabaseHandle(raw, storePath);
  try {
    return buildStore(db, storePath);
  } catch (error) {
    try {
      db.close();
    } catch (error) {
      emitPluginNotice(format(error));
    }
    throw error;
  }
}

/**
 * Idempotent column backfill: ALTER TABLE only when the column is missing.
 * Table/column/type ride an identifier allowlist (SQLite has no bind
 * parameters for DDL identifiers); every current caller passes constants.
 *
 * pi-lens's `sql-injection` rule (`inline_tier: blocking`) flags any `db.exec`/`db.prepare`
 * that receives a template literal with a substitution, including the two DDL statements
 * below. That finding is a false positive here: SCHEMA_IDENTIFIER_RE rejects anything that
 * is not `[A-Za-z_][A-Za-z0-9_]*` before the SQL text is built, and the rule cannot see
 * that guard. Trigger: re-open if a caller stops passing a literal, SCHEMA_IDENTIFIER_RE is
 * relaxed or removed, or a non-constant reaches table/column/type.
 */
const SCHEMA_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
function addColumnIfMissing(db: DatabaseSync, table: string, column: string, type: string): void {
  for (const identifier of [table, column, type]) {
    if (!SCHEMA_IDENTIFIER_RE.test(identifier)) {
      throw new Error(`Refused schema backfill for non-identifier: ${identifier}`);
    }
  }
  const columns = db.prepare("SELECT name FROM pragma_table_info(?)").all(table) as {
    name: string;
  }[];
  if (!columns.some((entry) => entry.name === column)) {
    // HACK: DDL identifiers cannot be bind parameters; every value below already passed
    db.exec("ALTER TABLE " + table + " ADD COLUMN " + column + " " + type);
  }
}

/**
 * The one `file_undo` shape (v11): one row per `(session_id, path)`. The DDL and the rebuild copy
 * list both derive from this field list, so a column cannot be created but never copied.
 * `session_id` stays nullable: SQLite treats NULLs as distinct in a composite primary key, so a
 * legacy `(NULL, path)` row survives unowned and no real session can match it. `transaction_id`
 * is the E3 cut-correlation key (#263): NULL on every ordinary single-file row, shared by the
 * member rows of one cut. There is no `raw_pre` downstream: the repaired PRE image is the
 * existing canonical serialisation (`bom` + `ending` + `content`).
 */
const FILE_UNDO_FIELDS: ReadonlyArray<readonly [string, string]> = [
  ["path", "TEXT NOT NULL"],
  ["session_id", "TEXT"],
  ["content", "TEXT NOT NULL"],
  ["bom", "TEXT NOT NULL"],
  ["ending", "TEXT NOT NULL"],
  ["hashes", "TEXT NOT NULL"],
  ["result_content", "TEXT NOT NULL"],
  ["effective_ending", "TEXT"],
  ["pre_image_mixed", "INTEGER"],
  ["migrated_from", "TEXT"],
  ["migrated_from_bom", "INTEGER"],
  ["snapshot_hash", "TEXT"],
  ["transaction_id", "TEXT"],
  ["updated_at", "INTEGER NOT NULL"],
];

const FILE_UNDO_COLUMNS = FILE_UNDO_FIELDS.map(([name]) => name).join(", ");
const FILE_UNDO_BODY =
  FILE_UNDO_FIELDS.map(([name, definition]) => name + " " + definition).join(", ") +
  ", PRIMARY KEY (session_id, path)";
const FILE_UNDO_DDL = "CREATE TABLE IF NOT EXISTS file_undo (" + FILE_UNDO_BODY + ")";
const FILE_UNDO_REBUILD_DDL = "CREATE TABLE file_undo_new (" + FILE_UNDO_BODY + ")";

/**
 * The durable half-applied-cut marker (v11, #263): one row per open cut transaction, naming the
 * transaction and its target. `direction` is NULL on a forward cut; the intent writes, the repair
 * pass, and the correlated undo all read this table (ADR-0061). v10 stores gain it by
 * additive migration.
 */
const CUT_INTENT_DDL =
  "CREATE TABLE IF NOT EXISTS cut_intent (" +
  "txn_id TEXT NOT NULL PRIMARY KEY, " +
  "target_path TEXT NOT NULL, " +
  "direction TEXT, " +
  "created_at INTEGER NOT NULL" +
  ")";
/**
 * The one served-mirror row shape (v15): `hashes` is nullable (a dense row carries no payload)
 * and the three mirror columns bind a dense row to its committed snapshot. The fresh DDL, the
 * v14 rebuild copy list and the shape introspection guard all derive from this field list.
 */
const SERVED_META_TARGET_FIELDS: ReadonlyArray<readonly [string, string]> = [
  ["session_id", "TEXT NOT NULL"],
  ["file_path", "TEXT NOT NULL"],
  ["hashes", "TEXT"],
  ["reported", "TEXT"],
  ["retired", "TEXT"],
  ["canons", "TEXT"],
  ["cards", "TEXT"],
  ["outline_folds", "TEXT"],
  ["mirror_mode", "TEXT"],
  ["mirror_snapshot_id", "INTEGER"],
  ["mirror_snapshot_hash", "TEXT"],
  ["updated_at", "INTEGER NOT NULL"],
];
const SERVED_META_TARGET_COLUMNS = SERVED_META_TARGET_FIELDS.map(([name]) => name);
const SERVED_META_TARGET_BODY =
  SERVED_META_TARGET_FIELDS.map(([name, definition]) => name + " " + definition).join(", ") +
  ", PRIMARY KEY (session_id, file_path)";
const SERVED_META_DDL =
  "CREATE TABLE IF NOT EXISTS served_session_meta (" + SERVED_META_TARGET_BODY + ")";
const SERVED_META_REBUILD_DDL =
  "CREATE TABLE served_session_meta_new (" + SERVED_META_TARGET_BODY + ")";
const SERVED_META_COPY_COLUMNS =
  "session_id, file_path, hashes, reported, retired, canons, cards, outline_folds, updated_at";

/**
 * v7 state tables. All additive (IF NOT EXISTS), owned by this build: a v6
 * process never names them, so a version flap cannot cost v7 anything.
 */
function ensureV7Tables(db: DatabaseSync): void {
  ensureLineageTables(db);
  db.exec(FILE_UNDO_DDL);
  db.exec(CUT_INTENT_DDL);
  db.exec(SERVED_META_DDL);
}

/** The `file_undo` primary-key columns in key order; a composite key's order is part of the key. */
function fileUndoPrimaryKey(db: DatabaseSync): string[] {
  const rows = db
    .prepare("SELECT name, pk FROM pragma_table_info('file_undo') WHERE pk > 0 ORDER BY pk")
    .all() as { name: string; pk: number }[];
  return rows.map((row) => row.name);
}

/** Whether `file_undo` is already keyed by the v10 `(session_id, path)` pair. */
function fileUndoKeyedBySession(db: DatabaseSync): boolean {
  const key = fileUndoPrimaryKey(db);
  return key.length === 2 && key[0] === "session_id" && key[1] === "path";
}

/**
 * Rebuild `file_undo` on the v10 `(session_id, path)` key. SQLite cannot alter a primary key, so
 * the rows are copied into the new shape inside one transaction: `ensureSchema` backfills every
 * older column first, and a legacy `(NULL, path)` row copies as-is under its unowned key.
 */
function rebuildFileUndoTable(db: DatabaseSync): void {
  let rebuildOpen = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    rebuildOpen = true;
    db.exec("DROP TABLE IF EXISTS file_undo_new");
    db.exec(FILE_UNDO_REBUILD_DDL);
    db.exec(
      "INSERT INTO file_undo_new (" +
        FILE_UNDO_COLUMNS +
        ") SELECT " +
        FILE_UNDO_COLUMNS +
        " FROM file_undo",
    );
    db.exec("DROP TABLE file_undo");
    db.exec("ALTER TABLE file_undo_new RENAME TO file_undo");
    db.exec("COMMIT");
    rebuildOpen = false;
  } catch (error) {
    if (rebuildOpen) {
      try {
        db.exec("ROLLBACK");
      } catch (rollbackError) {
        emitPluginNotice(format(rollbackError));
      }
    }
    throw error;
  }
}

/**
 * Non-destructive, idempotent schema build. Runs on every open: CREATE TABLE
 * IF NOT EXISTS for the current shapes, backfill of the newer served columns,
 * and DROP TABLE served only for the pre-session-keyed shell (no session_id —
 * unusable by either version). No DELETE FROM anywhere on this path.
 */
function ensureSchema(db: DatabaseSync): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS meta (" + "key TEXT PRIMARY KEY, " + "value TEXT NOT NULL" + ")",
  );
  ensureV7Tables(db);
  db.exec(
    "CREATE TABLE IF NOT EXISTS snapshots (" +
      "path TEXT PRIMARY KEY, " +
      "checksum TEXT NOT NULL, " +
      "line_count INTEGER NOT NULL, " +
      "hashes TEXT NOT NULL, " +
      "updated_at INTEGER NOT NULL" +
      ")",
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS undo (" +
      "path TEXT PRIMARY KEY, " +
      "content TEXT NOT NULL, " +
      "bom TEXT NOT NULL, " +
      "ending TEXT NOT NULL, " +
      "hashes TEXT NOT NULL, " +
      "result_content TEXT NOT NULL, " +
      "effective_ending TEXT, " +
      "pre_image_mixed INTEGER, " +
      "migrated_from TEXT, " +
      "migrated_from_bom INTEGER, " +
      "updated_at INTEGER NOT NULL" +
      ")",
  );
  addColumnIfMissing(db, "undo", "effective_ending", "TEXT");
  addColumnIfMissing(db, "undo", "pre_image_mixed", "INTEGER");
  addColumnIfMissing(db, "undo", "migrated_from", "TEXT");
  addColumnIfMissing(db, "undo", "migrated_from_bom", "INTEGER");
  addColumnIfMissing(db, "file_undo", "effective_ending", "TEXT");
  addColumnIfMissing(db, "file_undo", "pre_image_mixed", "INTEGER");
  addColumnIfMissing(db, "file_undo", "migrated_from", "TEXT");
  addColumnIfMissing(db, "file_undo", "migrated_from_bom", "INTEGER");
  addColumnIfMissing(db, "file_undo", "session_id", "TEXT");
  addColumnIfMissing(db, "file_undo", "transaction_id", "TEXT");
  if (!fileUndoKeyedBySession(db)) rebuildFileUndoTable(db);
  db.exec("CREATE INDEX IF NOT EXISTS idx_file_undo_path ON file_undo (path)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_file_undo_transaction_id ON file_undo (transaction_id)");
  const servedColumns = db.prepare("PRAGMA table_info(served)").all() as {
    name: string;
  }[];
  if (!servedColumns.some((column) => column.name === "session_id")) {
    db.exec("DROP TABLE IF EXISTS served");
  }
  db.exec(
    "CREATE TABLE IF NOT EXISTS served (" +
      "session_id TEXT NOT NULL, " +
      "path TEXT NOT NULL, " +
      "hashes TEXT NOT NULL, " +
      "reported TEXT, " +
      "retired TEXT, " +
      "canons TEXT, " +
      "cards TEXT, " +
      "updated_at INTEGER NOT NULL, " +
      "PRIMARY KEY (session_id, path)" +
      ")",
  );
  addColumnIfMissing(db, "served", "canons", "TEXT");
  addColumnIfMissing(db, "served", "cards", "TEXT");
  addColumnIfMissing(db, "served_session_meta", "outline_folds", "TEXT");
}

/**
 * Fail-closed refusal shared by the pre-write fast path and the
 * in-transaction re-check: a stamp newer than this build is never touched.
 */
function assertNotNewer(stored: number | undefined, storePath: string): void {
  if (stored !== undefined && stored > HASH_STORE_VERSION) {
    throw new DomainError("E_STORE_NEWER_VERSION", {
      path: storePath,
      storedVersion: stored,
      supportedVersion: HASH_STORE_VERSION,
      storeDir: dirname(storePath),
      configPath: storeConfigFilePath(),
    });
  }
}

/**
 * The v9 step: move the warm served mirror from the v6 `served` shell onto `served_session_meta`.
 * `ensureSchema` ran first, so the table exists and the shell columns (`retired`, `canons`,
 * `cards`) are backfilled; the anchor-generation sweep runs AFTER this migration, so a copied
 * family minted under a foreign epoch is still reclaimed wholesale.
 *
 * `DO NOTHING`, never `DO UPDATE`: a re-migration (stamp back to 8 after a downgrade) must keep
 * the live v7 row when a concurrent v6 writer has since rewritten the shell row for the same key.
 */
function copyServedShellIntoMeta(db: DatabaseSync): void {
  db.prepare(
    "INSERT INTO served_session_meta " +
      "(session_id, file_path, hashes, reported, retired, canons, cards, updated_at) " +
      "SELECT session_id, path, hashes, reported, retired, canons, cards, updated_at FROM served WHERE true " +
      "ON CONFLICT(session_id, file_path) DO NOTHING",
  ).run();
}

interface ServedMetaColumnInfo {
  name: string;
  notnull: number;
}

function servedMetaIntrospection(db: DatabaseSync): ServedMetaColumnInfo[] {
  const rows = db.prepare("PRAGMA table_info(served_session_meta)").all();
  // SAFETY: PRAGMA table_info rows carry name and notnull; node:sqlite returns untyped records.
  return rows as unknown as ServedMetaColumnInfo[];
}

function isServedMetaTargetShape(columns: readonly ServedMetaColumnInfo[]): boolean {
  if (columns.length !== SERVED_META_TARGET_COLUMNS.length) return false;
  for (let index = 0; index < columns.length; index++) {
    if (columns[index]!.name !== SERVED_META_TARGET_COLUMNS[index]) return false;
  }
  const hashes = columns.find((column) => column.name === "hashes");
  return hashes !== undefined && hashes.notnull === 0;
}

/**
 * The v15 step (a): rebuild `served_session_meta` onto nullable `hashes` plus the three mirror
 * columns, preserving every row and every legacy column. Guarded by `PRAGMA table_info`, so a
 * fresh v15 store or a completed migration skips it; runs in the caller's transaction.
 */
function ensureServedMetaV15Shape(db: DatabaseSync): void {
  const columns = servedMetaIntrospection(db);
  if (columns.length === 0) return;
  if (isServedMetaTargetShape(columns)) return;
  const present = new Set(columns.map((column) => column.name));
  for (const name of ["hashes", "reported", "retired", "canons", "cards", "outline_folds"]) {
    if (!present.has(name)) addColumnIfMissing(db, "served_session_meta", name, "TEXT");
  }
  let rebuildOpen = false;
  try {
    if (!db.isTransaction) {
      db.exec("BEGIN IMMEDIATE");
      rebuildOpen = true;
    }
    db.exec("DROP TABLE IF EXISTS served_session_meta_new");
    db.exec(SERVED_META_REBUILD_DDL);
    db.exec(
      "INSERT INTO served_session_meta_new (" +
        SERVED_META_COPY_COLUMNS +
        ") SELECT " +
        SERVED_META_COPY_COLUMNS +
        " FROM served_session_meta",
    );
    db.exec("DROP TABLE served_session_meta");
    db.exec("ALTER TABLE served_session_meta_new RENAME TO served_session_meta");
    if (rebuildOpen) {
      db.exec("COMMIT");
      rebuildOpen = false;
    }
  } catch (error) {
    if (rebuildOpen) {
      try {
        db.exec("ROLLBACK");
      } catch (rollbackError) {
        emitPluginNotice(format(rollbackError));
      }
    }
    throw error;
  } finally {
    invalidateServedMirrorCache(db);
  }
}

interface LegacyMirrorRow {
  session_id: string;
  file_path: string;
  hashes: string;
}

interface MirrorBindingCandidate {
  snapshot_id: number;
  snapshot_hash: string;
  line_count: number;
  lineage: Uint8Array | null;
  lineage_mode: string | null;
}

/**
 * The v15 step (b): lossless legacy-row conversion. A legacy JSON-array row becomes a dense
 * binding when a committed current-epoch snapshot for the path carries exactly its
 * duplicate-resolved lineage; otherwise spans when the spans payload is strictly smaller; rows
 * neither (or unparsable) stay legacy-readable. Every UPDATE is guarded on the observed raw row,
 * and the step joins the caller's transaction (or owns one when called standalone).
 */
function migrateLegacyServedMirrors(db: DatabaseSync): void {
  const columns = servedMetaIntrospection(db);
  if (!columns.some((column) => column.name === "mirror_mode")) return;
  const ownedTransaction = !db.isTransaction;
  if (ownedTransaction) db.exec("BEGIN IMMEDIATE");
  try {
    const legacyRows = db
      .prepare(
        "SELECT session_id, file_path, hashes FROM served_session_meta " +
          "WHERE mirror_mode IS NULL AND hashes IS NOT NULL",
      )
      .all();
    // SAFETY: the SELECT lists exactly session_id, file_path and hashes; node:sqlite rows are untyped.
    const rows = legacyRows as unknown as LegacyMirrorRow[];
    if (rows.length > 0) {
      const update = db.prepare(
        "UPDATE served_session_meta SET hashes = ?, mirror_mode = 'spans', " +
          "mirror_snapshot_id = NULL, mirror_snapshot_hash = NULL " +
          "WHERE session_id = ? AND file_path = ? AND mirror_mode IS NULL AND hashes = ?",
      );
      const denseUpdate = db.prepare(
        "UPDATE served_session_meta SET hashes = NULL, mirror_mode = 'dense', " +
          "mirror_snapshot_id = ?, mirror_snapshot_hash = ? " +
          "WHERE session_id = ? AND file_path = ? AND mirror_mode IS NULL AND hashes = ?",
      );
      const snapshotStmt = db
        .prepare("PRAGMA table_info(file_snapshots)")
        .all()
        .some((column) => (column as { name: string }).name === "lineage")
        ? db.prepare(
            "SELECT snapshot_id, snapshot_hash, line_count, lineage, lineage_mode FROM file_snapshots " +
              "WHERE path = ? AND committed = 1 AND snapshot_hash LIKE ? " +
              "ORDER BY created_at DESC, snapshot_id DESC",
          )
        : undefined;
      const epochLike = `${snapshotEpochPrefix()}%`;
      for (const row of rows) {
        const parsed = parseLegacyServedList(row.hashes);
        if (parsed === undefined) continue;
        let bound = false;
        if (snapshotStmt !== undefined && parsed.length > 0) {
          const rawCandidates = snapshotStmt.all(row.file_path, epochLike);
          // SAFETY: the SELECT lists exactly snapshot_id, snapshot_hash, line_count, lineage and lineage_mode; node:sqlite rows are untyped.
          const candidates = rawCandidates as unknown as MirrorBindingCandidate[];
          for (const candidate of candidates) {
            if (candidate.line_count !== parsed.length) continue;
            const bytes = resolveSnapshotLineageBytes(
              db,
              candidate.lineage_mode,
              candidate.lineage,
              candidate.line_count,
            );
            if (bytes === null) continue;
            if (!snapshotLineageDedupedMirrorEquals(bytes, parsed)) continue;
            denseUpdate.run(
              candidate.snapshot_id,
              candidate.snapshot_hash,
              row.session_id,
              row.file_path,
              row.hashes,
            );
            bound = true;
            break;
          }
        }
        if (bound) continue;
        if (parsed.length > SERVED_MAX_LINES) continue;
        const payload = encodeSpansPayload(parsed);
        if (payload.length >= row.hashes.length) continue;
        update.run(payload, row.session_id, row.file_path, row.hashes);
      }
    }
    if (ownedTransaction) db.exec("COMMIT");
  } catch (error) {
    if (ownedTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch (rollbackError) {
        emitPluginNotice(format(rollbackError));
      }
    }
    throw error;
  } finally {
    invalidateServedMirrorCache(db);
  }
}

/**
 * The single atomic forward migration. Called only when the stamp differs
 * from HASH_STORE_VERSION (including an absent or non-integer stamp on a
 * pre-versioning store). The sole writer of meta.version. Its data steps run
 * in order beside the stamp write, inside the same transaction; `ensureSchema`
 * has already created the target tables and backfilled the shell columns. The
 * stamp is re-checked under the RESERVED lock: a newer writer that committed
 * between the probe and BEGIN IMMEDIATE is refused here, so the stamp write can
 * never silently downgrade a newer store.
 */
function migrateForward(db: DatabaseSync, storePath: string): void {
  let migrationOpen = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    migrationOpen = true;
    assertNotNewer(storedVersion(db), storePath);
    // Ref: docs/adr/0070-perf-absorption-schema-chain-and-digest-migration.md — a downgraded stamp can carry a chunked mode beside a NULL lineage while a legacy line_lineage family is present; clear the stale mode so the packed then chunked steps reconvert the row instead of validating packed bytes as a manifest.
    if (
      (
        db.prepare("SELECT name FROM pragma_table_info('file_snapshots')").all() as {
          name: string;
        }[]
      ).some((column) => column.name === "lineage_mode")
    ) {
      db.exec(
        "UPDATE file_snapshots SET lineage_mode = NULL WHERE lineage IS NULL AND lineage_mode IS NOT NULL",
      );
    }
    migrateLineageToPackedColumns(db);
    migrateLineageToChunked(db);
    ensureServedMetaV15Shape(db);
    copyServedShellIntoMeta(db);
    migrateLegacyServedMirrors(db);
    db.prepare(
      "INSERT INTO meta (key, value) VALUES ('version', ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(String(HASH_STORE_VERSION));
    db.exec("COMMIT");
    migrationOpen = false;
  } catch (error) {
    if (migrationOpen) {
      try {
        db.exec("ROLLBACK");
      } catch (rollbackError) {
        emitPluginNotice(format(rollbackError));
      }
      clearValidatedLineageChunkCache(db);
    }
    throw error;
  }
}

/**
 * `meta` key carrying the snapshot epoch the store's anchor-bearing rows were minted under.
 * Value shape: `snapshotEpochKey()` — `${CANON_VERSION}:${ANCHOR_GENERATION}`, without the trailing
 * separator. The epoch shape and both of its predicates are owned by `./snapshot-store/epoch.js`.
 */
const ANCHOR_STAMP_KEY = "anchor_generation";

/** The current snapshot epoch as the stamp value (also the prefix of every snapshot key). */
function anchorStamp(): string {
  return snapshotEpochKey();
}

/**
 * The open-time reclaim of anchor-bearing state minted under a foreign identity generation (#138).
 *
 * Runs AFTER `migrateForward`, never inside its transaction: key-prefix housekeeping, idempotent
 * on every open. No schema change, no per-row generation column — anchor-bearing rows are keyed
 * by snapshot key, so "not under the current prefix" IS the marker. Retention only, never validity
 * (see `src/snapshot-store/epoch.ts`, ADR-0054).
 *
 * `cut_intent` carries no epoch, but its `file_undo` members do and are reclaimed wholesale; a
 * memberless intent is epoch-free correlation state with no repair evidence, so the sweep clears
 * it here and repair owns only live-epoch orphans.
 */
function sweepForeignAnchorGeneration(db: DatabaseSync): void {
  const stamp = anchorStamp();
  const stamped = db.prepare("SELECT value FROM meta WHERE key = ?").get(ANCHOR_STAMP_KEY) as
    | { value?: string }
    | undefined;
  if (stamped?.value === stamp) return;
  const foreignSnapshots = foreignGenerationSnapshotDeletionPredicate();
  const foreignLeases = foreignGenerationLeaseDeletionPredicate();
  let sweepOpen = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    sweepOpen = true;
    db.prepare("DELETE FROM file_snapshots WHERE snapshot_hash NOT LIKE ?").run(
      ...foreignSnapshots.params,
    );
    reclaimUnreferencedLineageChunks(db);
    db.prepare("DELETE FROM served_leases WHERE served_snapshot_hash NOT LIKE ?").run(
      ...foreignLeases.params,
    );
    db.prepare("DELETE FROM served_session_meta").run();
    invalidateServedMirrorCache(db);
    db.prepare("DELETE FROM file_undo WHERE snapshot_hash IS NULL OR snapshot_hash NOT LIKE ?").run(
      ...foreignSnapshots.params,
    );
    db.prepare("DELETE FROM cut_intent").run();
    db.prepare(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(ANCHOR_STAMP_KEY, stamp);
    db.exec("COMMIT");
    sweepOpen = false;
  } catch (error) {
    if (sweepOpen) {
      try {
        db.exec("ROLLBACK");
      } catch (rollbackError) {
        emitPluginNotice(format(rollbackError));
      }
      clearValidatedLineageChunkCache(db);
    }
    throw error;
  }
}

function buildStore(db: DatabaseSync, storePath: string): { db: DatabaseSync; stmts: Prepared } {
  const stored = storedVersion(db);
  assertNotNewer(stored, storePath);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");
  ensureSchema(db);
  const currentServedColumns = db.prepare("PRAGMA table_info(served)").all() as {
    name: string;
  }[];
  if (!currentServedColumns.some((column) => column.name === "retired")) {
    db.exec("ALTER TABLE served ADD COLUMN retired TEXT");
  }
  if (stored !== HASH_STORE_VERSION) migrateForward(db, storePath);
  sweepForeignAnchorGeneration(db);
  ensureSnapshotCommittedBytesCounter(db);
  ensureSnapshotChunkBytesCounter(db);
  const allStmt = db.prepare(
    "SELECT path FROM file_undo UNION SELECT path FROM file_snapshots UNION SELECT path FROM line_id_counters UNION SELECT file_path FROM served_leases UNION SELECT file_path AS path FROM served_session_meta",
  );
  const fileUndoPruneOlderThanStmt = db.prepare("DELETE FROM file_undo WHERE updated_at < ?");
  const fileUndoUpsertStmt = db.prepare(
    "INSERT INTO file_undo (path, session_id, content, bom, ending, hashes, result_content, effective_ending, pre_image_mixed, migrated_from, migrated_from_bom, snapshot_hash, transaction_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(session_id, path) DO UPDATE SET session_id = excluded.session_id, content = excluded.content, bom = excluded.bom, ending = excluded.ending, hashes = excluded.hashes, result_content = excluded.result_content, effective_ending = excluded.effective_ending, pre_image_mixed = excluded.pre_image_mixed, migrated_from = excluded.migrated_from, migrated_from_bom = excluded.migrated_from_bom, snapshot_hash = excluded.snapshot_hash, transaction_id = excluded.transaction_id, updated_at = excluded.updated_at",
  );
  const fileUndoGetStmt = db.prepare(
    "SELECT content, bom, ending, hashes, result_content, snapshot_hash, updated_at, effective_ending, pre_image_mixed, migrated_from, migrated_from_bom, session_id, transaction_id FROM file_undo WHERE session_id = ? AND path = ?",
  );
  const fileUndoGetTransactionStmt = db.prepare(
    "SELECT path, content, bom, ending, hashes, result_content, snapshot_hash, updated_at, effective_ending, pre_image_mixed, migrated_from, migrated_from_bom, session_id, transaction_id FROM file_undo WHERE transaction_id = ? ORDER BY path",
  );
  const fileUndoDelStmt = db.prepare("DELETE FROM file_undo WHERE session_id = ? AND path = ?");
  const fileUndoDelTransactionStmt = db.prepare(
    "DELETE FROM file_undo WHERE transaction_id = ? AND session_id = ?",
  );
  const fileUndoDelTransactionRowsStmt = db.prepare(
    "DELETE FROM file_undo WHERE transaction_id = ?",
  );
  const cutIntentUpsertStmt = db.prepare(
    "INSERT INTO cut_intent (txn_id, target_path, direction, created_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(txn_id) DO UPDATE SET target_path = excluded.target_path, direction = excluded.direction, created_at = excluded.created_at",
  );
  const cutIntentListStmt = db.prepare(
    "SELECT txn_id, target_path, direction FROM cut_intent ORDER BY created_at",
  );
  const cutIntentDelStmt = db.prepare("DELETE FROM cut_intent WHERE txn_id = ?");
  const fileUndoDelPathStmt = db.prepare("DELETE FROM file_undo WHERE path = ?");
  const servedMetaMirrorGetStmt = db.prepare(
    "SELECT hashes, mirror_mode, mirror_snapshot_id, mirror_snapshot_hash, updated_at " +
      "FROM served_session_meta WHERE session_id = ? AND file_path = ?",
  );
  const servedMetaReportedGetStmt = db.prepare(
    "SELECT reported FROM served_session_meta WHERE session_id = ? AND file_path = ?",
  );
  const servedMetaRetiredGetStmt = db.prepare(
    "SELECT retired FROM served_session_meta WHERE session_id = ? AND file_path = ?",
  );
  const servedMetaCanonsGetStmt = db.prepare(
    "SELECT canons FROM served_session_meta WHERE session_id = ? AND file_path = ?",
  );
  const servedMetaCardsGetStmt = db.prepare(
    "SELECT cards FROM served_session_meta WHERE session_id = ? AND file_path = ?",
  );
  const servedMetaOutlineFoldsGetStmt = db.prepare(
    "SELECT outline_folds FROM served_session_meta WHERE session_id = ? AND file_path = ?",
  );
  const servedMetaUpsertStmt = db.prepare(
    "INSERT INTO served_session_meta (session_id, file_path, hashes, updated_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(session_id, file_path) DO UPDATE SET hashes = excluded.hashes, " +
      "mirror_mode = NULL, mirror_snapshot_id = NULL, mirror_snapshot_hash = NULL, " +
      "updated_at = excluded.updated_at",
  );
  const servedMetaMirrorUpsertStmt = db.prepare(
    "INSERT INTO served_session_meta (session_id, file_path, hashes, mirror_mode, " +
      "mirror_snapshot_id, mirror_snapshot_hash, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(session_id, file_path) DO UPDATE SET hashes = excluded.hashes, " +
      "mirror_mode = excluded.mirror_mode, mirror_snapshot_id = excluded.mirror_snapshot_id, " +
      "mirror_snapshot_hash = excluded.mirror_snapshot_hash, updated_at = excluded.updated_at",
  );
  const servedMetaClearMirrorStmt = db.prepare(
    "UPDATE served_session_meta SET hashes = NULL, mirror_mode = NULL, " +
      "mirror_snapshot_id = NULL, mirror_snapshot_hash = NULL " +
      "WHERE session_id = ? AND file_path = ?",
  );
  const servedMetaRefreshMirrorUpdatedAtStmt = db.prepare(
    "UPDATE served_session_meta SET updated_at = ? WHERE session_id = ? AND file_path = ? " +
      "AND (hashes IS NOT NULL OR mirror_mode IS NOT NULL) AND updated_at < ?",
  );
  const servedLeasesDeletePairStmt = db.prepare(
    "DELETE FROM served_leases WHERE session_id = ? AND file_path = ?",
  );
  const servedSnapshotBindingStmt = db.prepare(
    "SELECT snapshot_id, path, snapshot_hash, line_count, lineage, lineage_mode, " +
      "(SELECT generation FROM snapshot_chunk_bytes WHERE id = 1) AS chunk_generation " +
      "FROM file_snapshots " +
      "WHERE path = ? AND snapshot_hash = ? AND committed = 1 AND snapshot_hash LIKE ? LIMIT 1",
  );
  const servedMetaReportedUpsertStmt = db.prepare(
    "INSERT INTO served_session_meta (session_id, file_path, hashes, reported, updated_at) VALUES (?, ?, '[]', ?, ?) " +
      "ON CONFLICT(session_id, file_path) DO UPDATE SET reported = excluded.reported, updated_at = excluded.updated_at",
  );
  const servedMetaReportedClearStmt = db.prepare(
    "UPDATE served_session_meta SET reported = NULL, updated_at = ? " +
      "WHERE session_id = ? AND file_path = ? AND reported IS NOT NULL",
  );
  const servedMetaRetiredUpsertStmt = db.prepare(
    "INSERT INTO served_session_meta (session_id, file_path, hashes, retired, updated_at) VALUES (?, ?, '[]', ?, ?) " +
      "ON CONFLICT(session_id, file_path) DO UPDATE SET retired = excluded.retired, updated_at = excluded.updated_at",
  );
  const servedMetaRetiredClearStmt = db.prepare(
    "UPDATE served_session_meta SET retired = NULL, updated_at = ? " +
      "WHERE session_id = ? AND file_path = ? AND retired IS NOT NULL",
  );
  const servedMetaCanonsUpsertStmt = db.prepare(
    "INSERT INTO served_session_meta (session_id, file_path, hashes, canons, updated_at) VALUES (?, ?, '[]', ?, ?) " +
      "ON CONFLICT(session_id, file_path) DO UPDATE SET canons = excluded.canons, updated_at = excluded.updated_at",
  );
  const servedMetaCanonsClearStmt = db.prepare(
    "UPDATE served_session_meta SET canons = NULL, updated_at = ? " +
      "WHERE session_id = ? AND file_path = ? AND canons IS NOT NULL",
  );
  const servedMetaCardsUpsertStmt = db.prepare(
    "INSERT INTO served_session_meta (session_id, file_path, hashes, cards, updated_at) VALUES (?, ?, '[]', ?, ?) " +
      "ON CONFLICT(session_id, file_path) DO UPDATE SET cards = excluded.cards, updated_at = excluded.updated_at",
  );
  const servedMetaCardsClearStmt = db.prepare(
    "UPDATE served_session_meta SET cards = NULL, updated_at = ? " +
      "WHERE session_id = ? AND file_path = ? AND cards IS NOT NULL",
  );
  const servedMetaOutlineFoldsUpsertStmt = db.prepare(
    "INSERT INTO served_session_meta (session_id, file_path, hashes, outline_folds, updated_at) VALUES (?, ?, '[]', ?, ?) " +
      "ON CONFLICT(session_id, file_path) DO UPDATE SET outline_folds = excluded.outline_folds, updated_at = excluded.updated_at",
  );
  const servedMetaOutlineFoldsClearStmt = db.prepare(
    "UPDATE served_session_meta SET outline_folds = NULL, updated_at = ? " +
      "WHERE session_id = ? AND file_path = ? AND outline_folds IS NOT NULL",
  );
  const servedMetaDeleteStmt = db.prepare(
    "DELETE FROM served_session_meta WHERE session_id = ? AND file_path = ?",
  );
  const servedMetaDeletePathStmt = db.prepare(
    "DELETE FROM served_session_meta WHERE file_path = ?",
  );
  const servedMetaWipeStmt = db.prepare("DELETE FROM served_session_meta WHERE session_id = ?");
  const servedMetaPruneOlderThanStmt = db.prepare(
    "DELETE FROM served_session_meta WHERE updated_at < ?",
  );
  const stmts: Prepared = {
    allPaths: (...params) => allStmt.all(...params) as Record<string, unknown>[],
    fileUndoPruneOlderThan: (...params) => {
      withBusyRetry(() => {
        fileUndoPruneOlderThanStmt.run(...params);
      });
    },
    fileUndoUpsert: (...params: (string | number | null)[]) => {
      withBusyRetry(() => {
        fileUndoUpsertStmt.run(...params);
      });
    },
    fileUndoGet: (...params) => {
      const row = fileUndoGetStmt.get(...params);
      return row === undefined ? undefined : mapFileUndoRow(row);
    },
    fileUndoGetTransaction: (...params) =>
      fileUndoGetTransactionStmt.all(...params) as Record<string, unknown>[],
    fileUndoDelete: (...params) => {
      withBusyRetry(() => {
        fileUndoDelStmt.run(...params);
      });
    },
    fileUndoDeleteTransaction: (...params) => {
      withBusyRetry(() => {
        fileUndoDelTransactionStmt.run(...params);
      });
    },
    fileUndoDeleteTransactionRows: (...params) => {
      withBusyRetry(() => {
        fileUndoDelTransactionRowsStmt.run(...params);
      });
    },
    fileUndoDeletePath: (...params) => {
      withBusyRetry(() => {
        fileUndoDelPathStmt.run(...params);
      });
    },
    cutIntentUpsert: (...params) => {
      withBusyRetry(() => {
        cutIntentUpsertStmt.run(...params);
      });
    },
    cutIntentList: () =>
      cutIntentListStmt.all() as {
        txn_id: string;
        target_path: string;
        direction: string | null;
      }[],
    cutIntentDelete: (...params) => {
      withBusyRetry(() => {
        cutIntentDelStmt.run(...params);
      });
    },
    servedMetaMirrorGet: (...params) =>
      servedMetaMirrorGetStmt.get(...params) as Record<string, unknown> | undefined,
    servedMetaReportedGet: (...params) =>
      servedMetaReportedGetStmt.get(...params) as Record<string, unknown> | undefined,
    servedMetaRetiredGet: (...params) =>
      servedMetaRetiredGetStmt.get(...params) as Record<string, unknown> | undefined,
    servedMetaCanonsGet: (...params) =>
      servedMetaCanonsGetStmt.get(...params) as Record<string, unknown> | undefined,
    servedMetaCardsGet: (...params) =>
      servedMetaCardsGetStmt.get(...params) as Record<string, unknown> | undefined,
    servedMetaOutlineFoldsGet: (...params) =>
      servedMetaOutlineFoldsGetStmt.get(...params) as Record<string, unknown> | undefined,
    servedMetaUpsert: (...params) => {
      try {
        withBusyRetry(() => {
          servedMetaUpsertStmt.run(...params);
        });
      } finally {
        forgetServedMirrorPair(db, params);
      }
    },
    servedMetaMirrorUpsert: (...params) => {
      try {
        withBusyRetry(() => {
          servedMetaMirrorUpsertStmt.run(...params);
        });
      } finally {
        forgetServedMirrorPair(db, params);
      }
    },
    servedMetaClearMirror: (...params) => {
      try {
        withBusyRetry(() => {
          servedMetaClearMirrorStmt.run(...params);
        });
      } finally {
        forgetServedMirrorPair(db, params);
      }
    },
    servedMetaRefreshMirrorUpdatedAt: (...params) => {
      withBusyRetry(() => {
        servedMetaRefreshMirrorUpdatedAtStmt.run(...params);
      });
    },
    servedLeasesDeletePair: (...params) => {
      withBusyRetry(() => {
        servedLeasesDeletePairStmt.run(...params);
      });
    },
    servedSnapshotBinding: (...params) => {
      const row = servedSnapshotBindingStmt.get(...params) as MirrorSnapshotBindingRow | undefined;
      return row;
    },
    servedMetaReportedUpsert: (...params) => {
      withBusyRetry(() => {
        servedMetaReportedUpsertStmt.run(...params);
      });
    },
    servedMetaReportedClear: (...params) => {
      withBusyRetry(() => {
        servedMetaReportedClearStmt.run(params[1], params[0], params[2]);
      });
    },
    servedMetaRetiredUpsert: (...params) => {
      withBusyRetry(() => {
        servedMetaRetiredUpsertStmt.run(...params);
      });
    },
    servedMetaRetiredClear: (...params) => {
      withBusyRetry(() => {
        servedMetaRetiredClearStmt.run(params[1], params[0], params[2]);
      });
    },
    servedMetaCanonsUpsert: (...params) => {
      withBusyRetry(() => {
        servedMetaCanonsUpsertStmt.run(...params);
      });
    },
    servedMetaCanonsClear: (...params) => {
      withBusyRetry(() => {
        servedMetaCanonsClearStmt.run(params[1], params[0], params[2]);
      });
    },
    servedMetaCardsUpsert: (...params) => {
      withBusyRetry(() => {
        servedMetaCardsUpsertStmt.run(...params);
      });
    },
    servedMetaCardsClear: (...params) => {
      withBusyRetry(() => {
        servedMetaCardsClearStmt.run(params[1], params[0], params[2]);
      });
    },
    servedMetaOutlineFoldsUpsert: (...params) => {
      withBusyRetry(() => {
        servedMetaOutlineFoldsUpsertStmt.run(...params);
      });
    },
    servedMetaOutlineFoldsClear: (...params) => {
      withBusyRetry(() => {
        servedMetaOutlineFoldsClearStmt.run(params[1], params[0], params[2]);
      });
    },
    servedMetaDelete: (...params) => {
      try {
        withBusyRetry(() => {
          servedMetaDeleteStmt.run(...params);
        });
      } finally {
        forgetServedMirrorPair(db, params);
      }
    },
    servedMetaDeletePath: (...params) => {
      try {
        withBusyRetry(() => {
          servedMetaDeletePathStmt.run(...params);
        });
      } finally {
        const path = params[0];
        if (typeof path === "string") forgetServedMirrorPath(db, path);
      }
    },
    servedMetaWipe: (...params) => {
      try {
        withBusyRetry(() => {
          servedMetaWipeStmt.run(...params);
        });
      } finally {
        const sessionKey = params[0];
        if (typeof sessionKey === "string") forgetServedMirrorSession(db, sessionKey);
      }
    },
    servedMetaPruneOlderThan: (...params) => {
      try {
        withBusyRetry(() => {
          servedMetaPruneOlderThanStmt.run(...params);
        });
      } finally {
        invalidateServedMirrorCache(db);
      }
    },
  };
  return { db, stmts };
}

/**
 * Namespace for drift-episode keys in a served-reported set. The set historically stored bare
 * anchor hashes (`HASH_RE`); a position-encoded episode key shares the hash alphabet, so it
 * carries a prefix outside ALPH to keep the two domains disjoint. `driftEpisodeKey`
 * (session-view) is the sole encoder; the reader below accepts both grammars so a namespaced
 * mark survives the store round-trip instead of being dropped on load.
 */
export const DRIFT_EPISODE_PREFIX = "#";
export const DRIFT_EPISODE_RE = new RegExp(`^${DRIFT_EPISODE_PREFIX}${HASH_CLASS}$`);

/** Wire the domain methods over the prepared statements. */
function makeDomainStore(
  storePath: string,
  stmts: Prepared,
  lineageStore: LineageStore,
  db: DatabaseSync,
): InternalHashStore {
  function vacuumAfterMaterialization(path: string, materialized: MaterializedSnapshot): void {
    // Ref: docs/adr/0068-retention-runs-only-on-fresh-snapshot-commits.md — adoption adds no row, so only an insert owes the sweep.
    if (!materialized.inserted) return;
    try {
      const result = runVacuumSnapshots(db, { protectSnapshotIds: [materialized.snapshotId] });
      reportVacuum(result, `materialize ${storeIdentityFor(storePath)}`);
    } catch (error) {
      emitPluginNotice(
        `dsh-better-edit: snapshot vacuum failed after materializing ${path}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  function withUndoTxn(fn: () => void): void {
    withTransaction(db, fn);
  }

  function writeUndoImpl(path: string, record: FileUndoWrite): void {
    const stamp = Date.now();
    withUndoTxn(() => {
      stmts.fileUndoUpsert(
        path,
        record.sessionId ?? null,
        record.content,
        record.bom,
        record.ending,
        JSON.stringify(record.hashes),
        record.resultContent,
        record.effectiveEnding ?? record.ending,
        record.preImageMixed === 1 ? 1 : 0,
        record.migratedFrom ?? null,
        record.migratedFromBOM ?? null,
        record.snapshotHash,
        record.transactionId ?? null,
        stamp,
      );
    });
  }

  function deleteUndoImpl(path: string, sessionKey: string): void {
    withUndoTxn(() => {
      stmts.fileUndoDelete(sessionKey, path);
    });
  }

  function loadFileUndo(path: string, sessionKey: string): FileUndoRecord | undefined {
    try {
      const row = stmts.fileUndoGet(sessionKey, path);
      if (!row) return undefined;
      const parsed = JSON.parse(row.hashes as string);
      if (!isValidHashList(parsed)) {
        deleteUndoImpl(path, sessionKey);
        return undefined;
      }
      return {
        content: row.content,
        bom: row.bom,
        ending: row.ending,
        hashes: parsed as string[],
        resultContent: row.result_content,
        snapshotHash: row.snapshot_hash ?? null,
        updatedAt: row.updated_at,
        effectiveEnding: row.effective_ending,
        preImageMixed: row.pre_image_mixed,
        migratedFrom: row.migrated_from,
        migratedFromBOM: row.migrated_from_bom,
        ...(typeof row.session_id === "string" ? { sessionId: row.session_id } : {}),
        ...(typeof row.transaction_id === "string" ? { transactionId: row.transaction_id } : {}),
      };
    } catch (error) {
      const healable = error instanceof TypeError || error instanceof SyntaxError;
      if (!healable) throw error;
      deleteUndoImpl(path, sessionKey);
      return undefined;
    }
  }

  const EMPTY_SERVED_VALUES: readonly (string | null)[] = Object.freeze([]);

  interface ServedMirrorView {
    readonly values: readonly (string | null)[];
    readonly mode: ServedMirrorMode | null;
    readonly snapshotId: number | null;
    readonly snapshotHash: string | null;
    readonly updatedAt: number | null;
    readonly invalidated: boolean;
  }

  function invalidatedMirrorView(updatedAt: number | null): ServedMirrorView {
    return {
      values: EMPTY_SERVED_VALUES,
      mode: null,
      snapshotId: null,
      snapshotHash: null,
      updatedAt,
      invalidated: true,
    };
  }

  function emptyMirrorView(updatedAt: number | null): ServedMirrorView {
    return {
      values: EMPTY_SERVED_VALUES,
      mode: null,
      snapshotId: null,
      snapshotHash: null,
      updatedAt,
      invalidated: false,
    };
  }

  function repairDetachedDenseMirror(
    sessionKey: string,
    path: string,
    updatedAt: number | null,
  ): ServedMirrorView {
    try {
      withTransaction(db, () => {
        stmts.servedMetaClearMirror(sessionKey, path);
        stmts.servedLeasesDeletePair(sessionKey, path);
      });
    } finally {
      forgetServedMirror(db, sessionKey, path);
    }
    return invalidatedMirrorView(updatedAt);
  }

  function readMirrorRow(sessionKey: string, path: string): ServedMirrorView {
    const row = stmts.servedMetaMirrorGet(sessionKey, path);
    if (row === undefined) {
      forgetServedMirror(db, sessionKey, path);
      return emptyMirrorView(null);
    }
    const updatedAt = typeof row["updated_at"] === "number" ? row["updated_at"] : null;
    const modeRaw = row["mirror_mode"];
    const hashes = row["hashes"];
    if (modeRaw === "dense") {
      if (typeof hashes === "string") return repairDetachedDenseMirror(sessionKey, path, updatedAt);
      const snapshotId = row["mirror_snapshot_id"];
      const snapshotHash = row["mirror_snapshot_hash"];
      if (
        typeof snapshotId !== "number" ||
        !Number.isSafeInteger(snapshotId) ||
        snapshotId < 0 ||
        typeof snapshotHash !== "string" ||
        snapshotHash.length === 0 ||
        !isCurrentSnapshotEpoch(snapshotHash)
      ) {
        return repairDetachedDenseMirror(sessionKey, path, updatedAt);
      }
      const binding = stmts.servedSnapshotBinding(path, snapshotHash, `${snapshotEpochPrefix()}%`);
      if (
        binding === undefined ||
        binding.snapshot_id !== snapshotId ||
        binding.path !== path ||
        binding.snapshot_hash !== snapshotHash ||
        !Number.isSafeInteger(binding.line_count) ||
        binding.line_count < 0
      ) {
        return repairDetachedDenseMirror(sessionKey, path, updatedAt);
      }
      const chunked = binding.lineage_mode === SNAPSHOT_LINEAGE_CHUNKED_MODE;
      const generation = chunked
        ? `:g${typeof binding.chunk_generation === "number" ? binding.chunk_generation : "?"}`
        : "";
      const raw = `dense:${snapshotId}:${snapshotHash}:${binding.line_count}:${binding.lineage_mode ?? ""}:${lineageBlobFingerprint(binding.lineage)}${generation}`;
      const cached = cachedServedMirror(db, sessionKey, path, raw);
      if (cached !== undefined && cached.length === binding.line_count) {
        return {
          values: cached,
          mode: "dense",
          snapshotId,
          snapshotHash,
          updatedAt,
          invalidated: false,
        };
      }
      const bytes = resolveSnapshotLineageBytes(
        db,
        binding.lineage_mode,
        binding.lineage,
        binding.line_count,
      );
      if (bytes === null) return repairDetachedDenseMirror(sessionKey, path, updatedAt);
      const anchors = decodeSnapshotLineageAnchors(bytes);
      if (anchors.length !== binding.line_count) {
        return repairDetachedDenseMirror(sessionKey, path, updatedAt);
      }
      const values = rememberServedMirror(db, sessionKey, path, raw, dedupServedAnchors(anchors));
      return {
        values,
        mode: "dense",
        snapshotId,
        snapshotHash,
        updatedAt,
        invalidated: false,
      };
    }
    if (modeRaw !== null && modeRaw !== "spans") {
      stmts.servedMetaDelete(sessionKey, path);
      forgetServedMirror(db, sessionKey, path);
      return invalidatedMirrorView(null);
    }
    if (hashes === null) {
      if (modeRaw === "spans") {
        stmts.servedMetaDelete(sessionKey, path);
        forgetServedMirror(db, sessionKey, path);
        return invalidatedMirrorView(null);
      }
      return emptyMirrorView(updatedAt);
    }
    if (typeof hashes !== "string") {
      stmts.servedMetaDelete(sessionKey, path);
      forgetServedMirror(db, sessionKey, path);
      return invalidatedMirrorView(null);
    }
    const cached = cachedServedMirror(db, sessionKey, path, hashes);
    if (cached !== undefined) {
      return {
        values: cached,
        mode: modeRaw as ServedMirrorMode | null,
        snapshotId: null,
        snapshotHash: null,
        updatedAt,
        invalidated: false,
      };
    }
    const parsed = decodeMirrorPayload(hashes);
    if (parsed === undefined) {
      stmts.servedMetaDelete(sessionKey, path);
      forgetServedMirror(db, sessionKey, path);
      return invalidatedMirrorView(null);
    }
    const values = rememberServedMirror(db, sessionKey, path, hashes, parsed);
    return {
      values,
      mode: modeRaw as ServedMirrorMode | null,
      snapshotId: null,
      snapshotHash: null,
      updatedAt,
      invalidated: false,
    };
  }

  function publicMirrorState(view: ServedMirrorView): ServedMirrorState {
    return {
      values: [...view.values],
      mode: view.mode,
      snapshotId: view.snapshotId,
      snapshotHash: view.snapshotHash,
      updatedAt: view.updatedAt,
      invalidated: view.invalidated,
    };
  }

  function resolveDenseBinding(
    path: string,
    values: readonly (string | null)[],
    snapshotHash: string | null | undefined,
    snapshotId: number | null,
  ): { snapshotId: number; snapshotHash: string } | null {
    if (typeof snapshotHash !== "string" || !isCurrentSnapshotEpoch(snapshotHash)) return null;
    const binding = stmts.servedSnapshotBinding(path, snapshotHash, `${snapshotEpochPrefix()}%`);
    if (binding === undefined) return null;
    if (binding.path !== path || binding.snapshot_hash !== snapshotHash) return null;
    if (snapshotId !== null && binding.snapshot_id !== snapshotId) return null;
    if (
      !Number.isSafeInteger(binding.line_count) ||
      binding.line_count < 0 ||
      binding.line_count !== values.length
    ) {
      return null;
    }
    const bytes = resolveSnapshotLineageBytes(
      db,
      binding.lineage_mode,
      binding.lineage,
      binding.line_count,
    );
    if (bytes === null) return null;
    if (!snapshotLineageDedupedMirrorEquals(bytes, values)) return null;
    return { snapshotId: binding.snapshot_id, snapshotHash: binding.snapshot_hash };
  }

  function writeServedMirrorImpl(sessionKey: string, path: string, input: ServedMirrorInput): void {
    const values = input.values;
    if (!isValidServedList(values)) throw new TypeError("invalid served mirror values");
    if (values.length > SERVED_MAX_LINES) throw new RangeError("served mirror exceeds line cap");
    const current = readMirrorRow(sessionKey, path);
    const sameValues =
      !current.invalidated &&
      current.values.length === values.length &&
      current.values.every((value, index) => value === values[index]);
    const requestedId =
      typeof input.snapshotId === "number" &&
      Number.isSafeInteger(input.snapshotId) &&
      input.snapshotId >= 0
        ? input.snapshotId
        : null;
    const binding = resolveDenseBinding(path, values, input.snapshotHash, requestedId);
    const now = Date.now();
    if (sameValues) {
      if (binding !== null) {
        if (
          current.mode === "dense" &&
          current.snapshotId === binding.snapshotId &&
          current.snapshotHash === binding.snapshotHash
        ) {
          return;
        }
        stmts.servedMetaMirrorUpsert(
          sessionKey,
          path,
          null,
          "dense",
          binding.snapshotId,
          binding.snapshotHash,
          now,
        );
        return;
      }
      return;
    }
    if (binding !== null) {
      stmts.servedMetaMirrorUpsert(
        sessionKey,
        path,
        null,
        "dense",
        binding.snapshotId,
        binding.snapshotHash,
        now,
      );
      return;
    }
    stmts.servedMetaMirrorUpsert(
      sessionKey,
      path,
      encodeSpansPayload(values),
      "spans",
      null,
      null,
      now,
    );
  }

  return {
    engine: "node:sqlite",

    getSnapshot(path, content) {
      const view = lineageStore.snapshotViewFor(path, snapshotHashFor(content));
      if (view === undefined || view.lineCount !== splitLines(content).length) return undefined;
      return view.anchors();
    },
    getSnapshotView(path, content) {
      return lineageStore.snapshotViewFor(path, snapshotHashFor(content));
    },
    statSnapshotFor(path, statKey) {
      return lineageStore.statSnapshotFor(path, statKey);
    },
    snapshotRangeFor(path, snapshotHash, startLine, endLine) {
      return lineageStore.snapshotRangeFor(path, snapshotHash, startLine, endLine);
    },
    statSnapshotRangeFor(path, statKey, startLine, endLine) {
      return lineageStore.statSnapshotRangeFor(path, statKey, startLine, endLine);
    },
    adoptStatWindow(input) {
      return lineageStore.adoptStatWindow(input);
    },
    snapshotViewFor(path, snapshotHash) {
      return lineageStore.snapshotViewFor(path, snapshotHash);
    },
    anchorWordsFor(path, snapshotHash) {
      return lineageStore.anchorWordsFor(path, snapshotHash);
    },
    upsertSnapshot(path, _checksum, _lineCount, hashes, content, statKey, lineIds) {
      if (content === undefined) {
        throw new Error(
          "upsertSnapshot requires content: the legacy snapshots shell is not written by v7",
        );
      }
      const materialized = lineageStore.commitSnapshot({
        path,
        content,
        hashes,
        ...(statKey === undefined ? {} : { statKey }),
        ...(lineIds === undefined ? {} : { lineIds }),
      });
      vacuumAfterMaterialization(path, materialized);
    },
    commitSnapshot(input) {
      const materialized = lineageStore.commitSnapshot(input);
      vacuumAfterMaterialization(input.path, materialized);
      return materialized;
    },
    lineageFor(path, snapshotHash) {
      return lineageStore.lineageFor(path, snapshotHash);
    },
    latestLineageFor(path) {
      return lineageStore.latestLineageFor(path);
    },
    positionsByIdentity(path, content) {
      return lineageStore.positionsByIdentity(path, content);
    },
    leaseFor(sessionKey, path, anchor) {
      return lineageStore.leaseFor(sessionKey, path, anchor);
    },
    leaseForMany(sessionKey, path, anchors) {
      return lineageStore.leaseForMany(sessionKey, path, anchors);
    },
    leaseHomes(sessionKey, excludePath, anchor) {
      return lineageStore.leaseHomes(sessionKey, excludePath, anchor);
    },
    snapshotIdFor(path, snapshotHash) {
      return lineageStore.snapshotIdFor(path, snapshotHash);
    },
    deleteByPath(path) {
      lineageStore.deleteByPath(path);
    },
    allKnownPaths() {
      return stmts.allPaths() as { path: string }[];
    },

    getUndo(path, sessionKey) {
      const record = loadFileUndo(path, sessionKey);
      if (record === undefined) return undefined;
      return {
        content: record.content,
        bom: record.bom,
        ending: record.ending,
        hashes: record.hashes,
        resultContent: record.resultContent,
        effectiveEnding: record.effectiveEnding ?? null,
        preImageMixed: record.preImageMixed ?? null,
        migratedFrom: record.migratedFrom ?? null,
        migratedFromBOM: record.migratedFromBOM ?? null,
        ...(record.transactionId === undefined ? {} : { transactionId: record.transactionId }),
      };
    },
    getFileUndo(path, sessionKey) {
      return loadFileUndo(path, sessionKey);
    },
    getUndoTransaction(txnId) {
      return stmts.fileUndoGetTransaction(txnId).map((row) => {
        const parsed = JSON.parse(row["hashes"] as string);
        if (!isValidHashList(parsed)) throw new TypeError("invalid file_undo row shape");
        const path = row["path"];
        if (typeof path !== "string") throw new TypeError("invalid file_undo row shape");
        const mapped = mapFileUndoRow(row);
        return {
          path,
          content: mapped.content,
          bom: mapped.bom,
          ending: mapped.ending,
          hashes: parsed as string[],
          resultContent: mapped.result_content,
          snapshotHash: mapped.snapshot_hash,
          updatedAt: mapped.updated_at,
          effectiveEnding: mapped.effective_ending,
          preImageMixed: mapped.pre_image_mixed,
          migratedFrom: mapped.migrated_from,
          migratedFromBOM: mapped.migrated_from_bom,
          ...(typeof mapped.session_id === "string" ? { sessionId: mapped.session_id } : {}),
          ...(typeof mapped.transaction_id === "string"
            ? { transactionId: mapped.transaction_id }
            : {}),
        };
      });
    },
    writeUndo(path, record) {
      writeUndoImpl(path, record);
    },
    deleteUndoPair(path, sessionKey) {
      deleteUndoImpl(path, sessionKey);
    },
    deleteUndoForPath(path) {
      withUndoTxn(() => {
        stmts.fileUndoDeletePath(path);
      });
    },
    deleteUndoTransaction(txnId, sessionKey) {
      withUndoTxn(() => {
        stmts.fileUndoDeleteTransaction(txnId, sessionKey);
      });
    },
    deleteUndoTransactionRows(txnId) {
      withUndoTxn(() => {
        stmts.fileUndoDeleteTransactionRows(txnId);
      });
    },
    writeCutIntent(txnId, targetPath, direction) {
      withUndoTxn(() => {
        stmts.cutIntentUpsert(txnId, targetPath, direction ?? null, Date.now());
      });
    },
    deleteCutIntent(txnId) {
      withUndoTxn(() => {
        stmts.cutIntentDelete(txnId);
      });
    },
    listCutIntents() {
      return stmts.cutIntentList().map((row) => ({
        txnId: row.txn_id,
        targetPath: row.target_path,
        direction: row.direction,
      }));
    },

    getServed(sessionKey, path) {
      return [...readMirrorRow(sessionKey, path).values];
    },
    getServedMirrorState(sessionKey, path) {
      return publicMirrorState(readMirrorRow(sessionKey, path));
    },
    writeServedMirror(sessionKey, path, input) {
      writeServedMirrorImpl(sessionKey, path, input);
    },
    refreshServedMirrorUpdatedAt(sessionKey, path, updatedAt, refreshBefore) {
      stmts.servedMetaRefreshMirrorUpdatedAt(updatedAt, sessionKey, path, refreshBefore);
    },
    getServedReported(sessionKey, path) {
      const row = stmts.servedMetaReportedGet(sessionKey, path);
      if (!row) return new Set();
      const raw = row["reported"];
      if (typeof raw !== "string" || raw.length === 0) return new Set();
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!Array.isArray(parsed)) return new Set();
        return new Set(
          parsed.filter(
            (h): h is string =>
              typeof h === "string" && (HASH_RE.test(h) || DRIFT_EPISODE_RE.test(h)),
          ),
        );
      } catch {
        return new Set();
      }
    },
    hasServedReported(sessionKey, path) {
      return metaColumnPresent(stmts.servedMetaReportedGet(sessionKey, path), "reported");
    },
    servedCanonsMatch(sessionKey, path, canonsJson) {
      const canonical = canonicalCanonsJson(canonsJson);
      if (canonical === undefined) return false;
      const row = stmts.servedMetaCanonsGet(sessionKey, path);
      if (row === undefined) return false;
      const raw = row["canons"];
      return typeof raw === "string" && raw === canonical;
    },
    getAnchorReservations(sessionKey, path) {
      const reservedHashes = new Set<string>();
      const retiredHashes = new Set<string>();
      const view = readMirrorRow(sessionKey, path);
      for (const hash of view.values) {
        if (hash !== null) reservedHashes.add(hash);
      }
      const row = stmts.servedMetaRetiredGet(sessionKey, path);
      if (!row) return { reservedHashes, retiredHashes };
      const retiredRaw = row["retired"];
      const retiredEntries = parseRetiredJson(typeof retiredRaw === "string" ? retiredRaw : null);
      for (const entry of retiredEntries) {
        reservedHashes.add(entry.hash);
        retiredHashes.add(entry.hash);
      }
      return { reservedHashes, retiredHashes };
    },
    getRetiredAnchors(sessionKey, path) {
      const row = stmts.servedMetaRetiredGet(sessionKey, path);
      if (!row || row["retired"] === null || row["retired"] === undefined) {
        return new Set();
      }
      try {
        const entries = parseRetiredJson(row["retired"] as string);
        return new Set(entries.map((e) => e.hash));
      } catch {
        stmts.servedMetaDelete(sessionKey, path);
        return new Set();
      }
    },
    getRetiredEntries(sessionKey, path): RetiredEntry[] {
      const row = stmts.servedMetaRetiredGet(sessionKey, path);
      if (!row || row["retired"] === null || row["retired"] === undefined) return [];
      try {
        return parseRetiredJson(row["retired"] as string);
      } catch {
        stmts.servedMetaDelete(sessionKey, path);
        return [];
      }
    },
    upsertServed(sessionKey, path, hashesJson) {
      stmts.servedMetaUpsert(sessionKey, path, hashesJson, Date.now());
    },
    upsertServedReported(sessionKey, path, reportedJson) {
      stmts.servedMetaReportedUpsert(sessionKey, path, reportedJson, Date.now());
    },
    clearServedReported(sessionKey, path) {
      if (!metaColumnPresent(stmts.servedMetaReportedGet(sessionKey, path), "reported")) return;
      stmts.servedMetaReportedClear(sessionKey, Date.now(), path);
    },
    upsertRetiredAnchors(sessionKey, path, hashesJson) {
      stmts.servedMetaRetiredUpsert(sessionKey, path, hashesJson, Date.now());
    },
    clearRetiredAnchors(sessionKey, path) {
      if (!metaColumnPresent(stmts.servedMetaRetiredGet(sessionKey, path), "retired")) return;
      stmts.servedMetaRetiredClear(sessionKey, Date.now(), path);
    },
    getServedCanons(sessionKey, path) {
      const row = stmts.servedMetaCanonsGet(sessionKey, path);
      if (!row) return [];
      const raw = row["canons"];
      if (raw === null || raw === undefined) return [];
      const parsed = typeof raw === "string" ? decodeCanonsPayload(raw) : undefined;
      if (parsed === undefined) {
        stmts.servedMetaDelete(sessionKey, path);
        return [];
      }
      return parsed;
    },
    upsertServedCanons(sessionKey, path, canonsJson) {
      const canonical = canonicalCanonsJson(canonsJson);
      stmts.servedMetaCanonsUpsert(sessionKey, path, canonical ?? canonsJson, Date.now());
    },
    clearServedCanons(sessionKey, path) {
      if (!metaColumnPresent(stmts.servedMetaCanonsGet(sessionKey, path), "canons")) return;
      stmts.servedMetaCanonsClear(sessionKey, Date.now(), path);
    },
    getCards(sessionKey, path) {
      const row = stmts.servedMetaCardsGet(sessionKey, path);
      if (!row) return new Set<number>();
      const raw = row["cards"];
      if (raw === null || raw === undefined) return new Set<number>();
      try {
        const parsed = JSON.parse(raw as string) as unknown;
        if (!Array.isArray(parsed)) return new Set<number>();
        return new Set(
          parsed.filter((v): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0),
        );
      } catch {
        return new Set<number>();
      }
    },
    upsertCards(sessionKey, path, cardsJson) {
      stmts.servedMetaCardsUpsert(sessionKey, path, cardsJson, Date.now());
    },
    clearCards(sessionKey, path) {
      if (!metaColumnPresent(stmts.servedMetaCardsGet(sessionKey, path), "cards")) return;
      stmts.servedMetaCardsClear(sessionKey, Date.now(), path);
    },
    getOutlineFolds(sessionKey, path) {
      const row = stmts.servedMetaOutlineFoldsGet(sessionKey, path);
      if (!row) return [];
      const raw = row["outline_folds"];
      if (raw === null || raw === undefined) return [];
      try {
        const parsed = JSON.parse(raw as string) as unknown;
        return Array.isArray(parsed) && parsed.every(isValidOutlineFoldRange) ? parsed : [];
      } catch {
        return [];
      }
    },
    upsertOutlineFolds(sessionKey, path, foldsJson) {
      stmts.servedMetaOutlineFoldsUpsert(sessionKey, path, foldsJson, Date.now());
    },
    clearOutlineFolds(sessionKey, path) {
      if (!metaColumnPresent(stmts.servedMetaOutlineFoldsGet(sessionKey, path), "outline_folds")) {
        return;
      }
      stmts.servedMetaOutlineFoldsClear(sessionKey, Date.now(), path);
    },
    deleteServed(sessionKey, path) {
      stmts.servedMetaDelete(sessionKey, path);
    },
    deleteServedByPath(path) {
      stmts.servedMetaDeletePath(path);
    },
    wipeServed(sessionKey) {
      stmts.servedMetaWipe(sessionKey);
    },
    pruneServedOlderThan(ts) {
      stmts.servedMetaPruneOlderThan(ts);
    },
    pruneUndoOlderThan(ts) {
      stmts.fileUndoPruneOlderThan(ts);
    },

    async pruneMissing() {
      return withStoreScope(storePath, async () => {
        const rows = stmts.allPaths() as { path: string }[];
        const missing = await statMissing(rows);
        if (missing.length === 0) return;
        withStore(() => {
          for (const path of missing) {
            lineageStore.deleteByPath(path);
            stmts.fileUndoDeletePath(path);
            stmts.servedMetaDeletePath(path);
          }
        });
      });
    },
    vacuumSnapshots() {
      return runVacuumSnapshots(db);
    },
  };
}

function isHealthy(db: DatabaseSync): boolean {
  try {
    const row = db.prepare("PRAGMA quick_check").get() as { quick_check?: string } | undefined;
    return row?.quick_check === "ok";
  } catch (error) {
    if (isCorruptionError(error)) return false;
    return true;
  }
}

async function quarantineStore(storePath: string, baseSuffix?: string): Promise<void> {
  // HACK: pid + entropy in the default suffix make cross-process collisions
  // HACK: vanishingly unlikely; the claim below makes them harmless when they happen.
  const claimed =
    baseSuffix ?? `.corrupt-${Date.now()}-${process.pid}-${randomBytes(4).toString("hex")}`;
  const siblings = storeFileSiblings(storePath);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const suffix = attempt === 0 ? claimed : `${claimed}-${attempt}`;
    const outcome = await claimQuarantineGroup(siblings, suffix);
    if (outcome.status === "collision") continue;
    if (outcome.status === "ready") await moveQuarantineGroup(outcome.claims);
    return;
  }
  emitPluginNotice(
    `dsh-better-edit: failed to quarantine corrupt hash store file for ${sanitizeNoticeText(storePath)}: no free quarantine suffix`,
  );
}

/** One atomically claimed quarantine target for a sibling, not yet moved into place. */
type QuarantineClaim =
  | { readonly kind: "linked"; readonly source: string; readonly target: string }
  | { readonly kind: "placeholder"; readonly source: string; readonly target: string };

type QuarantineClaimOutcome =
  | { readonly status: "ready"; readonly claims: readonly QuarantineClaim[] }
  | { readonly status: "collision" | "failed" | "absent" };

/**
 * Claims every present sibling's target at one suffix, or none of them. Policy:
 * a hard link claims its name atomically, so a collision never clobbers a
 * quarantine another process claimed. `ENOENT` skips an absent sibling;
 * `EEXIST` on any sibling rolls the group back and retries at the next
 * suffix, so the family never splits across suffix groups. Any other `link`
 * failure falls back to an exclusive-create placeholder claim (renamed over
 * later); placeholder `EEXIST` collides the same way, placeholder `ENOENT`
 * is absent, and any other placeholder failure is contained: rollback,
 * notice-channel report, sources untouched, nothing throws.
 */
async function claimQuarantineGroup(
  siblings: readonly string[],
  suffix: string,
): Promise<QuarantineClaimOutcome> {
  const claims: QuarantineClaim[] = [];
  for (const candidate of siblings) {
    const target = `${candidate}${suffix}`;
    try {
      await link(candidate, target);
      claims.push({ kind: "linked", source: candidate, target });
      continue;
    } catch (error) {
      const code = errCode(error);
      if (code === "ENOENT") continue;
      if (code === "EEXIST") {
        await rollbackQuarantineClaims(claims);
        return { status: "collision" };
      }
    }
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(target, "wx");
    } catch (error) {
      const code = errCode(error);
      if (code === "ENOENT") continue;
      if (code === "EEXIST") {
        await rollbackQuarantineClaims(claims);
        return { status: "collision" };
      }
      await rollbackQuarantineClaims(claims);
      reportQuarantineFailure(candidate, error);
      return { status: "failed" };
    }
    try {
      await handle.close();
    } catch (error) {
      await unlink(target).catch(() => undefined);
      await rollbackQuarantineClaims(claims);
      reportQuarantineFailure(candidate, error);
      return { status: "failed" };
    }
    claims.push({ kind: "placeholder", source: candidate, target });
  }
  return claims.length === 0 ? { status: "absent" } : { status: "ready", claims };
}

/** Best-effort release of claimed targets; sources keep their other name or placeholder-free path. */
async function rollbackQuarantineClaims(claims: readonly QuarantineClaim[]): Promise<void> {
  for (const claim of claims) {
    await unlink(claim.target).catch(() => undefined);
  }
}

function reportQuarantineFailure(candidate: string, error: unknown): void {
  emitPluginNotice(
    `dsh-better-edit: failed to quarantine corrupt hash store file for ${sanitizeNoticeText(candidate)}: ${sanitizeNoticeMessage(error)}`,
  );
}

/**
 * Moves claimed siblings onto their targets: hard-linked sources are
 * unlinked (their bytes already live at the target), placeholders are
 * renamed over. A move failure is contained per sibling — a failed rename
 * removes its empty placeholder, leaving the source untouched — and is
 * reported on the notice channel instead of throwing.
 */
async function moveQuarantineGroup(claims: readonly QuarantineClaim[]): Promise<void> {
  for (const claim of claims) {
    if (claim.kind === "linked") {
      try {
        await unlink(claim.source);
      } catch (error) {
        if (errCode(error) !== "ENOENT") {
          reportQuarantineFailure(claim.source, error);
        }
      }
      continue;
    }
    try {
      await rename(claim.source, claim.target);
    } catch (error) {
      await unlink(claim.target).catch(() => undefined);
      if (errCode(error) !== "ENOENT") reportQuarantineFailure(claim.source, error);
    }
  }
}

function shutdownDb(db: DatabaseSync): void {
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch (error) {
    emitPluginNotice(
      `dsh-better-edit: wal_checkpoint failed on shutdown: ${sanitizeNoticeMessage(error)}`,
    );
  }
  db.close();
}

/**
 * Close ONE path: checkpoint + close that connection, then drop its map entry. The entry stays in
 * `stores` until db.close() returns, so the central janitor keeps excluding a draining directory.
 * A throwing close leaves the entry (and `isOpen`) in place so the next release retries; a throw
 * raised after the handle actually closed drops the dead entry instead.
 *
 * Ref: docs/adr/0057-session-scoped-per-workspace-store-lifecycle.md
 */
function closeStoreAtPath(storePath: string): void {
  const entry = stores.get(storePath);
  if (entry === undefined) return;
  try {
    shutdownDb(entry.db);
  } catch (error) {
    if (!entry.db.isOpen) stores.delete(storePath);
    throw error;
  }
  stores.delete(storePath);
}

/** The live connection at `storePath`, when one is already open; never opens anything. */
export function openDatabaseAtPath(storePath: string): DatabaseSync | undefined {
  const entry = stores.get(storePath);
  return entry !== undefined && entry.db.isOpen ? entry.db : undefined;
}

function isStoreOpenAtPath(storePath: string): boolean {
  const entry = stores.get(storePath);
  return entry !== undefined && entry.db.isOpen;
}

/**
 * The janitor's production heal seam for one store path, run through the slot's
 * rebuild-exclusive barrier: close the live handle (if any), quarantine the main
 * file plus every sidecar beside it, and reopen through the ordinary open path
 * (which re-adopts a predecessor generation and re-runs its corruption retries
 * on the fresh file). While another owner's scope is in flight the attempt
 * refuses without touching the handle — a heal never closes a handle under a
 * live scope — and resolves `false`, so the pass reports not rebuilt. Resolves
 * `true` only when a live handle exists again afterwards; the quarantined
 * bytes are never deleted. Never throws — a failed heal reads as `false` so
 * the pass can report it and move on.
 */
export async function rebuildStoreAtPath(storePath: string): Promise<boolean> {
  try {
    const attempt = await tryRunStoreRebuild(storePath, async () => {
      closeStoreAtPath(storePath);
      await quarantineStore(storePath);
      await loadHashStoreAtPath(storePath);
      return isStoreOpenAtPath(storePath);
    });
    if (!attempt.ran) {
      emitPluginNotice(
        `dsh-better-edit: store rebuild deferred for ${sanitizeNoticeText(storePath)}: ${attempt.reason}`,
      );
      return false;
    }
    return attempt.value;
  } catch (error) {
    emitPluginNotice(
      `dsh-better-edit: store rebuild failed for ${sanitizeNoticeText(storePath)}: ${sanitizeNoticeMessage(error)}`,
    );
    return false;
  }
}

/** Test-only: how many in-flight opens the coalescing map still holds. */
export function __openingsCountForTests(): number {
  return openings.size;
}

/** Test-only: quarantine with a caller-chosen suffix base, so collisions are deterministic. */
export async function __quarantineStoreForTests(
  storePath: string,
  baseSuffix: string,
): Promise<void> {
  return quarantineStore(storePath, baseSuffix);
}

const STAT_BATCH = 64;

async function statMissing(rows: { path: string }[]): Promise<string[]> {
  const missing: string[] = [];
  for (let i = 0; i < rows.length; i += STAT_BATCH) {
    const batch = rows.slice(i, i + STAT_BATCH);
    const results = await Promise.all(
      batch.map(async (row) => {
        try {
          await stat(row.path);
          return undefined;
        } catch {
          return row.path;
        }
      }),
    );
    for (const path of results) {
      if (path !== undefined) missing.push(path);
    }
  }
  return missing;
}

async function openStore(storePath: string, budget?: BusyBudget): Promise<HashStore> {
  await initHasher();
  await mkdir(dirname(storePath), { recursive: true });
  let adoptedFrom = adoptIfNeeded(storePath);
  let opened: { db: DatabaseSync; stmts: Prepared };
  try {
    opened = openDbWithBusyRetry(storePath, budget);
  } catch (error) {
    if (!isCorruptionError(error)) throw error;
    console.error("Hash store failed to open, rebuilding:", error);
    await quarantineStore(storePath);
    adoptedFrom = adoptIfNeeded(storePath, adoptedFrom);
    opened = openDbWithBusyRetry(storePath, budget);
  }
  if (!isHealthy(opened.db)) {
    shutdownDb(opened.db);
    await quarantineStore(storePath);
    adoptIfNeeded(storePath, adoptedFrom);
    opened = openDbWithBusyRetry(storePath, budget);
  }
  const { db, stmts } = opened;

  const lineageStore = createLineageStore(db);
  const store = makeDomainStore(storePath, stmts, lineageStore, db);
  stores.set(storePath, { path: storePath, db, stmts, store });
  await onStoreOpen(storePath, stmts, store);

  return store;
}

/** Resolve the store path for this call: explicit cwd, the active workspace, or the shared-home fallback. */
function storePathFor(cwd?: string): string {
  return hashStorePath(cwd ?? workspaceCwd());
}

/**
 * Load (and cache) the hash store for the given cwd — or, when omitted, the
 * workspace active for this async execution (`withWorkspace`), falling back to
 * the shared `$DSH_HOME` store outside a tool call.
 * @param cwd - optional explicit workspace root; defaults to the active workspace.
 */
export function loadHashStore(cwd?: string, budget?: BusyBudget): Promise<HashStore> {
  return loadHashStoreAtPath(storePathFor(cwd), budget);
}

async function loadHashStoreAtPath(storePath: string, budget?: BusyBudget): Promise<HashStore> {
  const epoch = releaseEpochFor(storePath);
  await awaitDrainingClose(storePath);
  const healing = useTimeHeal.get(storePath);
  if (healing !== undefined && !isStoreRebuildExclusive(storePath)) {
    await healing.promise;
    return loadHashStoreAtPath(storePath, budget);
  }
  const cached = stores.get(storePath);
  if (cached && cached.db.isOpen) return cached.store;
  const existing = openings.get(storePath);
  // HACK: an opening that has not begun still waits at the rebuild barrier for
  // HACK: this very hold to end; joining it under the hold cycles on the reopen.
  // HACK: Open directly instead — the waiting opening re-checks the cache when
  // HACK: its scope enters and adopts this handle. A begun opening progresses.
  const waitingOnHold =
    existing !== undefined &&
    isStoreRebuildExclusive(storePath) &&
    openingMeta.get(storePath)?.begun !== true;
  if (existing && !waitingOnHold) return reopenIfDrained(existing, storePath, epoch, budget);
  const meta: OpeningMeta = { begun: false };
  let promise!: Promise<HashStore>;
  promise = withStoreScope(storePath, async () => {
    meta.begun = true;
    const nowCached = stores.get(storePath);
    if (nowCached?.db.isOpen) return nowCached.store;
    return openStore(storePath, budget);
  }).finally(() => {
    if (openings.get(storePath) === promise) openings.delete(storePath);
    if (openingMeta.get(storePath) === meta) openingMeta.delete(storePath);
  });
  openings.set(storePath, promise);
  openingMeta.set(storePath, meta);
  return reopenIfDrained(promise, storePath, epoch, budget);
}

/**
 * A resolved open is not proof of a live handle: the scope that opened it can be the scope a
 * drain was waiting for, so the drain may close it as that scope ends. Wait that drain out and
 * open again. Termination holds because the retry awaits the drain first, and a fresh drain
 * needs a fresh external detach or release.
 */
async function reopenIfDrained(
  opened: Promise<HashStore>,
  storePath: string,
  epoch: number,
  budget?: BusyBudget,
): Promise<HashStore> {
  const store = await opened;
  if (isStoreOpenAtPath(storePath)) return store;
  await awaitDrainingClose(storePath);
  if (epoch !== releaseEpochFor(storePath))
    throw new Error("hash store: released while the store was opening");
  return loadHashStoreAtPath(storePath, budget);
}

/** The cached store entry for the active workspace (or the shared-home fallback), if open. */
function currentStore():
  | { db: DatabaseSync; stmts: Prepared; store: InternalHashStore }
  | undefined {
  const entry = stores.get(storePathFor());
  return entry?.db.isOpen ? entry : undefined;
}

/**
 * Close every open store (process exit, HMR, tests). Still synchronous, but it now visits EVERY
 * snapshot key and clears the coalescing map even when one close throws, then rethrows the first
 * error — the entry a failed close retained stays retryable (see `closeStoreAtPath`).
 *
 * ISOLATION: the slot registry's `_resetForTests()` drops hooks and slots while `stores` and
 * `openings` may still hold live handles, so it must be paired with `shutdownHashStore()` in
 * HMR/test-reload teardown. The registry reset alone strands a live handle with no close owner.
 */
export function shutdownHashStore(): void {
  const openPaths = [...stores.keys()];
  let failed = false;
  let firstError: unknown;
  for (const storePath of openPaths) {
    try {
      closeStoreAtPath(storePath);
    } catch (error) {
      if (!failed) {
        failed = true;
        firstError = error;
      }
    }
  }
  openings.clear();
  openingMeta.clear();
  if (failed) throw firstError;
}

/**
 * Release store handles on behalf of the HOST (escape hatch + plugin teardown). With a `cwd` it
 * releases that workspace's path; without one it walks every open entry and then every registered
 * claim, because the registry prunes a slot once a bare open's scope ends. Without `force` an
 * attached path is refused and left untouched. Only a path this call can close has its release
 * epoch bumped; a close failure is contained per path and reported as `false`.
 *
 * Ref: docs/adr/0057-session-scoped-per-workspace-store-lifecycle.md
 */
export async function releaseHashStore(
  cwd?: string,
  options?: { force?: boolean },
): Promise<boolean> {
  const force = options?.force === true;
  const settle = (pending: Promise<boolean>): Promise<boolean> => pending.catch(() => false);
  if (cwd !== undefined) {
    const storePath = storePathFor(cwd);
    if (force || ownerCount(storePath) === 0) bumpReleaseEpoch(storePath);
    return settle(releaseStore(storePath, options));
  }
  const openPaths = [...stores.keys()];
  for (const storePath of openPaths) {
    if (force || ownerCount(storePath) === 0) bumpReleaseEpoch(storePath);
  }
  const outcomes = await Promise.all(openPaths.map((path) => settle(releaseStore(path, options))));
  const registryReleased = await settle(releaseStore(undefined, options));
  return registryReleased && outcomes.every((released) => released);
}

/**
 * Run `fn` inside one BEGIN IMMEDIATE transaction on the active workspace's
 * store. Without an open store for this context the call runs bare (the
 * caller has already loaded the store in every in-process path). Re-entrant:
 * when a store already has a transaction open, `fn` joins it. The caller's
 * `withStoreScope` is the in-flight barrier for a transaction body.
 */
export function withStore(fn: () => void): void {
  const store = currentStore();
  if (store) {
    withTransaction(store.db, fn);
  } else {
    fn();
  }
}

/** Persist a hash snapshot for one path (async over the active store). */
export async function upsertSnapshotFor(
  path: string,
  checksum: string,
  lineCount: number,
  hashes: string[],
  content?: string,
  statKey?: string,
  lineIds?: readonly (number | null)[],
): Promise<void> {
  const store = await loadHashStore();
  store.upsertSnapshot(path, checksum, lineCount, hashes, content, statKey, lineIds);
}
