/**
 * The read-only lease source: one construction of "where does this served anchor's line live now".
 *
 * Both the edit path and the read path resolve anchors through this module, so a read and an edit
 * can never disagree about which line an anchor names. Nothing here writes: it never re-stamps a
 * lease and never retires one.
 *
 * Imports stay low-level on purpose — store types, the snapshot-epoch predicate, and the lease
 * source type only. The session key and the store handle are supplied by the caller, so this module
 * never reaches the session/store seam on its own (proved by the arch import test).
 * @module dsh-better-edit/lease-source
 */

import { emitPluginNotice } from "./notice-channel.js";
import { isExpiredActiveLease } from "./lease-expiry.js";
import { isCurrentSnapshotEpoch } from "./snapshot-store/epoch.js";
import type { HashStore, InternalHashStore } from "./hash-store.js";
import type { LeaseIdentityView, LeaseSpanSource } from "./hashline/served-evidence.js";

/** The `makeDomainStore` object behind the narrowed `HashStore` view. */
function internalStore(store: HashStore): InternalHashStore {
  // SAFETY: `loadHashStore` returns the domain store object implementing the internal seams read here.
  return store as unknown as InternalHashStore;
}

const IDENTITY_DEGRADE_REPORT_CAP = 256;
const identityDegradeReported = new Map<string, true>();

/** The single report owner for the identity-read degrade: one warn per `absolutePath`. */
function reportIdentityDegrade(absolutePath: string, cause: unknown): void {
  try {
    if (identityDegradeReported.has(absolutePath)) return;
    if (identityDegradeReported.size >= IDENTITY_DEGRADE_REPORT_CAP) {
      const oldest = identityDegradeReported.keys().next();
      if (oldest.done !== true) identityDegradeReported.delete(oldest.value);
    }
    identityDegradeReported.set(absolutePath, true);
    emitPluginNotice(
      `dsh-better-edit: line-identity read failed for ${absolutePath} (${String(cause)}) — ` +
        `anchor resolution proceeds under the unconditional position check.`,
    );
  } catch {
    // HACK: observability only — a broken diagnostic sink must never fail the caller.
  }
}

/**
 * The `line_id` -> line-number map for one buffer, or undefined when the store read throws.
 * `undefined` means "no source": the unconditional position check keeps guarding the edit, never a
 * weaker check. The throw is reported once per file (KEEL K-1) — the fail-open stays, the silence
 * goes. `positionsByIdentity` itself writes nothing.
 */
export function identityPositions(
  store: HashStore,
  absolutePath: string,
  content: string,
): Map<number, number> | undefined {
  try {
    return internalStore(store).positionsByIdentity(absolutePath, content);
  } catch (cause) {
    reportIdentityDegrade(absolutePath, cause);
    return undefined;
  }
}

type LeaseRecord = NonNullable<ReturnType<InternalHashStore["leaseFor"]>>;

function leaseIdentityView(lease: LeaseRecord): LeaseIdentityView {
  return {
    lineId: lease.lineId,
    servedLineNumber: lease.lineNumber,
    servedSnapshotHash: lease.snapshotHash,
    retiredAt: lease.retiredAt,
  };
}

function leaseResolves(lease: LeaseRecord, nowMs: number): boolean {
  if (isExpiredActiveLease(lease, nowMs)) return false;
  return isCurrentSnapshotEpoch(lease.snapshotHash);
}

/** The lease lookups over an already-resolved identity map. Nothing here writes. */
export function leaseSourceFrom(
  store: HashStore,
  sessionKey: string,
  absolutePath: string,
  positions: Map<number, number>,
  now: () => number = Date.now,
): LeaseSpanSource {
  const internal = internalStore(store);
  return {
    leaseFor: (anchor) => {
      const lease = internal.leaseFor(sessionKey, absolutePath, anchor);
      if (lease === undefined) return undefined;
      if (!leaseResolves(lease, now())) return undefined;
      return leaseIdentityView(lease);
    },
    leaseForMany: (anchors) => {
      const views = new Map<string, LeaseIdentityView>();
      if (anchors.length === 0) return views;
      const nowMs = now();
      for (const [anchor, lease] of internal.leaseForMany(sessionKey, absolutePath, anchors)) {
        if (!leaseResolves(lease, nowMs)) continue;
        views.set(anchor, leaseIdentityView(lease));
      }
      return views;
    },
    rebasedLineOf: (lineId) => positions.get(lineId),
    anchorHomes: (anchor) => internal.leaseHomes(sessionKey, absolutePath, anchor),
  };
}

/**
 * The read-only lease-identity source for one buffer, or undefined when it cannot be built.
 *
 * Leases come from `served_leases`; the `line_id` -> current-line map comes from the store's
 * `positionsByIdentity` over the buffer the caller is resolving against. Nothing is written.
 *
 * For a buffer that is not a committed snapshot — batch item k > 0 — the caller passes the map it
 * already advanced (`leaseSourceFrom` + `spliceWorkingBufferIds`) rather than re-deriving it here.
 */
export function makeLeaseSource(
  store: HashStore,
  sessionKey: string,
  absolutePath: string,
  content: string,
  now: () => number = Date.now,
): LeaseSpanSource | undefined {
  const positions = identityPositions(store, absolutePath, content);
  if (positions === undefined) return undefined;
  return leaseSourceFrom(store, sessionKey, absolutePath, positions, now);
}
