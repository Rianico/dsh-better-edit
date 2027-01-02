/**
 * Mutation — deep module owning the full file mutation lifecycle.
 *
 * Previously fragmented: tool-edit → edit-pipeline → engine.applyOne →
 * edit-response/diff/drift, and tool-batch-edit → engine.runFileEdits
 * (loop + unionRange + counters) → persistUndoAndWrite with a boolean flag.
 * Warnings, hadUtf8DecodeErrors, firstChangedLine, driftNotice were threaded
 * by mutation across 5 hops; bugs hid in wiring, not pure helpers.
 *
 * This seam owns: read → normalize → loadServed → applyOne* → stableRehash →
 * drift → persist → render. Tools become thin adapters: validate → delegate → return.
 */

import { format } from "node:util";
import type { FileIO } from "./fs-bridge.js";
import type { ToolExecution } from "@deepseek-ai/dsh-tools";
import type { SandboxExecutionPolicy } from "@deepseek-ai/dsh-sandbox";
import type { FsSandboxController } from "./sandbox.js";

import { formatError, formatWarning } from "./domain-errors.js";
import { canon } from "./hashline/hash-assign.js";
import type { LineEnding } from "./edit-diff.js";
import { recordServedTruncated, retireAnchors } from "./session-view.js";
import { abortIf, splitLines, visLines } from "./utils.js";
import { runFileEdits, isForeignTextRef } from "./mutation/engine.js";
import type { FileEditResult, PreparedItem } from "./mutation/engine.js";
import { saveUndo } from "./undo-edit.js";
import { restoreEndings } from "./edit-diff.js";
import { buildBatchResult } from "./edit-response.js";
import type { BatchSection } from "./edit-response.js";
import type { EditPresentation } from "./presentation-meta.js";
import { getEncodingState, prepareForSave } from "./file-encoding-state.js";
import type { EncodingMigration, FileEncodingState } from "./file-encoding-state.js";
import { resolveEncodingMigrationConsent } from "./encoding-consent.js";
import type { EncodingMigrationConsent } from "./encoding-consent.js";
import { loadConfig } from "./store-config.js";
import { emitPluginNotice } from "./notice-channel.js";

import { loadHashStore } from "./hash-store.js";
import { repairCutIntents } from "./cut-repair.js";
import { randomUUID } from "node:crypto";
import { relative } from "node:path";
import { execCwd } from "./workspace-context.js";
interface UndoWriteFile {
  absolutePath: string;
  displayPath: string;
  originalNormalized: string;
  bom: string;
  originalEnding: LineEnding;
  /**
   * The one terminator this write uses, resolved from the pre-image counts (#169). The forward
   * write and its `prepareForSave` both name it: the IO seam re-prepares against a memo that still
   * describes the old ending, so the override is what makes the rewrite reach disk.
   */
  effectiveEnding: LineEnding;
  /**
   * True when the pre-image spelled more than one terminator kind (#171). Carried to the undo pair
   * so the revert can say it cannot restore the mixture, instead of silently flattening it.
   */
  preImageMixed: boolean;
  originalHashes: string[];
  result: string;
}

interface PersistWriteOptions {
  io: FileIO;
  files: UndoWriteFile[];
  exec: ToolExecution;
  sandbox: FsSandboxController;
  sandboxPolicy: SandboxExecutionPolicy | undefined;
  signal?: AbortSignal;
  /** The editing session that owns this write's undo row: the row is keyed and read by it. */
  sessionKey: string;
  undoUnavailableMessage: (displayPath: string) => string;
  /**
   * The raw per-call consent from the `edit` payload (#209), or absent. Resolved here against the
   * config ladder, so every file in the batch converts (or refuses) under one answer.
   */
  allowEncodingMigration?: EncodingMigrationConsent;
}

/**
 * The codec one file's write abandoned (#191): the save seam's verdict, forwarded so the
 * undo can disclose it. Empty when no file in the batch migrated — the caller renders
 * nothing from this; the disclosure belongs to the undo that restores the content.
 */
export interface AppliedMigration {
  displayPath: string;
  migration: EncodingMigration;
}

export async function persistUndoAndWrite(opts: PersistWriteOptions): Promise<AppliedMigration[]> {
  const { io, files } = opts;
  const consent = resolveEncodingMigrationConsent(opts.allowEncodingMigration, loadConfig());
  const prepared: Array<{
    file: UndoWriteFile;
    textToWrite: string;
    migration?: EncodingMigration;
  }> = files.map((file) => {
    const recorded = getEncodingState(file.absolutePath);
    const state: FileEncodingState = recorded ?? {
      encoding: file.bom ? "utf8bom" : "utf8",
      hasBOM: file.bom !== "",
      lineEnding: file.originalEnding,
      version: undefined,
    };
    const prep = prepareForSave(file.result, state, {
      migrationConsent: consent,
      displayPath: file.displayPath,
      lineEnding: file.effectiveEnding,
    });
    return {
      file,
      textToWrite: prep.textToWrite,
      ...(prep.migration === undefined ? {} : { migration: prep.migration }),
    };
  });

  const appliedMigrations: AppliedMigration[] = [];
  for (const { file, migration } of prepared) {
    if (migration !== undefined) {
      appliedMigrations.push({ displayPath: file.displayPath, migration });
    }
  }

  const undos: Array<{
    file: UndoWriteFile;
    textToWrite: string;
    restore: () => Promise<void>;
  }> = [];
  for (const { file, textToWrite, migration } of prepared) {
    const undo = await saveUndo(
      file.absolutePath,
      {
        content: file.originalNormalized,
        bom: file.bom,
        originalEnding: file.originalEnding,
        hashes: file.originalHashes,
        resultContent: file.result,
        effectiveEnding: file.effectiveEnding,
        preImageMixed: file.preImageMixed,
        ...(migration === undefined ? {} : { migration }),
      },
      opts.sessionKey,
    );
    if (!undo.persisted) {
      for (const u of undos) {
        try {
          await u.restore();
        } catch (e) {
          console.error("Failed to restore undo entry after abort:", e);
        }
      }
      throw new Error(opts.undoUnavailableMessage(file.displayPath));
    }
    undos.push({ file, textToWrite, restore: undo.restore });
  }

  const written: typeof undos = [];
  try {
    for (const u of undos) {
      abortIf(opts.signal);
      await io.writeText(
        u.file.absolutePath,
        u.textToWrite,
        opts.signal,
        opts.exec,
        opts.sandboxPolicy,
        undefined,
        { lineEnding: u.file.effectiveEnding, migrationConsent: consent },
      );
      written.push(u);
    }
  } catch (error) {
    for (const w of written) {
      try {
        await io.writeText(
          w.file.absolutePath,
          w.file.bom + restoreEndings(w.file.originalNormalized, w.file.originalEnding),
          undefined,
          opts.exec,
          opts.sandboxPolicy,
          undefined,
          //
          { lineEnding: w.file.originalEnding },
        );
      } catch (e) {
        console.error("Failed to restore file after write failure:", e);
      }
      try {
        await w.restore();
      } catch (e) {
        console.error("Failed to restore undo entry after write failure:", e);
      }
    }
    for (const u of undos) {
      if (written.includes(u)) continue;
      try {
        await u.restore();
      } catch (e) {
        console.error("Failed to restore undo entry after write failure:", e);
      }
    }
    throw opts.sandbox.mapError(error, opts.sandboxPolicy);
  }

  return appliedMigrations;
}

/** The `commitFile` shape for one committed member, from its computed result. */
function commitFileFor(result: FileEditResult): UndoWriteFile {
  return {
    absolutePath: result.absolutePath,
    displayPath: result.displayPath,
    originalNormalized: result.originalNormalized,
    bom: result.bom,
    originalEnding: result.originalEnding,
    effectiveEnding: result.effectiveEnding,
    preImageMixed: result.preImageMixed,
    originalHashes: result.originalHashes,
    result: result.result,
  };
}

/**
 * Test hooks for the ordered cut commit (E3, #263): the crash-window test fails a
 * write between two renames through these, so the seam — not the production path — owns
 * the interleave. Production callers never pass hooks.
 */
export interface CutTransactionHooks {
  onBeforeFirstCutWrite?: () => Promise<void>;
  onCutBetweenWrites?: (writtenAbsolutePath: string) => Promise<void>;
}

/**
 * The foreign-source cut as one correlated transaction (E3, #263 — port of upstream
 * `runCutTransaction` by symbol: no `raw_pre` downstream; PRE is `bom`+`ending`+`content`).
 * ORDERED COMMIT: the target insert renames BEFORE any source retirement, so a crash in
 * the window duplicates the span (recoverable), never loses it. The member undo rows
 * (one shared `transaction_id`) plus ONE `cut_intent` row land before the first rename;
 * the intent drops after the last. A failed write reports failure — written members and
 * the open intent stay for the next live apply to converge (repair on the next live apply).
 */
export async function commitCutTransaction(opts: {
  io: FileIO;
  /** ORDERED members: the target insert first, then each retired source. */
  files: UndoWriteFile[];
  exec: ToolExecution;
  sandbox: FsSandboxController;
  sandboxPolicy: SandboxExecutionPolicy | undefined;
  signal?: AbortSignal;
  sessionKey: string;
  /** Absolute target path recorded in the `cut_intent` row. */
  intentTargetPath: string;
  undoUnavailableMessage: (displayPath: string) => string;
  allowEncodingMigration?: EncodingMigrationConsent;
  hooks?: CutTransactionHooks;
  transactionId?: string;
}): Promise<{ transactionId: string; appliedMigrations: AppliedMigration[] }> {
  const { io, files } = opts;
  if (files[0]?.absolutePath !== opts.intentTargetPath) {
    throw new Error(
      "commitCutTransaction: the target insert must sort first for the ordered-commit rename guarantee",
    );
  }
  const txnId = opts.transactionId ?? randomUUID();
  const consent = resolveEncodingMigrationConsent(opts.allowEncodingMigration, loadConfig());
  const prepared: Array<{
    file: UndoWriteFile;
    textToWrite: string;
    migration?: EncodingMigration;
  }> = files.map((file) => {
    const recorded = getEncodingState(file.absolutePath);
    const state: FileEncodingState = recorded ?? {
      encoding: file.bom ? "utf8bom" : "utf8",
      hasBOM: file.bom !== "",
      lineEnding: file.originalEnding,
      version: undefined,
    };
    const prep = prepareForSave(file.result, state, {
      migrationConsent: consent,
      displayPath: file.displayPath,
      lineEnding: file.effectiveEnding,
    });
    return {
      file,
      textToWrite: prep.textToWrite,
      ...(prep.migration === undefined ? {} : { migration: prep.migration }),
    };
  });

  const appliedMigrations: AppliedMigration[] = [];
  for (const { file, migration } of prepared) {
    if (migration !== undefined) {
      appliedMigrations.push({ displayPath: file.displayPath, migration });
    }
  }

  const restores: Array<() => Promise<void>> = [];
  for (const { file, migration } of prepared) {
    const undo = await saveUndo(
      file.absolutePath,
      {
        content: file.originalNormalized,
        bom: file.bom,
        originalEnding: file.originalEnding,
        hashes: file.originalHashes,
        resultContent: file.result,
        effectiveEnding: file.effectiveEnding,
        preImageMixed: file.preImageMixed,
        ...(migration === undefined ? {} : { migration }),
        transactionId: txnId,
      },
      opts.sessionKey,
    );
    if (!undo.persisted) {
      for (const restore of restores) {
        try {
          await restore();
        } catch (error) {
          console.error("Failed to restore undo entry after abort:", error);
        }
      }
      throw new Error(opts.undoUnavailableMessage(file.displayPath));
    }
    restores.push(undo.restore);
  }
  try {
    const store = await loadHashStore();
    store.writeCutIntent(txnId, opts.intentTargetPath, null);
  } catch (error) {
    for (const restore of restores) {
      try {
        await restore();
      } catch (restoreError) {
        console.error("Failed to restore undo entry after abort:", restoreError);
      }
    }
    throw error;
  }

  try {
    await opts.hooks?.onBeforeFirstCutWrite?.();
    for (const { file, textToWrite } of prepared) {
      abortIf(opts.signal);
      await io.writeText(
        file.absolutePath,
        textToWrite,
        opts.signal,
        opts.exec,
        opts.sandboxPolicy,
        undefined,
        { lineEnding: file.effectiveEnding, migrationConsent: consent },
      );
      await opts.hooks?.onCutBetweenWrites?.(file.absolutePath);
    }
  } catch (error) {
    throw opts.sandbox.mapError(error, opts.sandboxPolicy);
  }

  try {
    const store = await loadHashStore();
    store.deleteCutIntent(txnId);
  } catch (error) {
    emitPluginNotice(format("Failed to clear the cut intent after commit:", error));
  }

  return { transactionId: txnId, appliedMigrations };
}
/** The canonical `edit` value: the model-facing text plus the replayable card source. */
export interface EditExecutionResult {
  text: string;
  presentation: EditPresentation;
}

/**
 * Deep seam: execute the full mutation lifecycle.
 *
 * Owns: runFileEdits → branch (single/multi × noop/applied) → commit →
 * buildBatchResult → recordServedTruncated → return the canonical edit value.
 *
 * The tool layer (adapter) only validates and delegates; all
 * lifecycle branching concentrates here (locality). One interface serves N
 * call sites (leverage). Deleting this module would scatter the lifecycle
 * across every tool — it concentrates (deep).
 */
export async function execute(opts: {
  io: FileIO;
  items: PreparedItem[];
  sessionKey: string;
  signal?: AbortSignal;
  exec: ToolExecution;
  sandbox: FsSandboxController;
  sandboxPolicy: SandboxExecutionPolicy | undefined;
  /**
   * Preview only (#145): the run reads, validates and renders, and commits nothing — no byte write,
   * no undo row, no anchor retirement, and no serve/lease for rows that were never written.
   */
  dryRun?: boolean;
  /** Per-call encoding-migration consent from the payload (#209); absent means the config decides. */
  allowEncodingMigration?: EncodingMigrationConsent;
}): Promise<EditExecutionResult> {
  const { io, items, sessionKey, signal, exec, sandbox, sandboxPolicy, dryRun = false } = opts;
  if (!dryRun) await repairCutIntents({ io, exec, sandbox, sandboxPolicy, signal });
  const presentationCwd = execCwd(exec);

  const fileResult = await runFileEdits(io, items, { signal, sessionKey, dryRun });

  const cutGroups = new Map<string, PreparedItem[]>();
  for (const item of items) {
    if (item.textRef?.mode !== "cut") continue;
    if (!isForeignTextRef(item, fileResult.absolutePath)) continue;
    const sourcePath = item.textRefAbsolutePath!;
    const group = cutGroups.get(sourcePath);
    if (group) group.push(item);
    else cutGroups.set(sourcePath, [item]);
  }
  const sourceResults: FileEditResult[] = [];
  for (const sourcePath of [...cutGroups.keys()].sort()) {
    const cuts = cutGroups.get(sourcePath)!;
    const sourceDisplay = cuts[0]!.textRef!.file ?? cuts[0]!.file;
    sourceResults.push(
      await runFileEdits(
        io,
        cuts.map((cut) => ({
          index: cut.index,
          file: sourceDisplay,
          absolutePath: sourcePath,
          anchor_from: cut.textRef!.anchor_from,
          anchor_to: cut.textRef!.anchor_to,
          replace_with: "",
          ...(cut.mode !== undefined ? { mode: cut.mode } : {}),
        })),
        { signal, sessionKey, dryRun },
      ),
    );
  }

  const toSectionFor = (result: FileEditResult): BatchSection => ({
    path: result.displayPath,
    presentationPath: relative(presentationCwd, result.absolutePath),
    absolutePath: result.absolutePath,
    originalNormalized: result.originalNormalized,
    result: result.result,
    originalLines: visLines(result.originalNormalized),
    resultLines: visLines(result.result),
    originalHashes: result.originalHashes,
    resultHashes: result.resultHashes,
    warnings: result.warnings,
    driftNotice: result.driftNotice,
    driftServedRows: result.driftServedRows,
    appliedCount: result.appliedCount,
    noopCount: result.noopCount,
    totalAddedLines: result.totalAddedLines,
    totalRemovedLines: result.totalRemovedLines,
    ...(result.served === undefined ? {} : { served: result.served }),
  });

  const toSection = (): BatchSection => toSectionFor(fileResult);

  const serveNotRecordedNotice =
    "WARNING: the edit applied and stands \u2014 nothing was rolled back \u2014 but the edited rows " +
    "were NOT recorded as served. The diff's `HASH\u2502` rows above are NOT usable anchors and no " +
    "edit can be based on them. Re-read the file before the next edit.";
  const withServeNotice = (text: string, serveLanded: boolean): string =>
    serveLanded ? text : `${text}\n\n${serveNotRecordedNotice}`;

  const retireFreedAnchors = async (result: FileEditResult): Promise<void> => {
    if (result.newlyRetired.length === 0) return;
    try {
      await retireAnchors(sessionKey, result.absolutePath, result.newlyRetired);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      emitPluginNotice(format("Failed to retire freed anchors after the edit landed:", error));
      result.warnings.push(
        "WARNING: the edit applied and stands — nothing was rolled back — but the anchors it " +
          `freed could not be retired for this session (${detail}). The next use of a freed anchor ` +
          "will reject as stale; re-read the file to refresh.",
      );
    }
  };

  const recordIfNeeded = async (
    result: FileEditResult,
    built: ReturnType<typeof buildBatchResult>,
  ): Promise<boolean> => {
    const entry = built.details.servedByPath?.find(
      (candidate) => candidate.path === result.displayPath,
    );
    if (entry && entry.servedRows.length > 0) {
      // Ref: docs/absorption-plan.md — lease the committed diff rows and drift rows; active leases past the horizon refresh.
      const leaseRows = [...entry.diffServedRows, ...entry.driftServedRows];
      return recordServedTruncated(
        sessionKey,
        result.absolutePath,
        entry.servedRows,
        splitLines(result.result).length,
        result.range.startLine - 1,
        splitLines(result.result).map((l) => canon(l)),
        {
          content: result.result,
          hashes: result.resultHashes,
          leaseRows,
          refreshRemaining: true,
          ...(result.appliedCount > 0 ? { retireHashes: result.newlyRetired } : {}),
        },
      );
    }
    if (result.appliedCount > 0 && result.newlyRetired.length > 0) {
      await retireFreedAnchors(result);
    }
    return true;
  };

  const publishServe = async (built: ReturnType<typeof buildBatchResult>): Promise<boolean> =>
    dryRun ? true : recordIfNeeded(fileResult, built);
  const pushAppliedWriteNotices = (
    result: FileEditResult,
    migrations: AppliedMigration[],
  ): void => {
    if (result.eolRewriteWarning !== undefined) {
      result.warnings.push(result.eolRewriteWarning);
    }
    for (const { displayPath, migration } of migrations) {
      result.warnings.push(
        formatWarning("W_ENCODING_MIGRATED", { path: displayPath, ...migration }),
      );
    }
  };
  if (sourceResults.length > 0) {
    const members = [fileResult, ...sourceResults];
    const sections = members.map((result) => toSectionFor(result));
    if (!dryRun) {
      const { appliedMigrations } = await commitCutTransaction({
        io,
        files: members.map((result) => commitFileFor(result)),
        exec,
        sandbox,
        sandboxPolicy,
        signal,
        sessionKey,
        intentTargetPath: fileResult.absolutePath,
        undoUnavailableMessage: (displayPath) =>
          formatError("E_UNDO_UNAVAILABLE", { path: displayPath, batch: true }),
        ...(opts.allowEncodingMigration === undefined
          ? {}
          : { allowEncodingMigration: opts.allowEncodingMigration }),
      });
      for (const result of members) pushAppliedWriteNotices(result, appliedMigrations);
    }
    const cutBuilt = buildBatchResult(sections, dryRun);
    const cutServeLanded = dryRun
      ? true
      : (await Promise.all(members.map((result) => recordIfNeeded(result, cutBuilt)))).every(
          Boolean,
        );
    return {
      text: withServeNotice(cutBuilt.content[0]!.text, cutServeLanded),
      presentation: cutBuilt.details.presentation,
    };
  }

  const isSingleCall = items.length === 1 && fileResult.appliedCount + fileResult.noopCount === 1;

  if (isSingleCall) {
    if (fileResult.appliedCount === 0) {
      const built = buildBatchResult([toSection()], dryRun);
      const serveLanded = await publishServe(built);
      return {
        text: withServeNotice(built.content[0]!.text, serveLanded),
        presentation: built.details.presentation,
      };
    }
    if (!dryRun) {
      const migrations = await persistUndoAndWrite({
        io,
        files: [commitFileFor(fileResult)],
        exec,
        sandbox,
        sandboxPolicy,
        signal,
        sessionKey,
        ...(opts.allowEncodingMigration === undefined
          ? {}
          : { allowEncodingMigration: opts.allowEncodingMigration }),
        undoUnavailableMessage: (displayPath) =>
          formatError("E_UNDO_UNAVAILABLE", { path: displayPath }),
      });
      pushAppliedWriteNotices(fileResult, migrations);
    }

    const built = buildBatchResult([toSection()], dryRun);
    const serveLanded = await publishServe(built);
    return {
      text: withServeNotice(built.content[0]!.text, serveLanded),
      presentation: built.details.presentation,
    };
  }

  if (fileResult.appliedCount === 0 && fileResult.noopCount > 0) {
  } else if (fileResult.appliedCount > 0) {
    if (!dryRun) {
      const migrations = await persistUndoAndWrite({
        io,
        files: [commitFileFor(fileResult)],
        exec,
        sandbox,
        sandboxPolicy,
        signal,
        sessionKey,
        ...(opts.allowEncodingMigration === undefined
          ? {}
          : { allowEncodingMigration: opts.allowEncodingMigration }),
        undoUnavailableMessage: (displayPath) =>
          formatError("E_UNDO_UNAVAILABLE", { path: displayPath, batch: true }),
      });
      pushAppliedWriteNotices(fileResult, migrations);
    }
  }

  const built = buildBatchResult([toSection()], dryRun);
  const serveLanded = await publishServe(built);
  return {
    text: withServeNotice(built.content[0]!.text, serveLanded),
    presentation: built.details.presentation,
  };
}
