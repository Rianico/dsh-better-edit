import type { ServedRow } from "./hashline/anchor-pipeline.js";
import { genDiff, genDiffFromLines } from "./edit-diff.js";
import { formatWarning } from "./domain-errors.js";
import { truncateHead, formatSize } from "./file-view.js";
import { clipLine } from "./utils.js";
import { buildEditPresentation } from "./presentation-meta.js";
import type { DiffHunk, EditPresentation } from "./presentation-meta.js";

export type EditDetails = {
  diff: string;
  /** Bare `E_*` code for the primary error signal, if any (no `[TO MODEL]` prefix). Structured counterpart to message-string codes. */
  errCode?: string;
  /** Disambiguator for `E_UNSERVED_RANGE`: boundary miss vs interior hole. */
  unservedKind?: "boundary" | "interior";
  firstChangedLine?: number;
  snapshotId?: string;
  classification?: "noop";
  metrics?: RMetrics;
  servedRows?: ServedRow[];
  servedByPath?: Array<{
    path: string;
    servedRows: ServedRow[];
    diffServedRows: ServedRow[];
    driftServedRows: ServedRow[];
  }>;
  warnings?: string[];
  driftNotice?: string;
  /** A dry run: the diff is hypothetical and no anchor was served. */
  dryRun?: boolean;
  /** The replayable card source: one hunk per edited file, empty for an all-noop batch. */
  presentation: EditPresentation;
};
type TResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
  details: EditDetails;
};

export type RMetrics = {
  edits_attempted: number;
  edits_noop: number;
  warnings: number;
  classification: "applied" | "noop";
  changed_lines?: { first: number; last: number };
  added_lines?: number;
  removed_lines?: number;
};

export type RMeta = {
  editsAttempted: number;
  noopEditsCount: number;
  firstChangedLine?: number;
  lastChangedLine?: number;
  addedLines: number;
  removedLines: number;
};

type NEditEntry = {
  loc: string;
  currentContent: string;
};

export interface NoopInput {
  path: string;
  noopEdit: NEditEntry | undefined;
  snapshotId?: string;
  editMeta: RMeta;
  warnings: string[] | undefined;
  driftNotice?: string;
  dryRun?: boolean;
}

export function buildMetrics(args: {
  classification: "applied" | "noop";
  editsAttempted: number;
  noopEditsCount: number;
  warningsCount: number;
  firstChangedLine?: number;
  lastChangedLine?: number;
  addedLines?: number;
  removedLines?: number;
}): RMetrics {
  const metrics: RMetrics = {
    edits_attempted: args.editsAttempted,
    edits_noop: args.noopEditsCount,
    warnings: args.warningsCount,
    classification: args.classification,
  };
  if (
    args.classification === "applied" &&
    args.firstChangedLine !== undefined &&
    args.lastChangedLine !== undefined
  ) {
    metrics.changed_lines = {
      first: args.firstChangedLine,
      last: args.lastChangedLine,
    };
  }
  if (args.addedLines !== undefined) metrics.added_lines = args.addedLines;
  if (args.removedLines !== undefined) metrics.removed_lines = args.removedLines;
  return metrics;
}

export interface FinalizeInput {
  diff: string;
  warnings?: string[];
  driftNotice?: string;
}

export function finalizeResult(input: FinalizeInput): string {
  const base = input.diff + warnBlock(input.warnings);
  return base;
}

/** The `EditDetails` fields `finalizeToolResult` reads; the card source is not one of them. */
export type FinalizeToolResultInput = Pick<
  EditDetails,
  "diff" | "warnings" | "driftNotice" | "servedRows"
>;

export function finalizeToolResult(details: FinalizeToolResultInput): {
  content: Array<{ type: "text"; text: string }>;
  servedRows: ServedRow[] | undefined;
} {
  const text = finalizeResult({
    diff: details.diff,
    warnings: details.warnings,
    driftNotice: details.driftNotice,
  });
  return { content: [{ type: "text", text }], servedRows: details.servedRows };
}

function warnBlock(warnings: string[] | undefined): string {
  return warnings?.length ? `\n\n${warnings.join("\n")}` : "";
}

const DIFF_CARD_MAX_LINES = 400;
const DIFF_CARD_MAX_BYTES = 80 * 1024;

/**
 * Cap one model-facing diff body: the edit card and the undo revert both render rows the model
 * reads, so both answer to the same budget. The hint names the truncation, never a shell remedy.
 */
export function capDiffBody(diff: string): { content: string; hint: string | undefined } {
  const truncation = truncateHead(diff, {
    maxLines: DIFF_CARD_MAX_LINES,
    maxBytes: DIFF_CARD_MAX_BYTES,
  });
  if (!truncation.truncated) return { content: truncation.content, hint: undefined };
  const hint = truncation.firstLineExceedsLimit
    ? `[Diff truncated: first line exceeds ${formatSize(truncation.maxBytes)} — use read to inspect file]`
    : `[Diff truncated: showing ${truncation.outputLines}/${truncation.totalLines} lines (${formatSize(truncation.outputBytes)}/${formatSize(truncation.totalBytes)}) — re-read file to see full content]`;
  return { content: truncation.content, hint };
}
function formatDiffCard(diff: string): string {
  if (!diff || diff.trim().length === 0) return "";
  const { content, hint } = capDiffBody(diff);
  const fenced = `\n\n\`\`\`diff\n${content}\n\`\`\``;
  return hint === undefined ? fenced : `${fenced}\n\n${hint}`;
}

export function buildNoop(input: NoopInput): TResult {
  const { path, noopEdit, snapshotId, editMeta, warnings, driftNotice } = input;

  const noopDetailsText = noopEdit
    ? `Edit for ${noopEdit.loc} is identical to current content:\n  ${noopEdit.loc}: ${clipLine(noopEdit.currentContent)}`
    : "The edit produced identical content.";
  const text = `No changes made to ${path}\nClassification: noop\n${noopDetailsText}${warnBlock(warnings)}`;

  const metrics = buildMetrics({
    classification: "noop",
    editsAttempted: editMeta.editsAttempted,
    noopEditsCount: editMeta.noopEditsCount,
    warningsCount: warnings?.length ?? 0,
  });

  return {
    content: [{ type: "text", text }],
    details: {
      diff: "",
      firstChangedLine: undefined,
      snapshotId,
      classification: "noop" as const,
      metrics,
      ...(warnings !== undefined && warnings.length > 0 ? { warnings } : {}),
      ...(driftNotice === undefined ? {} : { driftNotice }),
      presentation: buildEditPresentation([], {
        dryRun: input.dryRun === true,
        warnings: warnings ?? [],
      }),
    },
  };
}

export type BatchSection = {
  path: string;
  /** Workspace-relative form for the card; `path` stays the model-facing name in the text diff. */
  presentationPath?: string;
  /** Absolute form for the card's link target, when the caller resolved one. */
  absolutePath?: string;
  originalNormalized: string;
  result: string;
  originalHashes: string[];
  resultHashes: string[];
  warnings: string[] | undefined;
  driftNotice: string | undefined;
  /** Rows the drift notice showed this edit, leased alongside the diff rows. */
  driftServedRows?: readonly ServedRow[];
  appliedCount: number;
  noopCount: number;
  totalAddedLines: number;
  totalRemovedLines: number;
  served?: readonly (string | null)[];
  originalLines?: readonly string[];
  resultLines?: readonly string[];
};

export type BatchDetails = EditDetails;

export function buildBatchResult(sections: BatchSection[], dryRun = false): TResult {
  const totalEdits = sections.reduce((n, s) => n + s.appliedCount + s.noopCount, 0);
  const appliedFiles = sections.filter((s) => s.appliedCount > 0);
  const appliedTotal = appliedFiles.reduce((n, s) => n + s.appliedCount, 0);
  const noopTotal = sections.reduce((n, s) => n + s.noopCount, 0);
  const addedLines = sections.reduce((n, s) => n + s.totalAddedLines, 0);
  const removedLines = sections.reduce((n, s) => n + s.totalRemovedLines, 0);
  const allNoop = appliedTotal === 0;
  const diffBySection = new Map<BatchSection, ReturnType<typeof genDiff>>();
  const disclosureBySection = new Map<BatchSection, string>();
  for (const s of appliedFiles) {
    const diffResult =
      s.originalLines !== undefined && s.resultLines !== undefined
        ? genDiffFromLines({
            oldContent: s.originalNormalized,
            newContent: s.result,
            oldLines: s.originalLines,
            newLines: s.resultLines,
            contextLines: 1,
            newContentHashes: s.resultHashes,
            oldContentHashes: s.originalHashes,
            served: s.served,
            dryRun,
          })
        : genDiff(
            s.originalNormalized,
            s.result,
            1,
            s.resultHashes,
            s.originalHashes,
            s.served,
            dryRun,
          );
    diffBySection.set(s, diffResult);
    const unserved = diffResult.unservedRemovedLines;
    if (unserved.length > 0) {
      disclosureBySection.set(
        s,
        formatWarning("W_UNSERVED_INTERIOR", {
          unservedLines: unserved,
          replacedLineCount: diffResult.removedLineCount,
        }),
      );
    }
  }
  const warnings = sections.flatMap((s) => {
    const disclosure = disclosureBySection.get(s);
    return [...(s.warnings ?? []), ...(disclosure === undefined ? [] : [disclosure])];
  });
  const notices = sections
    .map((s) => s.driftNotice)
    .filter((d): d is string => d !== undefined && d.length > 0);
  const driftNotice = notices.length > 0 ? notices.join("\n\n") : undefined;
  const presentationDiffs: DiffHunk[] = appliedFiles.map((s) => {
    const diffResult = diffBySection.get(s)!;
    return {
      path: s.presentationPath ?? s.path,
      absolutePath: s.absolutePath ?? s.presentationPath ?? s.path,
      oldText: s.originalNormalized,
      newText: s.result,
      rows: diffResult.rows,
      added: s.totalAddedLines,
      removed: s.totalRemovedLines,
    };
  });

  if (allNoop) {
    const text = dryRun
      ? `[DRY RUN] No changes would be made. All ${totalEdits} edit(s) in the batch would produce identical content.\nClassification: noop${warnBlock(warnings)}`
      : `No changes made. All ${totalEdits} edit(s) in the batch produced identical content.\nClassification: noop${warnBlock(warnings)}`;
    return {
      content: [{ type: "text", text }],
      details: {
        diff: "",
        classification: "noop" as const,
        metrics: buildMetrics({
          classification: "noop",
          editsAttempted: totalEdits,
          noopEditsCount: noopTotal,
          warningsCount: warnings.length,
        }),
        ...(warnings.length > 0 ? { warnings } : {}),
        ...(dryRun ? { dryRun: true, servedRows: [], servedByPath: [] } : {}),
        ...(driftNotice === undefined ? {} : { driftNotice }),
        presentation: buildEditPresentation([], { dryRun, warnings }),
      },
    };
  }

  const servedByPath: NonNullable<EditDetails["servedByPath"]> = [];
  const diffParts: string[] = [];
  for (const s of appliedFiles) {
    const diffResult = diffBySection.get(s)!;
    diffParts.push(`--- ${s.path} ---\n${diffResult.diff}`);
    const denseRows: typeof diffResult.servedRows = [];
    for (let i = 0; i < s.resultHashes.length; i++) {
      denseRows.push({ position: i, hash: s.resultHashes[i]! });
    }
    if (!dryRun && denseRows.length > 0) {
      servedByPath.push({
        path: s.path,
        servedRows: denseRows,
        diffServedRows: diffResult.servedRows,
        driftServedRows: [...(s.driftServedRows ?? [])],
      });
    }
  }
  const diff = diffParts.join("\n\n");

  const countsChanged = addedLines > 0 || removedLines > 0;
  const lineSummary = countsChanged
    ? ` Added ${addedLines} line(s), removed ${removedLines} line(s).`
    : "";
  const dryLineSummary = countsChanged
    ? ` Would add ${addedLines} line(s), remove ${removedLines} line(s).`
    : "";
  const summary = dryRun
    ? `[DRY RUN] Validated ${appliedFiles.length} file(s) — ${appliedTotal} of ${totalEdits} edit(s) would be applied${noopTotal > 0 ? ` (${noopTotal} noop)` : ""}.${dryLineSummary}`
    : `Successfully edited ${appliedFiles.length} file(s) — ${appliedTotal} of ${totalEdits} edit(s) applied${noopTotal > 0 ? ` (${noopTotal} noop)` : ""}.${lineSummary}`;
  const baseText = `${summary}${warnBlock(warnings)}`;
  const diffSection = formatDiffCard(diff);
  const text = `${baseText}${diffSection}`;

  return {
    content: [{ type: "text", text }],
    details: {
      diff,
      metrics: buildMetrics({
        classification: "applied",
        editsAttempted: totalEdits,
        noopEditsCount: noopTotal,
        warningsCount: warnings.length,
        addedLines,
        removedLines,
      }),
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(dryRun ? { dryRun: true } : {}),
      servedRows: servedByPath.flatMap((e) => e.servedRows),
      servedByPath,
      ...(driftNotice === undefined ? {} : { driftNotice }),
      presentation: buildEditPresentation(presentationDiffs, { dryRun, warnings }),
    },
  };
}
