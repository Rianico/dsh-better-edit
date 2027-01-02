/**
 * SessionView — deep module owning served rows + drift + position reconstruction.
 *
 * Previously also owned workspace/session context (AsyncLocalStorage +
 * execCwd/execSessionKey/sessionKeyFor + path re-exports) as
 * "private to this seam, @internal". That mixed two invariants:
 * served-merge+drift vs context propagation. Now this seam owns ONLY
 * served state and drift; WorkspaceContext owns execution context.
 */

import { ALPH, HASH_LEN, HASH_SPACE, HASH_RE, canon } from "./hashline/hash-assign.js";
import {
  loadServedStore,
  withStore,
  DRIFT_EPISODE_PREFIX,
  DRIFT_EPISODE_RE,
  type AnchorReservations,
  type ServedPersistence,
  type RetiredEntry,
  type InternalHashStore,
} from "./hash-store.js";
import { SERVED_ECHO_CAP } from "./constants.js";
import type { OutlineFoldRange } from "./outline-folds.js";
import type { ServedRow } from "./domain-errors.js";
import { fmtServedRows, moreRowsHint, servedPositionsOf } from "./hashline/served-evidence.js";
import type { ResolvedRange } from "./hashline/served-evidence.js";
import { emitPluginNotice } from "./notice-channel.js";
import { splitLines } from "./utils.js";
import { snapshotHashFor, type StatWindowContext } from "./snapshot-store/lineage-store.js";

export { servedPositionsOf };

export { loadHashStore, loadServedStore, shutdownHashStore, withStore } from "./hash-store.js";
export type { HashStore } from "./hash-store.js";

export type ServedEntry = { position: number; hash: string | null };

/**
 * Merge served rows into a copy of the stored array. This single helper owns
 * the served-merge invariant shared by recordServed and recordServedTruncated.
 *
 * Exact-write rule (ADR-0018, superseding ADR-0004): a hash written at a new position
 * leaves the old position INTACT — the old slot is not nulled and no look-alike is
 * rebound. A duplicate is detected at verification time (`verifyServedRange`) and
 * rejects as `E_UNSERVED_RANGE` instead of being healed here.
 */
export function _mergeServedRows(
  current: (string | null)[],
  rows: ServedEntry[],
  options?: { truncateTo?: number; clearFrom?: number },
): (string | null)[] {
  const updated = current.slice();
  if (options?.truncateTo !== undefined && updated.length > options.truncateTo) {
    updated.length = options.truncateTo;
  }
  if (options?.clearFrom !== undefined) {
    for (let i = options.clearFrom; i < updated.length; i++) updated[i] = null;
  }
  for (const entry of rows) {
    if (!Number.isInteger(entry.position) || entry.position < 0) {
      throw new TypeError(`Invalid served position: ${entry.position}`);
    }
    if (entry.hash !== null && (typeof entry.hash !== "string" || !HASH_RE.test(entry.hash))) {
      throw new TypeError(`Invalid served hash: ${String(entry.hash)}`);
    }
    while (updated.length <= entry.position) updated.push(null);
    updated[entry.position] = entry.hash;
  }
  while (updated.length > 0 && updated[updated.length - 1] === null) updated.pop();
  return updated;
}

export async function loadServed(sessionKey: string, path: string): Promise<(string | null)[]> {
  const store = await loadServedStore();
  return store.getServed(sessionKey, path);
}

/** Anchors that must not be allocated while any session can still remember them. */
export async function loadAnchorReservations(
  sessionKey: string,
  path: string,
): Promise<AnchorReservations> {
  const store = await loadServedStore();
  return store.getAnchorReservations(sessionKey, path);
}

export async function loadServedCanons(
  sessionKey: string,
  path: string,
): Promise<(string | null)[]> {
  const store = await loadServedStore();
  return store.getServedCanons(sessionKey, path);
}

export async function loadRetiredAnchors(sessionKey: string, path: string): Promise<Set<string>> {
  const store = await loadServedStore();
  return store.getRetiredAnchors(sessionKey, path);
}

function addRetiredAnchors(
  store: ServedPersistence,
  sessionKey: string,
  path: string,
  hashes: Iterable<string>,
): void {
  const additions = [...hashes];
  if (additions.length === 0) return;
  for (const hash of additions) {
    if (!HASH_RE.test(hash)) {
      throw new TypeError(`Invalid retired hash: ${hash}`);
    }
  }
  const existing = store.getRetiredEntries(sessionKey, path);
  const known = new Set(existing.map((entry) => entry.hash));
  const appended: RetiredEntry[] = [];
  for (const hash of additions) {
    if (known.has(hash)) continue;
    known.add(hash);
    appended.push({ hash, deathPos: null });
  }
  if (appended.length === 0) return;
  store.upsertRetiredAnchors(sessionKey, path, JSON.stringify([...existing, ...appended]));
}

function displacedEntries(
  current: readonly (string | null)[],
  updated: readonly (string | null)[],
): RetiredEntry[] {
  const remaining = new Set(updated.filter((hash): hash is string => hash !== null));
  const entries: RetiredEntry[] = [];
  for (let i = 0; i < current.length; i++) {
    const h = current[i];
    if (h !== null && !remaining.has(h)) {
      entries.push({ hash: h, deathPos: i });
    }
  }
  return entries;
}

function sweepAndRetire(
  store: ServedPersistence,
  sessionKey: string,
  path: string,
  current: readonly (string | null)[],
  updated: readonly (string | null)[],
  rows: readonly ServedEntry[],
): void {
  const servedPositions = new Set<number>(rows.map((r) => r.position));
  const existingCards = store.getCards(sessionKey, path);
  let cardsChanged = false;
  for (const pos of servedPositions)
    if (!existingCards.has(pos)) {
      existingCards.add(pos);
      cardsChanged = true;
    }
  if (cardsChanged) store.upsertCards(sessionKey, path, JSON.stringify([...existingCards]));
  const existingEntries = store.getRetiredEntries(sessionKey, path);
  const displaced = displacedEntries(current, updated);
  const existingHashes = new Set(existingEntries.map((e) => e.hash));
  const filteredDisplaced = displaced.filter((e) => !existingHashes.has(e.hash));
  const afterSweep = existingEntries.filter(
    (e) => e.deathPos === null || !existingCards.has(e.deathPos),
  );
  const merged = [...afterSweep, ...filteredDisplaced];
  if (merged.length !== existingEntries.length || filteredDisplaced.length > 0 || cardsChanged) {
    store.upsertRetiredAnchors(sessionKey, path, JSON.stringify(merged));
  }
}

/**
 * Caller-owned transaction: append retired anchors for the session inside the caller's unit.
 *
 * WHY (#98, port of upstream CAND-3): the edit path and the undo path must commit their
 * retirement together with the rest of the post-write store state, so a torn state (retired
 * anchors without the revert, or a revert without its retirement) is unreachable. Callers pass
 * the store they already hold inside `withStore`; `retireAnchors` below is the self-committing
 * wrapper for callers with no surrounding unit.
 */
export function retireAnchorsInStore(
  store: ServedPersistence,
  sessionKey: string,
  path: string,
  hashes: Iterable<string>,
): void {
  addRetiredAnchors(store, sessionKey, path, hashes);
}

/** Keep freed anchors dead for this session until it has seen the whole file again. */
export async function retireAnchors(
  sessionKey: string,
  path: string,
  hashes: Iterable<string>,
): Promise<void> {
  const additions = [...hashes];
  if (additions.length === 0) return;
  const store = await loadServedStore();
  withStore(() => {
    retireAnchorsInStore(store, sessionKey, path, additions);
  });
}

/**
 * Caller-owned transaction: revive retired anchors inside the caller's unit.
 *
 * The undo restore is the one path that brings a retired assignment back: when the
 * pre-edit line returns byte-identically, its pre-edit anchor is live again, so the
 * retirement that the edit recorded must move with the restore (ADR-0017 reversal).
 * Anchors not in the store's retired set are left untouched; the entry's `deathPos`
 * does not matter — the anchor's line is back, so the whole entry goes.
 */
export function unretireAnchorsInStore(
  store: ServedPersistence,
  sessionKey: string,
  path: string,
  hashes: Iterable<string>,
): void {
  const revivals = new Set(hashes);
  if (revivals.size === 0) return;
  const entries = store.getRetiredEntries(sessionKey, path);
  const kept = entries.filter((entry) => !revivals.has(entry.hash));
  if (kept.length !== entries.length) {
    store.upsertRetiredAnchors(sessionKey, path, JSON.stringify(kept));
  }
}

/**
 * Serve context: what the read showed of the file, plus the full-read verdict the read computed.
 *
 * `fullRead` is the ONE authority (ADR-0035). It is `FileView.fullRead` — a fact about the read
 * REQUEST (no `offset`, no `limit`, no requested windows, no truncation) — and never a fact about
 * the `rows` this call happens to carry: a page whose rows cover every line is still a page.
 */
export interface ServeContext {
  hashes: readonly string[];
  canons?: readonly (string | null)[];
  /**
   * Full content the hashes were computed from. When present (with `hashes`),
   * recordServed also materializes-or-adopts the serve snapshot and grants
   * leases for `rows` as-is through the store's single transaction — for a page too: a shown
   * anchor must stay editable, so the grant is not a full-read effect.
   */
  content?: string;
  /**
   * True only for an untruncated whole-file read with no page request — gates the three hazard/
   * cache effects a full read owns (retired anchors, hazard cards, the whole canon array).
   * Nothing else: the lease grant below is unconditional, and `recordServedTruncated` has no
   * verdict at all.
   */
  fullRead: boolean;
  /**
   * Anchors the read's checksum-miss alignment retired — deleted lines the latest lineage held.
   * Added to the session's retired set inside the same serve write, so a later fresh allocation
   * can never hand one out. Independent of `fullRead`: a partial page still proves the deletion.
   */
  retiredHashes?: Iterable<string>;
  /** Inherited line identities from the checksum-miss alignment, `null` for an unpaired line. */
  lineIds?: readonly (number | null)[];
  /**
   * The outline fold record this serve owns. `undefined` leaves the column untouched;
   * `null` or an empty list clears it; a list writes the 1-based gaps. A full read always clears.
   */
  outlineFolds?: readonly OutlineFoldRange[] | null;
  /** Warm stat-window anchors; when present, leases are adopted against the existing snapshot. */
  statWindow?: StatWindowContext;
  /** Observed file version of the authoritative read; the serve snapshot stamps it. */
  statKey?: string;
  /**
   * True when the caller already materialized and granted leases for this serve: the mirror and
   * metadata still write first, but the lease grant is skipped unless the mirror read invalidated.
   */
  mirrorOnly?: boolean;
  /** Rows the lease grant covers; absent means the served `rows` themselves. */
  leaseRows?: readonly ServedEntry[];
  /** Re-stamp active leases older than the refresh horizon after granting. */
  refreshRemaining?: boolean;
}

/**
 * Assertion about FileView, never a decision (ADR-0035): a full-read verdict must arrive with a
 * dense mirror — `rows` covering every hash of the file, in order, hash for hash. Rows that fall
 * short of that were served by a read that also claims to have shown the whole file; the two
 * cannot both be right, so the disagreement is reported with the path and the counts, and the
 * verdict still decides (a warning must not silently become a second authority).
 */
function warnOnNonDenseFullReadMirror(
  path: string,
  rows: readonly ServedEntry[],
  full: ServeContext,
): void {
  const dense =
    rows.length === full.hashes.length &&
    rows.every((row, index) => row.position === index && row.hash === full.hashes[index]);
  if (dense) return;
  emitPluginNotice(
    `dsh-better-edit: full read of ${path} served a non-dense mirror (${rows.length} row(s) for ` +
      `${full.hashes.length} hash(es)) — proceeding on the full-read verdict; FileView.served ` +
      `disagrees with FileView.hashes.`,
  );
}

/** Serve-snapshot context for lease granting: content parallel to `hashes`. */
export interface ServeSnapshot {
  content: string;
  hashes: readonly string[];
  /** Rows the lease grant covers; absent means the served `rows` themselves. */
  leaseRows?: readonly ServedEntry[];
  /** Re-stamp active leases older than the refresh horizon after granting. */
  refreshRemaining?: boolean;
  /**
   * Anchors the edit freed, retired inside this same serve unit so the served rows and their
   * retirement commit or roll back together. Absent means no edit retirement rides this serve.
   */
  retireHashes?: Iterable<string>;
}

/**
 * Funnel for lease granting: materialize-or-adopt the serve snapshot and grant
 * leases for the served rows as-is. Caller-owned transaction: this must run
 * INSIDE the `withStore` unit that wrote the `served` row it derives from, so a
 * lease fault rolls the pair back instead of splitting it.
 * Fail closed: no content/hashes (or a length mismatch) grants nothing and
 * throws nothing — the served-state write in the same unit still commits.
 */
function grantServeLeases(
  store: ServedPersistence,
  sessionKey: string,
  path: string,
  rows: readonly ServedEntry[],
  hashes: readonly string[] | undefined,
  content: string | undefined,
  statKey?: string,
  leaseRows?: readonly ServedEntry[],
  refreshRemaining?: boolean,
  statWindow?: StatWindowContext,
  lineIds?: readonly (number | null)[],
): void {
  // SAFETY: loadServedStore returns the makeDomainStore object, which implements
  const internal = store as unknown as InternalHashStore;
  if (statWindow !== undefined) {
    const adopted = internal.adoptStatWindow({
      path,
      statKey: statWindow.statKey,
      snapshotHash: statWindow.snapshotHash,
      lineCount: statWindow.lineCount,
      ranges: statWindow.ranges,
      leases: {
        sessionKey,
        rows: leaseRows ?? rows,
        ...(refreshRemaining === true ? { refreshRemaining: true } : {}),
      },
    });
    if (!adopted) throw new Error(`stat-window lease adoption failed for ${path}`);
    return;
  }
  if (content === undefined || hashes === undefined) return;
  if (splitLines(content).length !== hashes.length) return;
  internal.commitSnapshot({
    path,
    content,
    hashes: [...hashes],
    leases: {
      sessionKey,
      rows: leaseRows ?? rows,
      ...(refreshRemaining === true ? { refreshRemaining: true } : {}),
    },
    ...(statKey === undefined ? {} : { statKey }),
    ...(lineIds === undefined ? {} : { lineIds }),
  });
}

/**
 * Whether the serve must call `writeServedMirror`. A no-op unchanged serve skips the call when
 * the mirror already carries the values: a dense mirror bound to the same snapshot, or any mirror
 * whose value array cannot bind that snapshot (length differs from the file's line count).
 */
function mirrorWriteNeeded(
  mirrorState: { mode: string | null; snapshotHash: string | null; invalidated: boolean },
  changed: boolean,
  valueCount: number,
  snapshotHash: string | undefined,
  lineCount: number | undefined,
): boolean {
  if (changed || mirrorState.invalidated) return true;
  if (snapshotHash === undefined) return false;
  if (mirrorState.mode === "dense" && mirrorState.snapshotHash === snapshotHash) return false;
  if (mirrorState.mode !== "dense" && lineCount !== undefined && valueCount !== lineCount) {
    return false;
  }
  return true;
}

function sameCanons(
  current: readonly (string | null)[],
  updated: readonly (string | null)[],
): boolean {
  if (current.length !== updated.length) return false;
  for (let index = 0; index < current.length; index++) {
    if ((current[index] ?? null) !== (updated[index] ?? null)) return false;
  }
  return true;
}

/** The stored fold record, or [] when missing or unparsable (the gate stays inert). */
export async function loadOutlineFolds(
  sessionKey: string,
  path: string,
): Promise<OutlineFoldRange[]> {
  try {
    const store = await loadServedStore();
    return store.getOutlineFolds(sessionKey, path);
  } catch {
    return [];
  }
}

/** Write the fold column this serve owns; a full read, `null`, or an empty list clears it. */
function writeOutlineFolds(
  store: ServedPersistence,
  sessionKey: string,
  path: string,
  full: ServeContext | undefined,
): void {
  if (full === undefined) return;
  if (full.fullRead === true || full.outlineFolds === null || full.outlineFolds?.length === 0) {
    store.clearOutlineFolds(sessionKey, path);
    return;
  }
  if (full.outlineFolds !== undefined) {
    store.upsertOutlineFolds(sessionKey, path, JSON.stringify(full.outlineFolds));
  }
}

/**
 * Record a serve — the `served` row merge and the lease grant derived from it — as ONE unit, and
 * report whether it landed.
 *
 * `false` means the write rolled back and no lease was granted, so the caller must not advertise
 * the rows' anchors as usable: that is a partial failure of the caller's operation, not a failed
 * operation. The best-effort contract is unchanged — this never throws.
 *
 * The context's `fullRead` verdict — not the shape of `rows` — decides whether this serve also
 * performs the full-read effects (clearing retired anchors and hazard cards, overwriting the whole
 * canon array); everything else here belongs to every serve alike (ADR-0035).
 */
export async function recordServed(
  sessionKey: string,
  path: string,
  rows: ServedEntry[],
  lineCount?: number,
  full?: ServeContext,
): Promise<boolean> {
  if (rows.length === 0 && full?.outlineFolds === undefined) return true;
  try {
    const store = await loadServedStore();
    const isFullRead = full?.fullRead === true;
    if (isFullRead && full !== undefined) warnOnNonDenseFullReadMirror(path, rows, full);
    const snapshotHash =
      full?.statWindow?.snapshotHash ??
      (full?.content === undefined ? undefined : snapshotHashFor(full.content));
    withStore(() => {
      writeOutlineFolds(store, sessionKey, path, full);
      const mirrorState = store.getServedMirrorState(sessionKey, path);
      const current = mirrorState.values;
      const updated = _mergeServedRows(
        current,
        rows,
        lineCount === undefined ? undefined : { truncateTo: lineCount },
      );
      const changed = current.length !== updated.length || current.some((v, i) => v !== updated[i]);
      if (mirrorWriteNeeded(mirrorState, changed, updated.length, snapshotHash, lineCount)) {
        store.writeServedMirror(sessionKey, path, {
          values: updated,
          ...(snapshotHash === undefined ? {} : { snapshotHash }),
        });
      }
      if (isFullRead) {
        store.clearRetiredAnchors(sessionKey, path);
        store.clearCards(sessionKey, path);
        if (full?.canons) {
          const canonsJson = JSON.stringify(full.canons);
          if (!store.servedCanonsMatch(sessionKey, path, canonsJson)) {
            store.upsertServedCanons(sessionKey, path, canonsJson);
          }
        }
      } else {
        if (full?.canons && full.hashes) {
          const canonByHash = new Map<string, string | null>();
          for (let i = 0; i < full.hashes.length; i++) {
            const lineHash = full.hashes[i]!;
            const lineCanon = full.canons[i] ?? null;
            if (lineHash) canonByHash.set(lineHash, lineCanon);
          }
          const currentCanons = store.getServedCanons(sessionKey, path);
          const updatedCanons = currentCanons.slice();
          for (const row of rows) {
            while (updatedCanons.length <= row.position) updatedCanons.push(null);
            const canonVal = row.hash ? (canonByHash.get(row.hash) ?? null) : null;
            updatedCanons[row.position] = canonVal;
          }
          while (updatedCanons.length > 0 && updatedCanons[updatedCanons.length - 1] === null)
            updatedCanons.pop();
          if (!sameCanons(currentCanons, updatedCanons)) {
            store.upsertServedCanons(sessionKey, path, JSON.stringify(updatedCanons));
          }
        }
        sweepAndRetire(store, sessionKey, path, current, updated, rows);
      }
      addRetiredAnchors(store, sessionKey, path, full?.retiredHashes ?? []);
      if (full?.mirrorOnly !== true || mirrorState.invalidated) {
        grantServeLeases(
          store,
          sessionKey,
          path,
          rows,
          full?.hashes,
          full?.content,
          full?.statKey,
          full?.leaseRows,
          full?.refreshRemaining,
          full?.statWindow,
          full?.lineIds,
        );
      }
    });
    return true;
  } catch (error) {
    console.error("Failed to record served rows:", error);
    return false;
  }
}

/**
 * Record a truncated serve — the `served` row merge and the lease grant derived from it — as ONE
 * unit, and report whether it landed.
 *
 * `false` means the write rolled back and no lease was granted, so the caller must not advertise
 * the rows' anchors as usable: that is a partial failure of the caller's operation, not a failed
 * operation. The best-effort contract is unchanged — this never throws; the callers decide what
 * to advertise.
 */
export async function recordServedTruncated(
  sessionKey: string,
  path: string,
  rows: ServedEntry[],
  lineCount: number,
  clearFrom = 0,
  fullCanons?: readonly (string | null)[],
  serveSnapshot?: ServeSnapshot,
): Promise<boolean> {
  if (rows.length === 0) return true;
  try {
    const store = await loadServedStore();
    const snapshotHash =
      serveSnapshot?.content === undefined ? undefined : snapshotHashFor(serveSnapshot.content);
    withStore(() => {
      const retireHashes = serveSnapshot?.retireHashes;
      if (retireHashes !== undefined) {
        retireAnchorsInStore(store, sessionKey, path, retireHashes);
      }
      const mirrorState = store.getServedMirrorState(sessionKey, path);
      const current = mirrorState.values;
      const updated = _mergeServedRows(current, rows, { truncateTo: lineCount, clearFrom });
      const changed = current.length !== updated.length || current.some((v, i) => v !== updated[i]);
      if (mirrorWriteNeeded(mirrorState, changed, updated.length, snapshotHash, lineCount)) {
        store.writeServedMirror(sessionKey, path, {
          values: updated,
          ...(snapshotHash === undefined ? {} : { snapshotHash }),
        });
      }
      if (fullCanons) {
        const currentCanons = store.getServedCanons(sessionKey, path);
        const rowCanon = new Map<number, string | null>();
        for (const row of rows) rowCanon.set(row.position, fullCanons[row.position] ?? null);
        const updatedCanons: (string | null)[] = [];
        for (let i = 0; i < updated.length; i++) {
          updatedCanons.push(
            updated[i] === null
              ? null
              : rowCanon.has(i)
                ? rowCanon.get(i)!
                : (currentCanons[i] ?? null),
          );
        }
        if (!sameCanons(currentCanons, updatedCanons)) {
          store.upsertServedCanons(sessionKey, path, JSON.stringify(updatedCanons));
        }
      }
      sweepAndRetire(store, sessionKey, path, current, updated, rows);
      grantServeLeases(
        store,
        sessionKey,
        path,
        rows,
        serveSnapshot?.hashes,
        serveSnapshot?.content,
        undefined,
        serveSnapshot?.leaseRows,
        serveSnapshot?.refreshRemaining,
      );
    });
    return true;
  } catch (error) {
    console.error("Failed to record truncated served rows:", error);
    return false;
  }
}

export async function driftReported(sessionKey: string, path: string): Promise<Set<string>> {
  try {
    const store = await loadServedStore();
    return store.getServedReported(sessionKey, path);
  } catch (error) {
    console.error("Failed to load reported drift set:", error);
    return new Set();
  }
}

export async function markDriftReported(
  sessionKey: string,
  path: string,
  hashes: string[],
): Promise<void> {
  try {
    const valid = hashes.filter((hash) => HASH_RE.test(hash) || DRIFT_EPISODE_RE.test(hash));
    if (valid.length === 0) return;
    const store = await loadServedStore();
    withStore(() => {
      const current = store.getServedReported(sessionKey, path);
      for (const hash of valid) current.add(hash);
      store.upsertServedReported(sessionKey, path, JSON.stringify([...current]));
    });
  } catch (error) {
    console.error("Failed to record reported drift set:", error);
  }
}

export async function clearDriftReported(sessionKey: string, path: string): Promise<void> {
  try {
    const store = await loadServedStore();
    if (!store.hasServedReported(sessionKey, path)) return;
    withStore(() => {
      store.clearServedReported(sessionKey, path);
    });
  } catch (error) {
    console.error("Failed to clear reported drift set:", error);
  }
}

export async function wipeServedState(sessionKey: string): Promise<void> {
  try {
    const store = await loadServedStore();
    store.wipeServed(sessionKey);
  } catch (error) {
    console.error("Failed to wipe served state:", error);
  }
}

function nearestSurvivingPosition(
  served: (string | null)[],
  surviving: Set<string>,
  from: number,
  direction: "below" | "above",
): number | undefined {
  if (direction === "below") {
    for (let q = from - 1; q >= 0; q--) {
      const hash = served[q];
      if (hash !== null && surviving.has(hash)) return q;
    }
    return undefined;
  }
  for (let q = from + 1; q < served.length; q++) {
    const hash = served[q];
    if (hash !== null && surviving.has(hash)) return q;
  }
  return undefined;
}

export function currentPositionOfDrifted(
  served: (string | null)[],
  currentPositions: Map<string, number>,
  surviving: Set<string>,
  servedIndex: number,
  delta: number,
): number {
  const below = nearestSurvivingPosition(served, surviving, servedIndex, "below");
  if (below !== undefined) return currentPositions.get(served[below]!)! + 1;
  const above = nearestSurvivingPosition(served, surviving, servedIndex, "above");
  if (above !== undefined) return currentPositions.get(served[above]!)! - 1;
  return servedIndex + delta;
}

export const DRIFT_NOTICE_HEADING = "[USER] drift:";

/**
 * WHY (#98, upstream CAND-9): the drift-notice episode identity is the drifted line's rebased
 * position in the CURRENT file — not its anchor string. An anchor is a spelling, not an
 * identity: one reported entry for a hash shared by two distinct lines silenced both
 * (duplicate-hash collapse), and a lease rotation renamed the mirror anchor of an
 * already-reported line, spuriously re-noticing it. The session's reported-set keeps storing
 * strings (schema unchanged); this base-62 encoding of the position, carrying the
 * `DRIFT_EPISODE_PREFIX` namespace so it can never equal a legacy bare-hash entry, is the KEY
 * VALUE.
 */
export function driftEpisodeKey(position: number): string {
  if (!Number.isInteger(position) || position < 0 || position >= HASH_SPACE) return "";
  let idx = position;
  let out = "";
  for (let j = 0; j < HASH_LEN; j++) {
    out = ALPH[idx % ALPH.length]! + out;
    idx = Math.floor(idx / ALPH.length);
  }
  return DRIFT_EPISODE_PREFIX + out;
}

export interface DriftRow extends ServedRow {
  content: string;
  drifted: boolean;
}

export interface ComputeDriftInput {
  served: (string | null)[];
  resultHashes: string[];
  resultLines: string[];
  range: ResolvedRange;
  reported: Set<string>;
  cap?: number;
  /** WHY (#68): parallel to `served`, whitespace-stripped form at serve time.
   * Absent/empty preserves legacy hash-equality (old DBs, unit callers). */
  servedCanons?: (string | null)[];
}

export interface DriftNoticeResult {
  text: string;
  rows: DriftRow[];
  total: number;
  allAlreadyReported: boolean;
}

type RotatedSurvivorCheck = (servedPos: number) => boolean;

/**
 * WHY (#68 hash-rotation vs content loss): probing + retired growth reassign
 * distinct hashes to identical duplicate lines across sequential edits, so a
 * served hash missing from the result set may still survive under a fresh hash.
 * Suppress those by consuming one matching canon outside the edited span;
 * report only true canon deficit. Whitespace-only reformats stay silent
 * (canon strips ASCII whitespace, ADR-0002). Absent/empty servedCanons keeps
 * legacy hash-equality.
 */
function buildRotatedSurvivorCheck(
  input: ComputeDriftInput,
  rangeFrom: number,
  rangeTo: number,
  delta: number,
): RotatedSurvivorCheck {
  const canons = input.servedCanons;
  if (!canons || !canons.some((c) => c !== null)) return () => false;
  const spanFrom = Math.max(0, rangeFrom);
  const spanTo = Math.max(spanFrom - 1, rangeTo + delta);
  const remaining = new Map<string, number>();
  for (let i = 0; i < input.resultLines.length; i++) {
    if (i >= spanFrom && i <= spanTo) continue;
    const c = canon(input.resultLines[i] ?? "");
    remaining.set(c, (remaining.get(c) ?? 0) + 1);
  }
  const take = (c: string): boolean => {
    const left = remaining.get(c) ?? 0;
    if (left <= 0) return false;
    remaining.set(c, left - 1);
    return true;
  };
  const currentPosOfHash = new Map<string, number>();
  for (let i = 0; i < input.resultHashes.length; i++) {
    currentPosOfHash.set(input.resultHashes[i]!, i);
  }
  for (let p = 0; p < input.served.length; p++) {
    const h = input.served[p];
    if (h === null || (p >= rangeFrom && p <= rangeTo)) continue;
    const currentPos = currentPosOfHash.get(h);
    if (currentPos === undefined) continue;
    take(canon(input.resultLines[currentPos] ?? ""));
  }
  return (servedPos) => {
    const c = canons[servedPos] ?? null;
    if (c === null) return false;
    return take(c);
  };
}

export function computeDrift(input: ComputeDriftInput): DriftNoticeResult | undefined {
  const { served, resultHashes, resultLines, range, reported, cap = SERVED_ECHO_CAP } = input;
  const resultHashSet = new Set(resultHashes);
  const currentPosOfHash = new Map<string, number>();
  for (let i = 0; i < resultHashes.length; i++) {
    currentPosOfHash.set(resultHashes[i]!, i);
  }
  const startPositions = servedPositionsOf(served, range.startHash);
  const endPositions = servedPositionsOf(served, range.endHash);
  let servedStartIdx: number;
  let servedEndIdx: number;
  if (startPositions.length === 1 && endPositions.length === 1) {
    servedStartIdx = startPositions[0]!;
    servedEndIdx = endPositions[0]!;
  } else {
    servedStartIdx = range.startLine - 1;
    servedEndIdx = range.endLine - 1;
  }
  const rangeFrom = Math.min(servedStartIdx, servedEndIdx);
  const rangeTo = Math.max(servedStartIdx, servedEndIdx);
  const isRotatedSurvivor = buildRotatedSurvivorCheck(input, rangeFrom, rangeTo, range.delta);
  let total = 0;
  let unshown = 0;
  let anyNotReported = false;
  const driftedPositions: number[] = [];
  for (let p = 0; p < served.length; p++) {
    const servedHash = served[p];
    if (servedHash === null) continue;
    if (p >= rangeFrom && p <= rangeTo) continue;
    if (resultHashSet.has(servedHash)) continue;
    if (isRotatedSurvivor(p)) continue;
    total++;
    const currentPos = currentPositionOfDrifted(
      served,
      currentPosOfHash,
      resultHashSet,
      p,
      range.delta,
    );
    if (!reported.has(driftEpisodeKey(currentPos))) anyNotReported = true;
    if (currentPos >= 0 && currentPos < resultHashes.length && currentPos < resultLines.length) {
      driftedPositions.push(currentPos);
    } else {
      unshown++;
    }
  }
  if (total === 0) return undefined;
  const countLabel = `${total} line(s)`;
  if (!anyNotReported) {
    return {
      text: `${DRIFT_NOTICE_HEADING} ${countLabel} changed outside the range (already reported) — re-read to refresh.`,
      rows: [],
      total,
      allAlreadyReported: true,
    };
  }
  const driftedSet = new Set(driftedPositions);
  const windowSet = new Set<number>();
  for (const pos of driftedPositions) {
    for (const w of [pos - 1, pos, pos + 1]) {
      if (w >= 0 && w < resultLines.length) windowSet.add(w);
    }
  }
  const windowPositions = [...windowSet].sort((a, b) => a - b);
  const shownPositions = windowPositions.slice(0, cap);
  unshown += windowPositions.length - shownPositions.length;
  const rows: DriftRow[] = shownPositions.map((position) => ({
    position,
    hash: resultHashes[position]!,
    content: resultLines[position]!,
    drifted: driftedSet.has(position),
  }));
  const rowsText = fmtServedRows(rows, resultLines);
  const moreText = unshown > 0 ? `\n${moreRowsHint(unshown, "re-read to see")}` : "";
  return {
    text: `${DRIFT_NOTICE_HEADING} ${countLabel} changed outside the range:\n${rowsText}${moreText}`,
    rows,
    total,
    allAlreadyReported: false,
  };
}

export interface DriftScan {
  text: string;
  /** The rows this notice showed; the edit commit leases them so they stay editable. */
  rows: ServedRow[];
}

export async function scanDrift(input: {
  sessionKey: string;
  served: (string | null)[];
  resultHashes: string[];
  resultLines: string[];
  range: ResolvedRange;
  path: string;
}): Promise<DriftScan | undefined> {
  const reported = await driftReported(input.sessionKey, input.path);
  const servedCanons = await loadServedCanons(input.sessionKey, input.path);
  const result = computeDrift({ ...input, reported, servedCanons });
  if (!result) return undefined;
  if (result.allAlreadyReported) return { text: result.text, rows: [] };
  const rows: ServedRow[] = result.rows.map((row) => ({ position: row.position, hash: row.hash }));
  await recordServed(input.sessionKey, input.path, rows, input.resultLines.length);
  await markDriftReported(
    input.sessionKey,
    input.path,
    result.rows.filter((row) => row.drifted).map((row) => driftEpisodeKey(row.position)),
  );
  return { text: result.text, rows };
}
