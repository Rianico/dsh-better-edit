/**
 * The dsh `undo_last_edit` tool: reverts the last hashline edit on a file,
 * only when the file still matches the stored post-edit content — a later external write is
 * refused, not overwritten, and the stored entry is kept.
 * @module dsh-better-edit/tool-undo
 */

import { defineTool, type ToolExecution } from "@deepseek-ai/dsh-tools";
import type { SandboxExecutionPolicy } from "@deepseek-ai/dsh-sandbox";
import { stripBOM, restoreEndings } from "./edit-diff.js";
import { codeOf, errCode } from "./utils.js";
import { DomainError, formatError } from "./domain-errors.js";
import { assertUndoRequest } from "./contract.js";
import { normalizeRequest } from "./contract.js";
import { loadHashStore, type CutTransactionMember } from "./hash-store.js";
import { getUndo, type UndoEntry } from "./undo-edit.js";
import { UNDO_DESCRIPTION } from "./prompts.js";
import type { FileIO } from "./fs-bridge.js";
import { execCwd, execSessionKey } from "./workspace-context.js";
import type { FsSandboxController, FsEscalationArgs } from "./sandbox.js";
import { withWorkspace } from "./workspace-context.js";
import { encodingHintAtVersion } from "./file-encoding-state.js";
import { endingName } from "./eol-config.js";
import { capDiffBody } from "./edit-response.js";
import { restoreUndoMember, type UndoRestoreReport } from "./undo-restore.js";

export { undoAnchorDelta } from "./undo-restore.js";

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
  const landed = new Map<string, UndoRestoreReport>();
  const failed: CorrelatedUndoMember[] = [];
  for (const member of members) {
    try {
      landed.set(member.absolutePath, await restoreUndoMember({ ...shared, member }));
    } catch {
      failed.push(member);
    }
  }
  let defeated: CorrelatedUndoMember | undefined;
  for (const member of failed) {
    try {
      landed.set(member.absolutePath, await restoreUndoMember({ ...shared, member }));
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

        const canonical = normalizeRequest(args);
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

        const report = await restoreUndoMember({
          io,
          exec,
          sandbox,
          sandboxPolicy,
          signal,
          sessionKey,
          member: { ...undo, absolutePath, displayPath: path, currentRaw },
          finalizeInStore: (store) => store.deleteUndoPair(absolutePath, sessionKey),
        });

        const parts: string[] = [`Undone last edit on ${path}.`];
        if (report.linesAddedByEdit > 0 || report.linesRemovedByEdit > 0) {
          parts.push(
            `Removed ${report.linesAddedByEdit} line(s) that were added and restored ${report.linesRemovedByEdit} line(s) that were removed.`,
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
        parts.push(
          report.serveLanded
            ? "File reverted to previous state. The post-edit diff rows carry the restored file’s original anchors for follow-up edits."
            : "File reverted to previous state. WARNING: the restored file’s original anchors were NOT recorded as served — the diff rows below are NOT usable anchors and no edit can be based on them. Re-read the file before editing it.",
        );

        const capped = capDiffBody(report.diff);
        const undoTail =
          capped.hint === undefined ? capped.content : `${capped.content}\n\n${capped.hint}`;
        return [parts.join("\n"), "", "Diff of the revert:", "", undoTail].join("\n");
      });
    },
  });
}
