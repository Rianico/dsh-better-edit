/**
 * The shared undo member-restore pipeline: given one undo row and its
 * validated current bytes, rehash (with promote-on-exhaustion), diff, rewrite
 * at the member's effective ending, adopt the snapshot, and re-serve. Both
 * undo orchestrations — the single-file tool body and the correlated cut
 * transaction — delegate here; their finalizers and message assembly stay
 * with the callers.
 * @module dsh-better-edit/undo-restore
 */

import type { ToolExecution } from "@deepseek-ai/dsh-tools";
import type { SandboxExecutionPolicy } from "@deepseek-ai/dsh-sandbox";
import { toLF, stripBOM, genDiffFromLines } from "./edit-diff.js";
import { visLines, splitLines } from "./utils.js";
import { DomainError } from "./domain-errors.js";
import { loadHashStore, withStore, type InternalHashStore } from "./hash-store.js";
import {
  MAX_HASH_LINES,
  canon,
  contentChecksum,
  isPromotableAnchorSpaceExhaustion,
} from "./hashline/hash-assign.js";
import { lineHashes } from "./hashline/hash.js";
import { changedRange } from "./hashline/anchor-pipeline.js";
import { anchorWordOrNull, anchorWordSetOf } from "./snapshot-lineage.js";
import type { UndoEntry } from "./undo-edit.js";
import {
  loadAnchorReservations,
  loadServedStore,
  recordServedTruncated,
  retireAnchorsInStore,
  unretireAnchorsInStore,
} from "./session-view.js";
import type { FileIO } from "./fs-bridge.js";
import type { FsSandboxController } from "./sandbox.js";
import { getEncodingState, prepareForSave } from "./file-encoding-state.js";
import { resolveEncodingMigrationConsent } from "./encoding-consent.js";
import { loadConfig } from "./store-config.js";

/**
 * Anchor-space exhaustion guard mirrored from the edit path (`retryLineHashesWithPromotion` in
 * src/mutation/engine.ts): clear this (session, path)'s retired anchors once to promote hash space
 * and retry; a retry that still exhausts is a typed hard capacity refusal, never a raw probe error.
 * The exhaustion test itself is shared (`isPromotableAnchorSpaceExhaustion`) — see its docblock
 * for why promotion's question is narrower than "is this exhaustion".
 */
async function hashWithAnchorSpacePromotion(
  fn: () => Promise<string[]>,
  onPromote: () => Promise<void> | void,
): Promise<string[]> {
  try {
    return await fn();
  } catch (error) {
    if (!isPromotableAnchorSpaceExhaustion(error)) throw error;
    await onPromote();
    try {
      return await fn();
    } catch (retryError) {
      if (isPromotableAnchorSpaceExhaustion(retryError))
        throw new DomainError("E_LARGE_FILE", { limitKind: "hash-space", limit: MAX_HASH_LINES });
      throw retryError;
    }
  }
}

/**
 * The anchor delta one undo writes to the store. `revivedByUndo` is every restored anchor a prior
 * undo retired, in first-occurrence order and deduped; `retiredByUndo` is every current anchor the
 * restore does not bring back, in order with duplicates kept. Membership rides the packed anchor
 * words instead of a `Set<string>` of the restored anchors; a spelling with no word falls back to
 * string identity. Ref: docs/absorption-plan.md 2026-12-30 Phase 2
 */
export function undoAnchorDelta(
  currentHashes: readonly string[],
  restoredHashes: readonly string[],
  retiredHashes: ReadonlySet<string>,
): { revivedByUndo: string[]; retiredByUndo: string[] } {
  const restoredWords = anchorWordSetOf(restoredHashes);
  const revivedByUndo: string[] = [];
  const revivedWords = new Set<number>();
  let malformedRevived: Set<string> | null = null;
  for (const hash of restoredHashes) {
    if (!retiredHashes.has(hash)) continue;
    const word = anchorWordOrNull(hash);
    if (word === null) {
      const seen = (malformedRevived ??= new Set<string>());
      if (seen.has(hash)) continue;
      seen.add(hash);
    } else {
      if (revivedWords.has(word)) continue;
      revivedWords.add(word);
    }
    revivedByUndo.push(hash);
  }
  let malformedRestored: Set<string> | null = null;
  const retiredByUndo: string[] = [];
  for (const hash of currentHashes) {
    const word = anchorWordOrNull(hash);
    if (word !== null) {
      if (!restoredWords.has(word)) retiredByUndo.push(hash);
      continue;
    }
    malformedRestored ??= new Set(
      restoredHashes.filter((restored) => anchorWordOrNull(restored) === null),
    );
    if (!malformedRestored.has(hash)) retiredByUndo.push(hash);
  }
  return { revivedByUndo, retiredByUndo };
}

/**
 * One validated undo member: the undo row plus the raw bytes its freshness
 * was checked against and the paths its restore reports under. Members
 * restore at their own effective ending.
 */
export interface UndoRestoreMember extends UndoEntry {
  absolutePath: string;
  displayPath: string;
  currentRaw: string;
}

/**
 * The per-member report a restore collects: the revert diff, the
 * added/removed counts for the caller's message, and whether serving landed.
 */
export interface UndoRestoreReport {
  diff: string;
  linesAddedByEdit: number;
  linesRemovedByEdit: number;
  serveLanded: boolean;
}

/**
 * Best-effort promotion clear (ADR-0020 R2): a served-store fault or a
 * card-cache fault never fails the undo; the caller falls through to its
 * in-memory reservation update either way.
 */
async function clearRetiredAnchorsBestEffort(
  sessionKey: string,
  absolutePath: string,
): Promise<void> {
  try {
    const store = await loadServedStore();
    store.clearRetiredAnchors(sessionKey, absolutePath);
    try {
      store.clearCards(sessionKey, absolutePath);
    } catch {
      return;
    }
  } catch {
    return;
  }
}

/**
 * Restore one validated member: rehash, rewrite at its effective ending,
 * adopt the snapshot, and re-serve. `finalizeInStore` runs inside the same
 * store unit after the snapshot upsert and anchor retirement — the
 * single-file path deletes its undo pair there; the correlated path leaves
 * transaction cleanup to its orchestrator after every member lands.
 */
export async function restoreUndoMember(args: {
  io: FileIO;
  exec: ToolExecution;
  sandbox: FsSandboxController;
  sandboxPolicy: SandboxExecutionPolicy | undefined;
  signal: AbortSignal | undefined;
  sessionKey: string;
  member: UndoRestoreMember;
  finalizeInStore?: (store: InternalHashStore) => void;
}): Promise<UndoRestoreReport> {
  const { io, exec, sandbox, sandboxPolicy, signal, sessionKey, member, finalizeInStore } = args;
  const { absolutePath, displayPath } = member;
  const effectiveEnding = member.effectiveEnding ?? member.originalEnding;
  const { text: currentStripped } = stripBOM(member.currentRaw);
  const currentNormalized = toLF(currentStripped);
  const reservations = await loadAnchorReservations(sessionKey, absolutePath);
  let reservedHashes = new Set(reservations.reservedHashes);
  let retiredHashes = new Set(reservations.retiredHashes);
  const promoteRetiredForAnchorSpace = async (): Promise<void> => {
    await clearRetiredAnchorsBestEffort(sessionKey, absolutePath);
    const served = new Set([...reservedHashes].filter((h) => !retiredHashes.has(h)));
    retiredHashes = new Set();
    reservedHashes = served;
  };
  const currentHashes = await hashWithAnchorSpacePromotion(
    () =>
      lineHashes(
        currentNormalized,
        absolutePath,
        undefined,
        undefined,
        false,
        reservedHashes,
        retiredHashes,
      ),
    promoteRetiredForAnchorSpace,
  );
  const restoredHashes = await hashWithAnchorSpacePromotion(
    () =>
      lineHashes(
        member.content,
        absolutePath,
        { content: member.content, hashes: member.hashes },
        undefined,
        false,
        new Set([...reservedHashes, ...currentHashes]),
        retiredHashes,
      ),
    promoteRetiredForAnchorSpace,
  );
  const remainingUndoCounts = new Map<string, number>();
  const restoredLines = visLines(member.content);
  const currentLines = visLines(currentNormalized);
  for (const line of restoredLines) {
    remainingUndoCounts.set(line, (remainingUndoCounts.get(line) ?? 0) + 1);
  }
  let linesAddedByEdit = 0;
  for (const line of currentLines) {
    const remaining = remainingUndoCounts.get(line) ?? 0;
    if (remaining > 0) remainingUndoCounts.set(line, remaining - 1);
    else linesAddedByEdit++;
  }
  let linesRemovedByEdit = 0;
  for (const remaining of remainingUndoCounts.values()) linesRemovedByEdit += remaining;
  const undoDiffResult = genDiffFromLines({
    oldContent: currentNormalized,
    newContent: member.content,
    oldLines: currentLines,
    newLines: restoredLines,
    contextLines: 1,
    newContentHashes: restoredHashes,
    oldContentHashes: currentHashes,
  });
  const undoDenseRows: typeof undoDiffResult.servedRows = restoredHashes.map((hash, position) => ({
    position,
    hash,
  }));
  const restoredRange = changedRange(currentNormalized, member.content);
  const { revivedByUndo, retiredByUndo } = undoAnchorDelta(
    currentHashes,
    restoredHashes,
    retiredHashes,
  );
  const recorded = getEncodingState(absolutePath) ?? {
    encoding: member.bom ? "utf8bom" : "utf8",
    hasBOM: member.bom !== "",
    lineEnding: member.originalEnding,
    version: undefined,
  };
  const prepared = prepareForSave(member.content, recorded, {
    migrationConsent: resolveEncodingMigrationConsent(undefined, loadConfig()),
    displayPath,
    lineEnding: effectiveEnding,
  });
  try {
    await io.writeText(absolutePath, prepared.textToWrite, signal, exec, sandboxPolicy, undefined, {
      lineEnding: effectiveEnding,
    });
  } catch (error) {
    throw sandbox.mapError(error, sandboxPolicy);
  }
  const store = (await loadHashStore()) as InternalHashStore;
  try {
    withStore(() => {
      store.upsertSnapshot(
        absolutePath,
        contentChecksum(member.content),
        splitLines(member.content).length,
        restoredHashes,
        member.content,
      );
      retireAnchorsInStore(store, sessionKey, absolutePath, retiredByUndo);
      unretireAnchorsInStore(store, sessionKey, absolutePath, revivedByUndo);
      finalizeInStore?.(store);
    });
  } catch (error) {
    console.error("Failed to record the undo restore in the hash store:", error);
    throw new DomainError("E_UNDO_NOT_RECORDED", { path: displayPath });
  }
  let serveLanded = true;
  if (undoDenseRows.length > 0) {
    // Ref: docs/absorption-plan.md — mirror stays dense; leases take the restored diff rows (plus horizon refresh).
    serveLanded = await recordServedTruncated(
      sessionKey,
      absolutePath,
      undoDenseRows,
      splitLines(member.content).length,
      restoredRange?.firstChangedLine ?? undoDiffResult.firstChangedLine ?? 0,
      splitLines(member.content).map((l) => canon(l)),
      {
        content: member.content,
        hashes: restoredHashes,
        leaseRows: undoDiffResult.servedRows,
        refreshRemaining: true,
      },
    );
  }
  return {
    diff: undoDiffResult.diff,
    linesAddedByEdit,
    linesRemovedByEdit,
    serveLanded,
  };
}
