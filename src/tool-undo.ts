/**
 * The dsh `undo_last_edit` tool: reverts the last hashline edit on a file,
 * only when the file still matches the stored post-edit content — a later external write is
 * refused, not overwritten, and the stored entry is kept.
 * @module dsh-better-edit/tool-undo
 */

import { defineTool, type ToolExecution } from "@deepseek-ai/dsh-tools";
import type { SandboxExecutionPolicy } from "@deepseek-ai/dsh-sandbox";
import { toLF, stripBOM, genDiffFromLines, restoreEndings } from "./edit-diff.js";
import { visLines, splitLines, codeOf, errCode } from "./utils.js";
import { DomainError, formatError } from "./domain-errors.js";
import { assertUndoRequest } from "./contract.js";
import { normalizeRequest as normReq } from "./contract.js";
import {
  loadHashStore,
  withStore,
  type CutTransactionMember,
  type InternalHashStore,
} from "./hash-store.js";
import {
  MAX_HASH_LINES,
  canon,
  contentChecksum,
  isPromotableAnchorSpaceExhaustion,
} from "./hashline/hash-assign.js";
import { lineHashes } from "./hashline/hash.js";
import { changedRange } from "./hashline/anchor-pipeline.js";
import { anchorWordOrNull, anchorWordSetOf } from "./snapshot-lineage.js";
import { getUndo, type UndoEntry } from "./undo-edit.js";
import {
  loadAnchorReservations,
  loadServedStore,
  recordServedTruncated,
  retireAnchorsInStore,
  unretireAnchorsInStore,
} from "./session-view.js";
import { UNDO_DESCRIPTION } from "./prompts.js";
import type { FileIO } from "./fs-bridge.js";
import { execCwd, execSessionKey } from "./workspace-context.js";
import type { FsSandboxController, FsEscalationArgs } from "./sandbox.js";
import { withWorkspace } from "./workspace-context.js";
import { encodingHintAtVersion, getEncodingState, prepareForSave } from "./file-encoding-state.js";
import { resolveEncodingMigrationConsent } from "./encoding-consent.js";
import { loadConfig } from "./store-config.js";
import { endingName } from "./eol-config.js";
import { capDiffBody } from "./edit-response.js";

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
 * One validated member of a cut transaction: the undo row plus the raw bytes its
 * freshness was checked against. Members restore in path order, each at its own
 * effective ending; the revert never splits the pair.
 */
interface CorrelatedUndoMember extends UndoEntry {
  absolutePath: string;
  displayPath: string;
  currentRaw: string;
}

/**
 * The per-member report a correlated restore collects: the revert diff, the
 * added/removed counts for the combined message, and whether serving landed.
 */
interface CorrelatedMemberReport {
  diff: string;
  linesAddedByEdit: number;
  linesRemovedByEdit: number;
  serveLanded: boolean;
}

/**
 * Restore one validated cut member: rehash, rewrite at its own effective ending,
 * adopt the snapshot, and re-serve. Mirrors the single-file restore step for step.
 */
async function restoreCorrelatedMember(args: {
  io: FileIO;
  exec: ToolExecution;
  sandbox: FsSandboxController;
  sandboxPolicy: SandboxExecutionPolicy | undefined;
  signal: AbortSignal | undefined;
  sessionKey: string;
  member: CorrelatedUndoMember;
}): Promise<CorrelatedMemberReport> {
  const { io, exec, sandbox, sandboxPolicy, signal, sessionKey, member } = args;
  const { absolutePath, displayPath } = member;
  const effectiveEnding = member.effectiveEnding ?? member.originalEnding;
  const { text: currentStripped } = stripBOM(member.currentRaw);
  const currentNormalized = toLF(currentStripped);
  const reservations = await loadAnchorReservations(sessionKey, absolutePath);
  let reservedHashes = new Set(reservations.reservedHashes);
  let retiredHashes = new Set(reservations.retiredHashes);
  const promoteRetiredForAnchorSpace = async (): Promise<void> => {
    try {
      const store = await loadServedStore();
      store.clearRetiredAnchors(sessionKey, absolutePath);
      try {
        store.clearCards(sessionKey, absolutePath);
      } catch {
        // HACK: card state is a cache; the retry proceeds without it
      }
    } catch {
      // HACK: a store fault must not fail the undo — the in-memory reservation state carries on (ADR-0020 R2)
    }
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

/**
 * Correlated undo for one cut transaction: every member sharing the transaction id
 * restores at its own effective ending, or nothing is written. An open intent refuses
 * the single-file revert; a defeated completion keeps rows and intent for repair.
 */
async function restoreCorrelatedUndoTransaction(args: {
  io: FileIO;
  exec: ToolExecution;
  sandbox: FsSandboxController;
  sandboxPolicy: SandboxExecutionPolicy | undefined;
  signal: AbortSignal | undefined;
  sessionKey: string;
  requestedPath: string;
  requestedAbsolutePath: string;
  txnId: string;
}): Promise<string> {
  const {
    io,
    exec,
    sandbox,
    sandboxPolicy,
    signal,
    sessionKey,
    requestedPath,
    requestedAbsolutePath,
    txnId,
  } = args;
  const store = await loadHashStore();
  let intentOpen = false;
  try {
    intentOpen = store.listCutIntents().some((intent) => intent.txnId === txnId);
  } catch (error) {
    console.error("Failed to read the cut intent for undo:", error);
    return formatError("E_UNDO_UNAVAILABLE", { path: requestedPath });
  }
  if (intentOpen) {
    return formatError("E_UNDO_TRANSACTION_OPEN", { path: requestedPath });
  }
  let rows: CutTransactionMember[];
  try {
    rows = store.getUndoTransaction(txnId);
  } catch (error) {
    console.error("Failed to load the cut transaction for undo:", error);
    return `No undo history for ${requestedPath}. There is no previous edit to revert.`;
  }
  if (rows.length < 2) {
    return formatError("E_UNDO_STALE", { path: requestedPath, reason: "incomplete" });
  }
  const foreign = rows.filter((row) => row.sessionId !== sessionKey);
  if (foreign.length > 0) {
    const [firstForeign] = foreign;
    return formatError("E_UNDO_STALE", {
      path: firstForeign === undefined ? requestedPath : firstForeign.path,
      reason: "modified",
    });
  }
  const members: CorrelatedUndoMember[] = [];
  for (const row of rows) {
    const originalEnding =
      row.ending === "\r\n" || row.ending === "\n" || row.ending === "\r" ? row.ending : undefined;
    if (originalEnding === undefined) {
      return formatError("E_UNDO_STALE", { path: row.path, reason: "modified" });
    }
    const resolvedEnding =
      row.effectiveEnding === "\r\n" || row.effectiveEnding === "\n" || row.effectiveEnding === "\r"
        ? row.effectiveEnding
        : undefined;
    const migration =
      typeof row.migratedFrom === "string" && typeof row.migratedFromBOM === "number"
        ? { encoding: row.migratedFrom, hasBOM: row.migratedFromBOM === 1 }
        : undefined;
    members.push({
      absolutePath: row.path,
      displayPath: row.path === requestedAbsolutePath ? requestedPath : row.path,
      currentRaw: "",
      content: row.content,
      bom: row.bom,
      originalEnding,
      effectiveEnding: resolvedEnding ?? originalEnding,
      preImageMixed: row.preImageMixed === 1,
      ...(migration === undefined ? {} : { migration }),
      hashes: row.hashes,
      resultContent: row.resultContent,
      transactionId: txnId,
    });
  }
  if (!members.some((member) => member.absolutePath === requestedAbsolutePath)) {
    return `No undo history for ${requestedPath}. There is no previous edit to revert.`;
  }
  for (const member of members) {
    let currentRaw: string;
    try {
      const currentVersion = await io.statVersion(member.absolutePath, signal);
      const encodingHint = encodingHintAtVersion(member.absolutePath, currentVersion);
      currentRaw = await io.readText(member.absolutePath, signal, encodingHint);
    } catch (error) {
      if (
        codeOf(error) === "E_NOT_FOUND" ||
        errCode(error) === "ENOENT" ||
        errCode(error) === "FS_NOT_FOUND"
      ) {
        return formatError("E_UNDO_STALE", { path: member.displayPath, reason: "deleted" });
      }
      throw error;
    }
    const memberEnding = member.effectiveEnding ?? member.originalEnding;
    const expectedResult = restoreEndings(member.resultContent, memberEnding);
    const matchesMigratedTarget =
      member.migration !== undefined && stripBOM(currentRaw).text === expectedResult;
    if (currentRaw !== member.bom + expectedResult && !matchesMigratedTarget) {
      return formatError("E_UNDO_STALE", { path: member.displayPath, reason: "modified" });
    }
    member.currentRaw = currentRaw;
  }
  try {
    store.writeCutIntent(txnId, requestedAbsolutePath, "revert");
  } catch (error) {
    console.error("Failed to record the revert intent for the cut transaction:", error);
    return formatError("E_UNDO_UNAVAILABLE", { path: requestedPath });
  }
  const shared = { io, exec, sandbox, sandboxPolicy, signal, sessionKey };
  const landed = new Map<string, CorrelatedMemberReport>();
  const failed: CorrelatedUndoMember[] = [];
  for (const member of members) {
    try {
      landed.set(member.absolutePath, await restoreCorrelatedMember({ ...shared, member }));
    } catch {
      failed.push(member);
    }
  }
  let defeated: CorrelatedUndoMember | undefined;
  for (const member of failed) {
    try {
      landed.set(member.absolutePath, await restoreCorrelatedMember({ ...shared, member }));
    } catch {
      defeated ??= member;
    }
  }
  if (defeated !== undefined) {
    return formatError("E_UNDO_REVERT_FAILED", {
      path: defeated.displayPath,
      landed: landed.size > 0,
    });
  }
  const names = members.map((member) => member.displayPath).join(", ");
  try {
    store.deleteUndoTransaction(txnId, sessionKey);
    store.deleteCutIntent(txnId);
  } catch (error) {
    console.error("Failed to clear the cut transaction after undo:", error);
    throw new DomainError("E_UNDO_NOT_RECORDED", { path: names, transaction: true });
  }
  const parts: string[] = [`Undone last edit on ${names}.`];
  for (const member of members) {
    const report = landed.get(member.absolutePath);
    if (report === undefined) continue;
    if (report.linesAddedByEdit > 0 || report.linesRemovedByEdit > 0) {
      parts.push(
        `${member.displayPath}: Removed ${report.linesAddedByEdit} line(s) that were added and restored ${report.linesRemovedByEdit} line(s) that were removed.`,
      );
    }
    if (member.preImageMixed) {
      parts.push(
        `${member.displayPath}: Restored at ${endingName(member.effectiveEnding ?? member.originalEnding)}; the pre-edit mixture is not restored.`,
      );
    }
    if (member.migration !== undefined) {
      parts.push(
        member.migration.hasBOM
          ? `${member.displayPath}: Restored as UTF-8; the pre-edit ${member.migration.encoding} encoding and its BOM are not restored.`
          : `${member.displayPath}: Restored as UTF-8; the pre-edit ${member.migration.encoding} encoding is not restored.`,
      );
    }
  }
  const serveLanded = members.every(
    (member) => landed.get(member.absolutePath)?.serveLanded !== false,
  );
  parts.push(
    serveLanded
      ? "Files reverted to previous state. The post-edit diff rows carry the restored files\u2019 original anchors for follow-up edits."
      : "Files reverted to previous state. WARNING: the restored files\u2019 original anchors were NOT recorded as served — the diff rows below are NOT usable anchors and no edit can be based on them. Re-read the files before editing them.",
  );
  const diffs = members
    .map(
      (member) => `--- ${member.displayPath} ---\n${landed.get(member.absolutePath)?.diff ?? ""}`,
    )
    .join("\n\n");
  const capped = capDiffBody(diffs);
  const tail = capped.hint === undefined ? capped.content : `${capped.content}\n\n${capped.hint}`;
  return [parts.join("\n"), "", "Diff of the revert:", "", tail].join("\n");
}
/**
 * Register the `undo_last_edit` tool on the calling agent's scope.
 * @param _rootCtx - host context.
 * @param agentCtx - the agent's scoped context (own scope layer).
 * @param io - the filesystem bridge.
 * @returns the exact disposer that unregisters the tool.
 */
export function buildUndoTool(io: FileIO, sandbox: FsSandboxController) {
  return defineTool({
    name: "undo_last_edit",
    description: UNDO_DESCRIPTION,
    parameters: {
      path: {
        type: "string",
        required: true,
        description: "Path to the file to undo",
      },
      ...(sandbox.escalationModes.length > 0 ? sandbox.schemaFields() : {}),
    },
    output: {
      schema: { type: "string" },
      render: (_args, value) => [{ type: "text", text: value }],
    },
    async execute(args, exec) {
      return withWorkspace(execCwd(exec), async () => {
        const cwd = execCwd(exec);
        const sessionKey = execSessionKey(exec);
        const signal = exec.signal;

        const canonical = normReq(args);
        assertUndoRequest(canonical);
        const path = canonical.path;
        const absolutePath = await io.resolve(path, cwd, signal);
        const sandboxPolicy = await sandbox.resolvePolicy(
          "undo_last_edit",
          // SAFETY: canonical validated by assertUndoRequest; shape is compatible with FsEscalationArgs (path + optional sandbox fields) — narrowing for sandbox.resolvePolicy
          canonical as unknown as FsEscalationArgs,
          exec,
        );

        const undo = await getUndo(absolutePath, sessionKey);
        if (!undo) {
          return `No undo history for ${path}. There is no previous edit to revert.`;
        }
        if (undo.transactionId !== undefined) {
          return restoreCorrelatedUndoTransaction({
            io,
            exec,
            sandbox,
            sandboxPolicy,
            signal,
            sessionKey,
            requestedPath: path,
            requestedAbsolutePath: absolutePath,
            txnId: undo.transactionId,
          });
        }
        const effectiveEnding = undo.effectiveEnding ?? undo.originalEnding;

        let currentRaw: string;
        try {
          const currentVersion = await io.statVersion(absolutePath, signal);
          const encodingHint = encodingHintAtVersion(absolutePath, currentVersion);
          currentRaw = await io.readText(absolutePath, signal, encodingHint);
        } catch (error) {
          if (
            codeOf(error) === "E_NOT_FOUND" ||
            errCode(error) === "ENOENT" ||
            errCode(error) === "FS_NOT_FOUND"
          ) {
            return formatError("E_UNDO_STALE", { path, reason: "deleted" });
          }
          throw error;
        }
        const expectedResult = restoreEndings(undo.resultContent, effectiveEnding);
        const matchesMigratedTarget =
          undo.migration !== undefined && stripBOM(currentRaw).text === expectedResult;
        if (currentRaw !== undo.bom + expectedResult && !matchesMigratedTarget) {
          return formatError("E_UNDO_STALE", { path, reason: "modified" });
        }

        const { text: currentStripped } = stripBOM(currentRaw);
        const currentNormalized = toLF(currentStripped);
        const reservations = await loadAnchorReservations(sessionKey, absolutePath);
        let reservedHashes = new Set(reservations.reservedHashes);
        let retiredHashes = new Set(reservations.retiredHashes);
        const promoteRetiredForAnchorSpace = async (): Promise<void> => {
          try {
            const store = await loadServedStore();
            store.clearRetiredAnchors(sessionKey, absolutePath);
            try {
              store.clearCards(sessionKey, absolutePath);
            } catch {
              // HACK: card state is a cache; the retry proceeds without it
            }
          } catch {
            // HACK: a store fault must not fail the undo — the in-memory reservation state carries on (ADR-0020 R2)
          }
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
              undo.content,
              absolutePath,
              { content: undo.content, hashes: undo.hashes },
              undefined,
              false,
              new Set([...reservedHashes, ...currentHashes]),
              retiredHashes,
            ),
          promoteRetiredForAnchorSpace,
        );
        const remainingUndoCounts = new Map<string, number>();
        const restoredLines = visLines(undo.content);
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
          newContent: undo.content,
          oldLines: currentLines,
          newLines: restoredLines,
          contextLines: 1,
          newContentHashes: restoredHashes,
          oldContentHashes: currentHashes,
        });
        const undoDiff = undoDiffResult.diff;
        const undoDenseRows: typeof undoDiffResult.servedRows = [];
        for (let i = 0; i < restoredHashes.length; i++) {
          undoDenseRows.push({ position: i, hash: restoredHashes[i]! });
        }
        const restoredRange = changedRange(currentNormalized, undo.content);
        const { revivedByUndo, retiredByUndo } = undoAnchorDelta(
          currentHashes,
          restoredHashes,
          retiredHashes,
        );
        const recorded = getEncodingState(absolutePath) ?? {
          encoding: undo.bom ? "utf8bom" : "utf8",
          hasBOM: undo.bom !== "",
          lineEnding: undo.originalEnding,
          version: undefined,
        };
        const prepared = prepareForSave(undo.content, recorded, {
          migrationConsent: resolveEncodingMigrationConsent(undefined, loadConfig()),
          displayPath: path,
          lineEnding: effectiveEnding,
        });

        try {
          await io.writeText(
            absolutePath,
            prepared.textToWrite,
            signal,
            exec,
            sandboxPolicy,
            undefined,
            {
              lineEnding: effectiveEnding,
            },
          );
        } catch (error) {
          throw sandbox.mapError(error, sandboxPolicy);
        }

        // SAFETY: loadHashStore returns the InternalHashStore
        const store = (await loadHashStore()) as InternalHashStore;
        try {
          withStore(() => {
            store.upsertSnapshot(
              absolutePath,
              contentChecksum(undo.content),
              splitLines(undo.content).length,
              restoredHashes,
              undo.content,
            );
            retireAnchorsInStore(store, sessionKey, absolutePath, retiredByUndo);
            unretireAnchorsInStore(store, sessionKey, absolutePath, revivedByUndo);
            store.deleteUndoPair(absolutePath, sessionKey);
          });
        } catch (error) {
          console.error("Failed to record the undo restore in the hash store:", error);
          throw new DomainError("E_UNDO_NOT_RECORDED", { path });
        }

        const parts: string[] = [`Undone last edit on ${path}.`];
        if (linesAddedByEdit > 0 || linesRemovedByEdit > 0) {
          parts.push(
            `Removed ${linesAddedByEdit} line(s) that were added and restored ${linesRemovedByEdit} line(s) that were removed.`,
          );
        }
        if (undo.preImageMixed) {
          parts.push(
            `Restored at ${endingName(effectiveEnding)}; the pre-edit mixture is not restored.`,
          );
        }
        if (undo.migration !== undefined) {
          parts.push(
            undo.migration.hasBOM
              ? `Restored as UTF-8; the pre-edit ${undo.migration.encoding} encoding and its BOM are not restored.`
              : `Restored as UTF-8; the pre-edit ${undo.migration.encoding} encoding is not restored.`,
          );
        }
        let serveLanded = true;
        if (undoDenseRows.length > 0) {
          // Ref: docs/absorption-plan.md — mirror stays dense; leases take the restored diff rows (plus horizon refresh).
          serveLanded = await recordServedTruncated(
            sessionKey,
            absolutePath,
            undoDenseRows,
            splitLines(undo.content).length,
            restoredRange?.firstChangedLine ?? undoDiffResult.firstChangedLine ?? 0,
            splitLines(undo.content).map((l) => canon(l)),
            {
              content: undo.content,
              hashes: restoredHashes,
              leaseRows: undoDiffResult.servedRows,
              refreshRemaining: true,
            },
          );
        }

        parts.push(
          serveLanded
            ? "File reverted to previous state. The post-edit diff rows carry the restored file\u2019s original anchors for follow-up edits."
            : "File reverted to previous state. WARNING: the restored file\u2019s original anchors were NOT recorded as served — the diff rows below are NOT usable anchors and no edit can be based on them. Re-read the file before editing it.",
        );

        const capped = capDiffBody(undoDiff);
        const undoTail =
          capped.hint === undefined ? capped.content : `${capped.content}\n\n${capped.hint}`;
        return [parts.join("\n"), "", "Diff of the revert:", "", undoTail].join("\n");
      });
    },
  });
}
