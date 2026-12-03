/**
 * @internal — private to Mutation seam. Do not import from outside src/mutation.
 * The edit-sequence engine private to Mutation:
 * apply-one-edit against in-memory content with served verification and the
 * multi-edit sequencer that drives a whole file's item list against evolving
 * content, the noop-loop guard, and the persist-undo → write → restore
 * Transaction (persist-undo → write → restore) is owned by Mutation, not this engine.
 *
 * The model-facing contract lives here: every batch rejection — the noop-loop guard's included —
 * routes through the one assembler in `./batch-rejection.ts`, which records the rows it shows
 * (ADR-0043) before it throws. E_UNDO_UNAVAILABLE is owned elsewhere.
 */

import type { FileIO } from "../fs-bridge.js";
import { loadHashStore, type HashStore, type InternalHashStore } from "../hash-store.js";
import type { LineEnding } from "../edit-diff.js";
import {
  changedTerminatorCount,
  endingName,
  resolveEffectiveEolFromCounts,
  terminatorKindsUsed,
} from "../eol-config.js";
import { normFromText } from "../file-view.js";
import { isCurrentSnapshotEpoch } from "../snapshot-store/epoch.js";
import { scanDrift, loadServed, loadServedCanons, loadRetiredAnchors } from "../session-view.js";
import { applyEdit, resEdit, type HEdit, type NEdit } from "../hashline/anchor-pipeline.js";
import type { LeaseSpanSource } from "../hashline/served-evidence.js";
import { lineHashes } from "../hashline/hash.js";
import {
  isPromotableAnchorSpaceExhaustion,
  MAX_HASH_LINES,
  SERVED_MAX_LINES,
} from "../hashline/hash-assign.js";
import { buildBareServedAnchorHint, buildNeverServedEditHint } from "../hashline/served-guard.js";
import { encodingHintAtVersion } from "../file-encoding-state.js";
import { loadConfig } from "../store-config.js";
import type { SpanMode } from "../span-mode.js";
import { throwBatchRejection, type BatchFailure } from "./batch-rejection.js";

function promotionWarning(retiredSize: number, servedLen: number): string {
  return `Anchor space exhausted (retired ${retiredSize} + served ${servedLen} of ${MAX_HASH_LINES}); promotion cleared retired — re-read recommended, stale-anchor checks degraded until next full read.`;
}

async function clearRetiredForPromotion(
  sessionKey: string | undefined,
  absolutePath: string,
): Promise<string | undefined> {
  let store: ServedPersistence;
  try {
    const { loadServedStore } = await import("../hash-store.js");
    store = await loadServedStore();
    store.clearRetiredAnchors(sessionKey ?? "", absolutePath);
  } catch (error) {
    return (
      `promotion could not clear retired anchors for ${absolutePath} ` +
      `(${error instanceof Error ? error.message : String(error)}); ` +
      "stale-anchor checks stay degraded until the next full read."
    );
  }
  try {
    store.clearCards(sessionKey ?? "", absolutePath);
    return undefined;
  } catch (error) {
    return (
      `promotion could not clear the reported cards for ${absolutePath} ` +
      `(${error instanceof Error ? error.message : String(error)}); ` +
      "the next read may still compare against the pre-promotion range."
    );
  }
}

async function retryLineHashesWithPromotion(
  sessionKey: string | undefined,
  absolutePath: string,
  retired: ReadonlySet<string> | undefined,
  served: readonly (string | null)[] | undefined,
  warnings: string[],
  fn: (reserved: Set<string>, retired: Set<string>) => Promise<string[]>,
): Promise<string[]> {
  const clearWarning = await clearRetiredForPromotion(sessionKey, absolutePath);
  if (clearWarning !== undefined) warnings.push(clearWarning);
  const servedLen = served?.filter((h): h is string => h !== null).length ?? 0;
  warnings.push(promotionWarning(retired?.size ?? 0, servedLen));
  const recomputed = new Set<string>(
    (served?.filter((h): h is string => h !== null) ?? []) as string[],
  );
  try {
    return await fn(recomputed, new Set<string>());
  } catch (e2: unknown) {
    if (isPromotableAnchorSpaceExhaustion(e2))
      throw new DomainError("E_LARGE_FILE", { limitKind: "hash-space", limit: MAX_HASH_LINES });
    throw e2;
  }
}
import { AnchorMismatchError } from "../hashline/anchor-pipeline.js";
import {
  ServedRejectionError,
  buildRangeEcho,
  fmtServedRows,
} from "../hashline/served-evidence.js";
import type { ResolvedRange } from "../hashline/served-evidence.js";
import type { ServedRow } from "../hashline/anchor-pipeline.js";
import { DomainError, FRESH_READ_HEADING, formatWarning } from "../domain-errors.js";
import type { ErrorPayloadMap } from "../domain-errors.js";
import type { EditMode, EditPlacement } from "../contract.js";
import type { ServedPersistence } from "../hash-store.js";
import { clearNoopLoop, noopPayloadKey, trackNoopPayload } from "../noop-guard.js";
import { NOOP_LOOP_THRESHOLD } from "../constants.js";
import { abortIf, errCode, splitLines } from "../utils.js";

export interface PreparedItem {
  index: number;
  file: string;
  absolutePath: string;
  anchor_from: string;
  anchor_to: string;
  replace_with: string;
  /**
  /**
   * Span copy/cut (E2 same-file copy; E3 foreign source): the referenced served span, resolved
   * in-turn against the live buffer (same file) or read from the named file's served view
   * (foreign `file`), and submitted as this item's replacement through the text path's
   * verification. A same-file `mode: "cut"` refuses before any write; a foreign `cut` also
   * deletes the span from its file under the ordered cut transaction (Mutation seam).
   */
  textRef?: { anchor_from: string; anchor_to: string; file?: string; mode: "copy" | "cut" };
  /** Resolved serving file for `textRef.file`; absent means the edited file. */
  textRefAbsolutePath?: string;
  /** Placement relative to the resolved span; absent means "in-place". */
  at?: EditPlacement;
  /** Request-level edit mode ("general" default, "literal" bypasses served-echo). */
  mode?: EditMode;
}

export interface FileEditResult {
  displayPath: string;
  absolutePath: string;
  originalNormalized: string;
  result: string;
  bom: string;
  originalEnding: LineEnding;
  /** The one terminator this write uses, resolved from the pre-image counts (#169). */
  effectiveEnding: LineEnding;
  /** True when the pre-image spelled more than one terminator kind. */
  preImageMixed: boolean;
  /**
   * Set when the write re-spells terminators (`changed > 0`). The Transaction pushes it onto
   * `warnings` only AFTER the write landed: an all-noop call rewrites nothing, so it never says it did.
   */
  eolRewriteWarning: string | undefined;
  hadUtf8DecodeErrors: boolean;
  warnings: string[];
  originalHashes: string[];
  resultHashes: string[];
  appliedCount: number;
  noopCount: number;
  totalAddedLines: number;
  totalRemovedLines: number;
  driftNotice: string | undefined;
  /**
   * The pre-batch served mirror in ORIGINAL coordinates, present only in hint mode. The diff uses
   * it to blank anchors for rows the session never read; strict refuses those rows before a diff.
   */
  served?: readonly (string | null)[];
  /**
   * Anchors this edit freed, to be retired by the caller AFTER the write lands (upstream
   * CAND-3, #98). This phase only reports them; it must never commit them.
   */
  newlyRetired: string[];
  range: ResolvedRange;
}

/**
 * Maps a line of the live batch buffer to the line it occupied before the batch's first item. `undefined`
 * means the line has no baseline — the batch created it.
 */
type BaselineLineOf = (bufferLine: number) => number | undefined;

/** The buffer frames a rowless rejection renders in. */
type BufferFrames = {
  /** Buffer line → pre-batch line; `undefined` = the batch created the line. */
  lineOf: BaselineLineOf;
  /** False when the store gave no identity map at all: no line can be mapped, so none may be named. */
  complete: boolean;
};

/** The hashes a range edit removes, for stable re-hash bookkeeping. */
export function collectRemovedHashes(edit: HEdit, originalHashes: string[]): Set<string> {
  if (edit.placement === "before" || edit.placement === "after") return new Set<string>();
  const removedHashes = new Set<string>();
  const startHash = edit.hash_bounds[0].hash;
  const endHash = edit.hash_bounds[1].hash;
  const startLine = originalHashes.indexOf(startHash);
  const endLine = originalHashes.indexOf(endHash);
  if (startLine >= 0 && endLine >= 0) {
    const firstLine = Math.min(startLine, endLine);
    const lastLine = Math.max(startLine, endLine);
    for (let i = firstLine; i <= lastLine; i++) {
      removedHashes.add(originalHashes[i]!);
    }
  }
  return removedHashes;
}

/** Added/removed line counts for one resolved edit against a file's original hashes. */
export function countLineChanges(
  edit: HEdit,
  originalHashes: string[],
  isNoop: boolean,
  removedAutoFixes: number,
): { totalAddedLines: number; totalRemovedLines: number } {
  if (isNoop) return { totalAddedLines: 0, totalRemovedLines: 0 };
  if (edit.placement === "before" || edit.placement === "after") {
    return { totalAddedLines: edit.content_lines.length, totalRemovedLines: 0 };
  }
  let totalRemovedLines = 0;
  const startLine = originalHashes.indexOf(edit.hash_bounds[0].hash);
  const endLine = originalHashes.indexOf(edit.hash_bounds[1].hash);
  if (startLine >= 0 && endLine >= 0) {
    totalRemovedLines = Math.abs(endLine - startLine) + 1;
  }
  return {
    totalAddedLines: Math.max(0, edit.content_lines.length - removedAutoFixes),
    totalRemovedLines,
  };
}

/**
 * Join a resolved span's lines exactly as the wire joins authored text, including the
 * all-blank edge: `splitLines` drops one trailing newline, so joining an all-blank span
 * with `"\\n"` would lose a line. A span is never empty, so the join never deletes.
 * (Port of upstream `collapseSpanToText`: the N-newline / N-blank-line inverse of `parseText`.)
 */
function collapseSpanToText(span: string[]): string {
  if (span.length > 0 && span.every((line) => line.length === 0)) return "\n".repeat(span.length);
  return span.join("\n");
}

/**
 * Resolve a same-file `text_ref` copy against the live batch buffer, through the same
 * verification the `text` path uses: the probe is a full `applyEdit` pass whose mutation is
 * discarded, so stale or retired references refuse with rows exactly like a stale target
 * anchor. A span covering the whole file probes as a whole-file delete (`E_EMPTY_RANGE`)
 * yet copies as the whole file, so that code returns the buffer's lines rejoined through
 * `collapseSpanToText` (the `parseText` inverse) instead of refusing.
 */
function resolveSameFileCopy(args: {
  ref: NonNullable<PreparedItem["textRef"]>;
  content: string;
  hashes: string[];
  displayPath: string;
  signal?: AbortSignal;
  warnings: string[];
  served: (string | null)[];
  servedCanons: (string | null)[] | undefined;
  retired: ReadonlySet<string> | undefined;
  mode: EditMode | undefined;
  leaseSource: LeaseSpanSource | undefined;
  spanMode: SpanMode;
}): string {
  const probe = resEdit({
    anchor_from: args.ref.anchor_from,
    anchor_to: args.ref.anchor_to,
    replace_with: "",
  });
  try {
    const probed = applyEdit(
      args.content,
      probe,
      args.signal,
      args.hashes,
      args.displayPath,
      args.served,
      args.servedCanons,
      args.retired,
      args.mode,
      args.leaseSource,
      args.spanMode,
    );
    const literalBypass = formatWarning("W_LITERAL_BYPASS", {});
    for (const warning of probed.warnings ?? []) {
      if (warning === literalBypass || args.warnings.includes(warning)) continue;
      args.warnings.push(warning);
    }
    const lines = splitLines(args.content);
    return collapseSpanToText(lines.slice(probed.range.startLine - 1, probed.range.endLine));
  } catch (error) {
    if (error instanceof DomainError && error.code === "E_EMPTY_RANGE")
      return collapseSpanToText(splitLines(args.content));
    throw error;
  }
}

/**
 * True when this item's `text_ref` names another file (E3, #263): the span resolves from
 * that file's served view instead of this call's live buffer. Same-file spellings (no `file`,
 * or a `file` resolving to this file) stay on the E2 in-turn path.
 */
export function isForeignTextRef(item: PreparedItem, absolutePath: string): boolean {
  return (
    item.textRef !== undefined &&
    item.textRefAbsolutePath !== undefined &&
    item.textRefAbsolutePath !== absolutePath
  );
}

/**
 * Resolve a foreign-source `text_ref` (E3, #263) to the replacement bytes: the named file is
 * read through the same load the edit path uses (`statVersion` → `readText` → `normFromText`
 * → served verification), and the span is verified by a full `applyEdit` probe whose mutation
 * is discarded — a stale or retired foreign span refuses with rows exactly like a stale target
 * anchor. A span covering the whole file probes as a whole-file delete (`E_EMPTY_RANGE`) yet
 * copies as the whole file, mirroring the same-file path. The bytes join exactly like the wire
 * joins authored text (`collapseSpanToText`), so the foreign write is normalised like a local
 * one when the target persists at its own effective ending.
 */
async function resolveForeignCopy(args: {
  io: FileIO;
  ref: NonNullable<PreparedItem["textRef"]>;
  sourceAbsolutePath: string;
  sourceDisplayPath: string;
  sessionKey: string;
  signal?: AbortSignal;
  warnings: string[];
  mode: EditMode | undefined;
  spanMode: SpanMode;
}): Promise<string> {
  const perSessionRetired = await loadRetiredAnchors(args.sessionKey, args.sourceAbsolutePath);
  let currentVersion: string | undefined;
  let rawText: string;
  try {
    currentVersion = await args.io.statVersion(args.sourceAbsolutePath, args.signal);
    const encodingHint = encodingHintAtVersion(args.sourceAbsolutePath, currentVersion);
    rawText = await args.io.readText(args.sourceAbsolutePath, args.signal, encodingHint);
  } catch (error) {
    const code = errCode(error);
    if (code === "FS_NOT_FOUND" || code === "ENOENT") {
      throw new DomainError("E_NOT_FOUND", { path: args.sourceDisplayPath });
    }
    throw error;
  }
  const { normalized, fileHashes } = await normFromText({
    absolutePath: args.sourceAbsolutePath,
    rawText,
    displayPath: args.sourceDisplayPath,
    signal: args.signal,
    retiredHashes: perSessionRetired,
  });
  const served = await loadServed(args.sessionKey, args.sourceAbsolutePath);
  const servedCanons = await loadServedCanons(args.sessionKey, args.sourceAbsolutePath);
  const leaseStore = await loadLeaseStore();
  const leaseSource =
    leaseStore === undefined
      ? undefined
      : makeLeaseSource(leaseStore, args.sessionKey, args.sourceAbsolutePath, normalized);
  const probe = resEdit({
    anchor_from: args.ref.anchor_from,
    anchor_to: args.ref.anchor_to,
    replace_with: "",
  });
  try {
    const probed = applyEdit(
      normalized,
      probe,
      args.signal,
      fileHashes,
      args.sourceDisplayPath,
      served,
      servedCanons,
      perSessionRetired,
      args.mode,
      leaseSource,
      args.spanMode,
    );
    const literalBypass = formatWarning("W_LITERAL_BYPASS", {});
    for (const warning of probed.warnings ?? []) {
      if (warning === literalBypass || args.warnings.includes(warning)) continue;
      args.warnings.push(warning);
    }
    return collapseSpanToText(
      splitLines(normalized).slice(probed.range.startLine - 1, probed.range.endLine),
    );
  } catch (error) {
    if (error instanceof DomainError && error.code === "E_EMPTY_RANGE")
      return collapseSpanToText(splitLines(normalized));
    throw error;
  }
}
export interface ApplyOneInput {
  content: string;
  hashes: string[];
  served: (string | null)[];
  anchorFrom: string;
  anchorTo: string;
  replaceWith: string;
  /** Placement relative to the resolved span; absent means "in-place". */
  at?: EditPlacement;
  absolutePath: string;
  displayPath: string;
  signal?: AbortSignal;
  /** Shared warnings array; resEdit warnings are pushed here. */
  warnings: string[];
  /**
   * The hashes to count added/removed lines against. Defaults to `hashes`;
   * the batch sequencer passes the file's ORIGINAL hashes so later edits in
   * a sequence still count against the file as first served.
   */
  countHashes?: string[];
  store?: HashStore;
  persist: boolean;
  reservedHashes?: ReadonlySet<string>;
  servedCanons?: (string | null)[];
  retired?: ReadonlySet<string>;
  /** Request-level edit mode ("general" default, "literal" bypasses served-echo). */
  mode?: EditMode;
  /**
   * The lease-identity source for this item's buffer. Present => the identity gate replaces the
   * position check; absent => the unconditional position check (preview/no-store).
   */
  leaseSource?: LeaseSpanSource;
  /** Served-span policy resolved once by the batch for this file ("hint" default). */
  spanMode?: SpanMode;
  sessionKey?: string;
  /** Pre-resolved edit (single path keeps resEdit before IO for error order). */
  edit?: HEdit;
}

export interface ApplyOneResult {
  result: string;
  /** Stable re-hash after the edit (equals `hashes` for a noop). */
  hashes: string[];
  range: ResolvedRange;
  noop: boolean;
  edit: HEdit;
  noopEdit?: NEdit;
  firstChangedLine?: number;
  lastChangedLine?: number;
  removedHashes: Set<string> | undefined;
  totalAddedLines: number;
  totalRemovedLines: number;
  anchorWarnings: string[] | undefined;
  /** Offending never-served anchor-shaped lines, as data (FU-R, upstream pipeline.ts:261,269); the batch renders one counted hint per call. */
  /** Offending never-served anchor-shaped lines, as data (FU-R, upstream pipeline.ts:261,269); the batch renders one counted hint per call. */
  neverServedCount: number;
  /** Bare lines replaying served anchors, as data (#182/#264); the batch renders one counted hint per call. */
  bareServedCount: number;
}

/**
 * One edit against in-memory content: resolve (unless a pre-resolved edit was
 * given) → apply with served verification → stable re-hash → line counts.
 *
 * `onReject` owns the reject-and-serve policy: it receives resolve/verify
 * failures (and the edit that failed, when resolved) and MUST throw. The
 * single path rethrows the original anchor error; the batch path routes
 * through the rejection assembler (`./batch-rejection.ts`), which records
 * the rows it shows (ADR-0043) before it throws.
 * Rows the message shows land as a serve, so a retry with an echoed anchor resolves.
 */
export async function applyOne(
  input: ApplyOneInput,
  onReject: (error: unknown, edit: HEdit | undefined) => Promise<never>,
): Promise<ApplyOneResult> {
  let edit: HEdit;
  if (input.edit) {
    edit = input.edit;
  } else {
    try {
      edit = resEdit(
        {
          anchor_from: input.anchorFrom,
          anchor_to: input.anchorTo,
          replace_with: input.replaceWith,
          ...(input.at !== undefined && input.at !== "in-place" ? { placement: input.at } : {}),
        },
        input.warnings,
      );
    } catch (error) {
      return onReject(error, undefined);
    }
  }

  const retiredForApply = input.retired;
  let anchorResult: ReturnType<typeof applyEdit>;
  try {
    anchorResult = applyEdit(
      input.content,
      edit,
      input.signal,
      input.hashes,
      input.displayPath,
      input.served,
      input.servedCanons,
      retiredForApply,
      input.mode,
      input.leaseSource,
      input.spanMode,
    );
  } catch (error) {
    if (error instanceof AnchorMismatchError || error instanceof ServedRejectionError) {
      return onReject(error, edit);
    }
    throw error;
  }

  const result = anchorResult.content;
  const noop = result === input.content;
  const removedHashes = noop ? undefined : collectRemovedHashes(edit, input.hashes);
  const retiredForHash = input.retired;
  let resultHashes: string[];
  if (noop) {
    resultHashes = input.hashes;
  } else {
    try {
      resultHashes = await lineHashes(
        result,
        input.absolutePath,
        {
          content: input.content,
          hashes: input.hashes,
          removedHashes,
        },
        input.store,
        input.persist,
        input.reservedHashes,
        retiredForHash,
      );
    } catch (e: unknown) {
      if (!isPromotableAnchorSpaceExhaustion(e)) throw e;
      resultHashes = await retryLineHashesWithPromotion(
        input.sessionKey,
        input.absolutePath,
        retiredForHash,
        input.served,
        input.warnings ?? [],
        (recomputed, emptyRetired) =>
          lineHashes(
            result,
            input.absolutePath,
            {
              content: input.content,
              hashes: input.hashes,
              removedHashes,
            },
            input.store,
            input.persist,
            recomputed,
            emptyRetired,
          ),
      );
    }
  }
  const { totalAddedLines, totalRemovedLines } = countLineChanges(
    edit,
    input.countHashes ?? input.hashes,
    noop,
    0,
  );

  return {
    result,
    hashes: resultHashes,
    range: anchorResult.range,
    noop,
    edit,
    noopEdit: anchorResult.noopEdit,
    firstChangedLine: anchorResult.firstChangedLine,
    lastChangedLine: anchorResult.lastChangedLine,
    removedHashes,
    totalAddedLines,
    totalRemovedLines,
    anchorWarnings: anchorResult.warnings,
    neverServedCount: anchorResult.neverServedCount ?? 0,
    bareServedCount: anchorResult.bareServedCount ?? 0,
  };
}

export interface NoopLoopOptions {
  anchorFrom: string;
  anchorTo: string;
  displayPath: string;
  /** Batch item index. */
  index: number;
  count: number;
  originalNormalized: string;
  /** Batch flavor: precomputed echo rows for the failed item (may be absent). */
  echoRows?: ServedRow[];
  /**
   * Present once an earlier item of the live batch changed the working buffer: the noop's rows then
   * come from an uncommitted buffer, so the refusal shows and records none.
   */
  frames?: BufferFrames;
  /** The noop item's resolved range in the live buffer (same present-with-`frames` rule). */
  range?: { startLine: number; endLine: number };
}

/**
 * The shared noop-loop guard's decision: a warning for the caller to append, or the refusal to
 * assemble. Below the warn tier the guard says nothing (`undefined`); at the warn tier it returns
 * the notice; at the reject tier it returns the refusal for the caller to assemble
 * (`throwBatchRejection`), so the rows it shows are recorded as served and a multi-item call
 * renders the batch grammar.
 */
export type NoopLoopDecision =
  | { action: "warn"; notice: string }
  | { action: "reject"; error: DomainError<"E_NOOP_LOOP"> };

/**
 * The shared noop-loop guard. Below the warn tier it returns `undefined`; at the warn tier it
 * returns the "twice in a row" notice for the caller to append; at the reject tier — the payload
 * has been submitted NOOP_LOOP_THRESHOLD times with no change — it returns the E_NOOP_LOOP refusal
 * (with the current-range echo) for the caller to assemble (`throwBatchRejection`), so the rows it
 * shows are recorded as served and a multi-item call renders the batch grammar.
 */
export async function enforceNoopLoop(
  opts: NoopLoopOptions,
): Promise<NoopLoopDecision | undefined> {
  const { anchorFrom, anchorTo, displayPath, index, count } = opts;
  if (count >= NOOP_LOOP_THRESHOLD) {
    const ref = `edits[${index}] (${displayPath})`;
    const frames = opts.frames;
    if (frames !== undefined) {
      const range = opts.range;
      const currentLines =
        !frames.complete || range === undefined
          ? []
          : [range.startLine, range.endLine]
              .map((line) => frames.lineOf(line))
              .filter((line): line is number => line !== undefined);
      const note =
        "An earlier item of this call had already changed the temporary batch buffer, so this " +
        `rejection shows no rows and none were recorded as served. ${namedReadSentence(currentLines, frames.complete)}`;
      return {
        action: "reject",
        error: new DomainError("E_NOOP_LOOP", {
          ref,
          anchorFrom,
          anchorTo,
          count,
          batch: true,
          servedRows: [],
          servedBlock: "",
          note,
        }),
      };
    }
    const originalLines = splitLines(opts.originalNormalized);
    const echoRows = opts.echoRows;
    return {
      action: "reject",
      error: new DomainError("E_NOOP_LOOP", {
        ref,
        anchorFrom,
        anchorTo,
        count,
        batch: true,
        servedRows: echoRows ?? [],
        servedBlock: echoRows ? fmtServedRows(echoRows, originalLines) : "",
      }),
    };
  }
  if (count === 2) {
    return {
      action: "warn",
      notice: formatWarning("W_NOOP", {
        ref: `edits[${index}] (${displayPath})`,
        anchorFrom,
        anchorTo,
        batch: true,
        count,
      }),
    };
  }
  return undefined;
}

function echoRowsForItem(edit: HEdit, originalHashes: string[]): ServedRow[] | undefined {
  const startHash = edit.hash_bounds[0].hash;
  const endHash = edit.hash_bounds[1].hash;
  const s = originalHashes.indexOf(startHash);
  const e = originalHashes.indexOf(endHash);
  if (s < 0 || e < 0) return undefined;
  return buildRangeEcho(Math.min(s, e) + 1, Math.max(s, e) + 1, originalHashes);
}

/** Regex for the `line N` / `line N-M` headline forms the producers emit. */
const HEADLINE_LINE_RE = /\bline (\d+)(?:-(\d+))?\b/g;

/** Escapes a literal string so it can be embedded in a `RegExp` source. */
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Trailing fresh-read heading on a rendered message (built from the one literal, never a copy). */
const FRESH_READ_HEADING_SUFFIX_RE = new RegExp(`\\n${escapeRe(FRESH_READ_HEADING)}\\s*$`);

/**
 * The current-file sentence a rowless rejection owes the model: which lines an anchored read would
 * serve. Facts only — no retry directive. Without an identity map (`complete === false`) no line can
 * be named, so the sentence states the gap instead of claiming the rows do not exist.
 */
function namedReadSentence(currentLines: number[], complete: boolean): string {
  if (!complete) {
    return "The current-file line numbers of these rows could not be determined; re-read the file for fresh anchors.";
  }
  return currentLines.length > 0
    ? `An anchored read of current-file lines ${Math.min(...currentLines)}-${Math.max(...currentLines)} would serve that range.`
    : "None of these rows exist in the current file.";
}

/**
 * A rejection raised inside a batch buffer that earlier items already changed, made served-or-absent
 * (upstream `pi-better-edit@5412d3f` `shiftedBufferRejection`): its rows come from a buffer this call
 * has not committed as the current on-disk state, so they are not guaranteed current-file rows — none
 * are shown, none record a serve, none grant a lease. The message keeps the code and its headline,
 * re-anchored to current-file coordinates, and names the lines an anchored read would serve.
 * `undefined` means "no such rule applies to this code".
 *
 * The pair is the rowless typed diagnosis (arity one still throws it) plus the rendered message
 * (the note is a suffix the registry formatter has no slot for).
 */
function shiftedBufferProjection(
  error: DomainError,
  frames: BufferFrames,
): { error: DomainError; inner: string } | undefined {
  const rowsAreBufferCoordinates = error.code !== "E_UNVERIFIED_RANGE";
  const toCurrentLine = (line: number): number | undefined =>
    rowsAreBufferCoordinates ? frames.lineOf(line) : line;
  const currentLines = error.servedRows
    .map((row) => toCurrentLine(row.position + 1))
    .filter((line): line is number => line !== undefined);
  const read = namedReadSentence(currentLines, frames.complete);
  const relabel = (text: string): string =>
    frames.complete
      ? text.replace(HEADLINE_LINE_RE, (whole: string, start: string, end?: string) => {
          const s = toCurrentLine(Number(start));
          if (s === undefined) return whole;
          if (end === undefined) return `line ${s}`;
          const e = toCurrentLine(Number(end));
          return e === undefined ? `line ${s}` : `line ${s}-${e}`;
        })
      : text.replace(HEADLINE_LINE_RE, () => "a line");
  const firstCurrent =
    error.firstOffendingLine === undefined ? undefined : toCurrentLine(error.firstOffendingLine);
  const note =
    " An earlier item of this call had already changed the temporary batch buffer, so this " +
    "rejection's rows come from an uncommitted buffer and are not guaranteed current-file rows: " +
    `none are shown, none grant leases and none were recorded as served. ${read}`;
  switch (error.code) {
    case "E_STALE_RANGE": {
      // SAFETY: switch (error.code) selects the payload shape this cast asserts.
      const p = error.payload as ErrorPayloadMap["E_STALE_RANGE"];
      const rowless = new DomainError("E_STALE_RANGE", {
        ...p,
        headline: relabel(p.headline),
        servedRows: [],
        servedBlock: "",
        ...(firstCurrent !== undefined ? { firstOffendingLine: firstCurrent } : {}),
      });
      return { error: rowless, inner: `${rowless.message}${note}` };
    }
    case "E_STALE_ANCHOR": {
      // SAFETY: switch (error.code) selects the payload shape this cast asserts.
      const p = error.payload as ErrorPayloadMap["E_STALE_ANCHOR"];
      const rowless = new DomainError("E_STALE_ANCHOR", {
        ...p,
        headline: relabel(p.headline),
        servedRows: [],
        servedBlock: "",
      });
      return { error: rowless, inner: `${rowless.message}${note}` };
    }
    case "E_UNSERVED_RANGE": {
      // SAFETY: switch (error.code) selects the payload shape this cast asserts.
      const p = error.payload as ErrorPayloadMap["E_UNSERVED_RANGE"];
      const rowless = new DomainError("E_UNSERVED_RANGE", {
        ...p,
        headline: relabel(p.headline),
        servedRows: [],
        servedBlock: "",
        ...(firstCurrent !== undefined ? { firstOffendingLine: firstCurrent } : {}),
      });
      return { error: rowless, inner: `${rowless.message}${note}` };
    }
    case "E_UNVERIFIED_RANGE": {
      // SAFETY: switch (error.code) selects the payload shape this cast asserts.
      const p = error.payload as ErrorPayloadMap["E_UNVERIFIED_RANGE"];
      const rowless = new DomainError("E_UNVERIFIED_RANGE", {
        ...p,
        servedRows: [],
        servedBlock: "",
        ...(firstCurrent !== undefined ? { firstOffendingLine: firstCurrent } : {}),
      });
      return {
        error: rowless,
        inner: `${rowless.message.replace(FRESH_READ_HEADING_SUFFIX_RE, "")}${note}`,
      };
    }
    default:
      return undefined;
  }
}

/**
 * Prepare one failing item for the assembler. The served-or-absent rule (ADR-0042) applies only
 * to a row-carrying rejection raised after an earlier item changed the batch buffer; every other
 * failure keeps its own diagnosis and the rows the verifier measured against the committed
 * snapshot.
 */
function collectFailure(index: number, error: DomainError, frames?: BufferFrames): BatchFailure {
  if (frames !== undefined && error.servedRows.length > 0) {
    const projected = shiftedBufferProjection(error, frames);
    if (projected !== undefined) {
      return { index, error: projected.error, inner: projected.inner };
    }
  }
  return { index, error };
}
/** The `makeDomainStore` object behind the narrowed `HashStore` view. */
function internalStore(store: HashStore): InternalHashStore {
  // SAFETY: `loadHashStore` and `options.store` return the `makeDomainStore` object, which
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
    console.warn(
      `dsh-better-edit: line-identity read failed for ${absolutePath} (${String(cause)}) — the ` +
        `edit proceeds under the unconditional position check.`,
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
function identityPositions(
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

/** The lease lookups over an already-resolved identity map. Nothing here writes. */
function leaseSourceFrom(
  store: HashStore,
  sessionKey: string,
  absolutePath: string,
  positions: Map<number, number>,
): LeaseSpanSource {
  const internal = internalStore(store);
  return {
    leaseFor: (anchor) => {
      const lease = internal.leaseFor(sessionKey, absolutePath, anchor);
      if (lease === undefined) return undefined;
      if (!isCurrentSnapshotEpoch(lease.snapshotHash)) return undefined;
      return {
        lineId: lease.lineId,
        servedLineNumber: lease.lineNumber,
        servedSnapshotHash: lease.snapshotHash,
        retiredAt: lease.retiredAt,
      };
    },
    rebasedLineOf: (lineId) => positions.get(lineId),
    anchorHomes: (anchor) => internal.leaseHomes(sessionKey, absolutePath, anchor),
  };
}

/**
 * The read-only lease-identity source for one buffer, or undefined when it cannot be built.
 *
 * Leases come from `served_leases`; the `line_id` -> current-line map comes from the store's
 * `positionsByIdentity` over the buffer the edit is applied to. Nothing is written: the edit path
 * never re-stamps a lease and never retires one.
 *
 * For a buffer that is not a committed snapshot — batch item k > 0 — the caller passes the map it
 * already advanced (`leaseSourceFrom` + `spliceWorkingBufferIds`) rather than re-deriving it here.
 */
export function makeLeaseSource(
  store: HashStore,
  sessionKey: string,
  absolutePath: string,
  content: string,
): LeaseSpanSource | undefined {
  const positions = identityPositions(store, absolutePath, content);
  if (positions === undefined) return undefined;
  return leaseSourceFrom(store, sessionKey, absolutePath, positions);
}

/**
 * Index -> `line_id` for a buffer, from the identity map. `null` is a line the batch created (or
 * one the engine could not prove moved): it carries no identity to resolve against yet.
 */
function idsFromPositions(positions: Map<number, number>, lineCount: number): (number | null)[] {
  const byPosition = new Map<number, number>();
  for (const [lineId, lineNumber] of positions) byPosition.set(lineNumber, lineId);
  return Array.from({ length: lineCount }, (_, index) => byPosition.get(index + 1) ?? null);
}

/** The inverse of `idsFromPositions` — the shape `rebasedLineOf` reads. */
function positionsFromIds(ids: readonly (number | null)[]): Map<number, number> {
  const positions = new Map<number, number>();
  for (let index = 0; index < ids.length; index++) {
    const lineId = ids[index];
    if (lineId !== null && lineId !== undefined) positions.set(lineId, index + 1);
  }
  return positions;
}

/**
 * Advance the working-buffer identity map past one APPLIED item.
 *
 * Lines outside the item's resolved range keep their id — they only shifted, so the same identity
 * lives at a new coordinate. The range's replacement lines become `null`: the batch created them, so
 * they carry no identity to resolve against until a read leases them.
 */
function spliceWorkingBufferIds(
  ids: readonly (number | null)[],
  rangeStart: number,
  rangeEnd: number,
  lineCount: number,
): (number | null)[] {
  const replaced = rangeEnd - rangeStart + 1;
  const replacementCount = Math.max(lineCount - ids.length + replaced, 0);
  const middle = Array.from({ length: replacementCount }, () => null);
  return [...ids.slice(0, rangeStart - 1), ...middle, ...ids.slice(rangeEnd)];
}

/** The ambient store for the lease source, or undefined when it cannot be opened. */
async function loadLeaseStore(): Promise<HashStore | undefined> {
  try {
    return await loadHashStore();
  } catch {
    return undefined;
  }
}

/**
 * Run a file's item list against freshly-read content with served
 * verification, evolving content/hashes, union range, noop tracking, and a
 * per-file drift notice. All-or-nothing is enforced by the caller's
 * transaction ({@link persistUndoAndWrite}): nothing here writes to disk.
 */
export async function runFileEdits(
  io: FileIO,
  items: PreparedItem[],
  opts: { signal?: AbortSignal; sessionKey: string; dryRun?: boolean },
): Promise<FileEditResult> {
  const first = items[0]!;
  abortIf(opts.signal);
  const absolutePath = first.absolutePath;
  const spanMode = loadConfig().spanMode;
  const perSessionRetired = await loadRetiredAnchors(opts.sessionKey, absolutePath);
  const reservedHashes = new Set(perSessionRetired);
  const currentVersion = await io.statVersion(absolutePath, opts.signal);
  const encodingHint = encodingHintAtVersion(absolutePath, currentVersion);
  const rawText = await io.readText(absolutePath, opts.signal, encodingHint);
  const {
    normalized: originalNormalized,
    bom,
    originalEnding,
    endingCounts,
    fileHashes: originalHashes,
    hadUtf8DecodeErrors,
    retiredHashes: loadRetiredHashes,
  } = await normFromText({
    absolutePath,
    rawText,
    displayPath: first.file,
    signal: opts.signal,
    maxLines: SERVED_MAX_LINES,
    reservedHashes,
    noPersist: opts.dryRun === true,
    retiredHashes: perSessionRetired,
    alignOnMiss: true,
  });

  for (const hash of loadRetiredHashes ?? []) {
    perSessionRetired.add(hash);
    reservedHashes.add(hash);
  }
  const effectiveEol = resolveEffectiveEolFromCounts(endingCounts);
  const effectiveEnding = effectiveEol.value;
  const preImageMixed = terminatorKindsUsed(endingCounts) >= 2;
  const changed = changedTerminatorCount(endingCounts, effectiveEnding);
  const eolRewriteWarning =
    changed > 0
      ? formatWarning("W_EOL_REWRITTEN", {
          target: endingName(effectiveEnding),
          source: effectiveEol.source,
          changed,
        })
      : undefined;

  const served = await loadServed(opts.sessionKey, absolutePath);
  const servedCanons = await loadServedCanons(opts.sessionKey, absolutePath);
  const warnings: string[] = [];
  let neverServedTotal = 0;
  let bareServedTotal = 0;
  const pushAppliedWarnings = (
    list: string[] | undefined,
    hintCount: number,
    bareCount: number,
  ): void => {
    if (list) warnings.push(...list);
    neverServedTotal += hintCount;
    bareServedTotal += bareCount;
  };
  const pushNoopWarnings = (list: string[] | undefined): void => {
    if (list) warnings.push(...list);
  };

  const leaseStore = await loadLeaseStore();
  const originalPositions =
    leaseStore === undefined
      ? undefined
      : identityPositions(leaseStore, absolutePath, originalNormalized);
  const originalLeaseSource =
    leaseStore === undefined || originalPositions === undefined
      ? undefined
      : leaseSourceFrom(leaseStore, opts.sessionKey, absolutePath, originalPositions);
  let currentIds =
    originalPositions === undefined
      ? undefined
      : idsFromPositions(originalPositions, splitLines(originalNormalized).length);
  const baselineLineById = new Map<number, number>();
  if (currentIds !== undefined) {
    currentIds.forEach((id, i) => {
      if (id !== null && id !== undefined) baselineLineById.set(id, i + 1);
    });
  }
  const baselineLineOf: BaselineLineOf = (bufferLine) => {
    const id = currentIds?.[bufferLine - 1];
    return id === null || id === undefined ? undefined : baselineLineById.get(id);
  };
  const frames: BufferFrames = { lineOf: baselineLineOf, complete: currentIds !== undefined };
  let currentContent = originalNormalized;
  let currentHashes = originalHashes;
  let appliedCount = 0;
  let noopCount = 0;
  let totalAddedLines = 0;
  let totalRemovedLines = 0;
  let unionStartLine = Infinity;
  let unionEndLine = -Infinity;
  let unionStartHash = "";
  let unionEndHash = "";
  let lastApplied: { content: string; hashes: string[]; removedHashes: Set<string> } | undefined;
  const newlyRetired = new Set<string>(loadRetiredHashes ?? []);
  const rejectionRecord = {
    sessionKey: opts.sessionKey,
    absolutePath,
    content: originalNormalized,
    hashes: originalHashes,
  };
  const failures: BatchFailure[] = [];
  for (const item of items) {
    const ref = item.textRef;
    if (ref === undefined) continue;
    const foreign =
      item.textRefAbsolutePath !== undefined && item.textRefAbsolutePath !== absolutePath;
    if (ref.mode === "cut" && !foreign) {
      failures.push({
        index: item.index,
        error: new DomainError("E_BAD_PAYLOAD", {
          message:
            `edits[${item.index}] (${item.file}) "text_ref" with mode "cut" against this file is not supported: ` +
            `a cut names another file and retires the span there. Nothing was written.`,
        }),
      });
    } else if (ref.file !== undefined && item.textRefAbsolutePath === undefined) {
      failures.push({
        index: item.index,
        error: new DomainError("E_BAD_PAYLOAD", {
          message:
            `edits[${item.index}] (${item.file}) "text_ref" names another file ("${ref.file ?? ""}") ` +
            `whose serving path was never resolved. Nothing was written.`,
        }),
      });
    } else {
      try {
        resEdit({
          anchor_from: ref.anchor_from,
          anchor_to: ref.anchor_to,
          replace_with: "",
        });
      } catch (error) {
        if (!(error instanceof DomainError)) throw error;
        failures.push(collectFailure(item.index, error));
      }
    }
  }
  if (failures.length > 0) {
    return throwBatchRejection({
      failures,
      total: items.length,
      path: first.file,
      record: rejectionRecord,
    });
  }
  for (const item of items) {
    abortIf(opts.signal);

    if (item.textRef !== undefined) continue;
    if (item.at !== undefined && item.at !== "in-place" && item.replace_with === "") continue;
    let edit: HEdit | undefined;
    try {
      edit = resEdit({
        anchor_from: item.anchor_from,
        anchor_to: item.anchor_to,
        replace_with: item.replace_with,
        ...(item.at !== undefined && item.at !== "in-place" ? { placement: item.at } : {}),
      });
      applyEdit(
        originalNormalized,
        edit,
        opts.signal,
        originalHashes,
        item.file,
        served,
        servedCanons,
        perSessionRetired,
        item.mode,
        originalLeaseSource,
        spanMode,
      );
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      failures.push(collectFailure(item.index, error));
    }
  }
  if (failures.length > 0) {
    return throwBatchRejection({
      failures,
      total: items.length,
      path: first.file,
      record: rejectionRecord,
    });
  }

  for (const item of items) {
    abortIf(opts.signal);

    const leaseSource =
      leaseStore === undefined
        ? undefined
        : currentIds !== undefined && currentIds.length === splitLines(currentContent).length
          ? leaseSourceFrom(leaseStore, opts.sessionKey, absolutePath, positionsFromIds(currentIds))
          : makeLeaseSource(leaseStore, opts.sessionKey, absolutePath, currentContent);
    const retiredForItem = new Set([...perSessionRetired, ...Array.from(newlyRetired)]);
    let replaceWith = item.replace_with;
    if (item.textRef !== undefined) {
      const foreign = isForeignTextRef(item, absolutePath);
      try {
        replaceWith = foreign
          ? await resolveForeignCopy({
              io,
              ref: item.textRef,
              sourceAbsolutePath: item.textRefAbsolutePath!,
              sourceDisplayPath: item.textRef.file ?? item.file,
              sessionKey: opts.sessionKey,
              ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
              warnings,
              mode: item.mode,
              spanMode,
            })
          : resolveSameFileCopy({
              ref: item.textRef,
              content: currentContent,
              hashes: currentHashes,
              displayPath: item.file,
              ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
              warnings,
              served,
              servedCanons,
              retired: retiredForItem,
              mode: item.mode,
              leaseSource,
              spanMode,
            });
      } catch (error) {
        if (error instanceof AnchorMismatchError || error instanceof ServedRejectionError) {
          return throwBatchRejection({
            failures: [
              collectFailure(
                item.index,
                error,
                currentContent !== originalNormalized ? frames : undefined,
              ),
            ],
            total: items.length,
            path: item.file,
            record: rejectionRecord,
          });
        }
        throw error;
      }
    }

    if (item.at !== undefined && item.at !== "in-place" && replaceWith === "") {
      noopCount += 1;
      warnings.push(
        `edits[${item.index}] (${item.file}) was a noop: the range already contains the replacement text.`,
      );
      continue;
    }
    const applied = await applyOne(
      {
        content: currentContent,
        hashes: currentHashes,
        served,
        anchorFrom: item.anchor_from,
        anchorTo: item.anchor_to,
        replaceWith,
        at: item.at,
        absolutePath,
        displayPath: item.file,
        signal: opts.signal,
        warnings,
        countHashes: originalHashes,
        persist: false,
        reservedHashes,
        servedCanons,
        retired: retiredForItem,
        mode: item.mode,
        leaseSource,
        spanMode,
      },
      async (error) => {
        if (error instanceof AnchorMismatchError || error instanceof ServedRejectionError) {
          return throwBatchRejection({
            failures: [
              collectFailure(
                item.index,
                error,
                currentContent !== originalNormalized ? frames : undefined,
              ),
            ],
            total: items.length,
            path: item.file,
            record: rejectionRecord,
          });
        }
        return throwBatchRejection({
          failures: [
            {
              index: item.index,
              error: error instanceof Error ? error : new Error(String(error)),
            },
          ],
          total: items.length,
          path: item.file,
          record: rejectionRecord,
        });
      },
    );

    const range = applied.range;
    if (range.startLine < unionStartLine) {
      unionStartLine = range.startLine;
      unionStartHash = range.startHash;
    }
    if (range.endLine > unionEndLine) {
      unionEndLine = range.endLine;
      unionEndHash = range.endHash;
    }

    if (applied.noop) {
      noopCount += 1;
      if (opts.dryRun !== true) {
        const payload = noopPayloadKey(absolutePath, item.anchor_from, item.anchor_to, replaceWith);
        const count = trackNoopPayload(opts.sessionKey, absolutePath, payload);
        const decision = await enforceNoopLoop({
          anchorFrom: item.anchor_from,
          anchorTo: item.anchor_to,
          displayPath: item.file,
          index: item.index,
          count,
          originalNormalized,
          echoRows: echoRowsForItem(applied.edit, originalHashes),
          ...(currentContent !== originalNormalized ? { frames } : {}),
          range: { startLine: applied.range.startLine, endLine: applied.range.endLine },
        });
        if (decision?.action === "reject") {
          return throwBatchRejection({
            failures: [{ index: item.index, error: decision.error }],
            total: items.length,
            path: item.file,
            record: rejectionRecord,
          });
        }
        if (decision?.action === "warn") warnings.push(decision.notice);
      }
      warnings.push(
        `edits[${item.index}] (${item.file}) was a noop: the range already contains the replacement text.`,
      );
      pushNoopWarnings(applied.anchorWarnings);
      continue;
    }

    appliedCount += 1;
    const removedHashes = applied.removedHashes!;
    for (const hash of removedHashes) {
      reservedHashes.add(hash);
      newlyRetired.add(hash);
    }
    totalAddedLines += applied.totalAddedLines;
    totalRemovedLines += applied.totalRemovedLines;
    lastApplied = {
      content: currentContent,
      hashes: currentHashes,
      removedHashes,
    };
    currentContent = applied.result;
    if (currentIds !== undefined) {
      currentIds = spliceWorkingBufferIds(
        currentIds,
        range.startLine,
        range.endLine,
        splitLines(applied.result).length,
      );
    }
    currentHashes = applied.hashes;
    if (opts.dryRun !== true) clearNoopLoop(opts.sessionKey, absolutePath);
    pushAppliedWarnings(applied.anchorWarnings, applied.neverServedCount, applied.bareServedCount);
  }

  if (neverServedTotal > 0) {
    warnings.push(buildNeverServedEditHint({ count: neverServedTotal }));
  }
  if (bareServedTotal > 0) {
    warnings.push(buildBareServedAnchorHint({ count: bareServedTotal }));
  }

  const result = currentContent;
  let resultHashes = currentHashes;
  if (appliedCount > 0 && lastApplied) {
    try {
      resultHashes = await lineHashes(
        result,
        absolutePath,
        {
          content: lastApplied.content,
          hashes: lastApplied.hashes,
          removedHashes: lastApplied.removedHashes,
        },
        undefined,
        opts.dryRun !== true,
        reservedHashes,
        perSessionRetired,
      );
    } catch (e: unknown) {
      if (!isPromotableAnchorSpaceExhaustion(e)) throw e;
      resultHashes = await retryLineHashesWithPromotion(
        opts.sessionKey,
        absolutePath,
        perSessionRetired,
        served,
        warnings,
        (recomputed, emptyRetired) =>
          lineHashes(
            result,
            absolutePath,
            {
              content: lastApplied.content,
              hashes: lastApplied.hashes,
              removedHashes: lastApplied.removedHashes,
            },
            undefined,
            opts.dryRun !== true,
            recomputed,
            emptyRetired,
          ),
      );
    }
  }

  if (hadUtf8DecodeErrors) {
    warnings.push("Non-UTF-8 bytes were shown as U+FFFD; this edit rewrote the file as UTF-8.");
  }

  let driftNotice: string | undefined;
  if (opts.dryRun !== true && appliedCount > 0 && unionStartLine !== Infinity) {
    const resultLines = splitLines(result);
    const originalLines = splitLines(originalNormalized);
    try {
      driftNotice = await scanDrift({
        sessionKey: opts.sessionKey,
        served,
        resultHashes,
        resultLines,
        range: {
          startLine: unionStartLine,
          endLine: unionEndLine,
          startHash: unionStartHash,
          endHash: unionEndHash,
          delta: resultLines.length - originalLines.length,
        },
        path: absolutePath,
      });
    } catch (error) {
      console.error("Failed to compute drift notice:", error);
    }
  }

  return {
    displayPath: first.file,
    absolutePath,
    originalNormalized,
    result,
    bom,
    originalEnding,
    effectiveEnding,
    preImageMixed,
    eolRewriteWarning,
    hadUtf8DecodeErrors,
    warnings,
    originalHashes,
    resultHashes,
    appliedCount,
    noopCount,
    totalAddedLines,
    totalRemovedLines,
    driftNotice,
    ...(spanMode === "hint" ? { served } : {}),
    newlyRetired: [...newlyRetired],
    range: {
      startLine: unionStartLine,
      endLine: unionEndLine,
      startHash: unionStartHash,
      endHash: unionEndHash,
      delta: splitLines(result).length - splitLines(originalNormalized).length,
    },
  };
}
