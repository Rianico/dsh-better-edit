/**
 * FileView — deep module owning "what the model sees".
 *
 * Single seam for normalize → hash → render → truncate → served-row
 * selection. Previously split across five shallow modules
 * (interface≈implementation). Now one file owns the invariant; deleting it
 * would scatter complexity (deep).
 *
 * Private helpers inlined from the retired reader, renderer and truncate
 * modules: normFromText/fileSnap, fmtReadPreview, truncateHead.
 */

import { stat as fsStat } from "fs/promises";
import { MAX_READ_LINE_BYTES, eLargeFileMsg } from "./constants.js";
import { lineHashes, fmtRegion, canon, HASH_SEP } from "./hashline/index.js";
import type { HashAlignmentOptions } from "./hashline/hash.js";
import { ANCHOR_LEN } from "./hashline/geometry.js";
import type { LeaseSpanSource } from "./hashline/served-evidence.js";
import { SERVED_MAX_LINES } from "./hashline/hash-assign.js";
import { visLines, abortIf, splitLines, sliceVisLines, visibleLineCount } from "./utils.js";
import { DomainError } from "./domain-errors.js";
import type { LineEnding, LineEndingCounts } from "./edit-diff.js";
import { decodeTextPassCounts, RAW_RETAIN_MAX_BYTES } from "./text-decode.js";
import { resolveTarget } from "./paths.js";
import type { FileIO } from "./fs-bridge.js";
import type { ServedRow } from "./hashline/anchor-pipeline.js";
import type { HashStore } from "./hash-store.js";
import type { StatWindowContext, WindowAnchorRange } from "./snapshot-store/lineage-store.js";
import {
  selectionRangeNote,
  type SelectionNoteFailure,
  type SelectionNoteOptions,
} from "./selection-note/selection-range-note.js";
import type { OffsetWindow, SpanProvider } from "./selection-note/provider-contract.js";
import { outlineSeamOf } from "./selection-note/read-provider.js";
import { formatOutlineRowHeader } from "./selection-note/outline-row-header.js";
import type { OutlineSymbol } from "./selection-note/ast-provider.js";
import { outlineFoldRangesOf } from "./outline-folds.js";

export { RAW_RETAIN_MAX_BYTES };

export const DEFAULT_MAX_LINES = 2000;
export const DEFAULT_MAX_BYTES = 50 * 1024;

export const MAX_READ_WINDOWS = 16;

export interface TruncationResult {
  content: string;
  truncated: boolean;
  truncatedBy: "lines" | "bytes" | null;
  totalLines: number;
  totalBytes: number;
  outputLines: number;
  outputBytes: number;
  lastLinePartial: boolean;
  firstLineExceedsLimit: boolean;
  maxLines: number;
  maxBytes: number;
}

function normalizeWarmRanges(
  requested: readonly { startLine: number; endLine: number }[] | undefined,
  lineCount: number,
): { startLine: number; endLine: number }[] | undefined {
  if (requested === undefined || requested.length === 0 || lineCount === 0) return undefined;
  const intervals: { startLine: number; endLine: number }[] = [];
  for (const range of requested) {
    if (!Number.isSafeInteger(range.startLine) || !Number.isSafeInteger(range.endLine)) {
      return undefined;
    }
    if (range.startLine < 1) return undefined;
    if (range.startLine > lineCount) continue;
    if (range.endLine < range.startLine) return undefined;
    intervals.push({ startLine: range.startLine, endLine: Math.min(range.endLine, lineCount) });
  }
  if (intervals.length === 0) return undefined;
  intervals.sort((left, right) => left.startLine - right.startLine);
  const merged: { startLine: number; endLine: number }[] = [];
  for (const interval of intervals) {
    const last = merged.at(-1);
    if (last !== undefined && interval.startLine <= last.endLine + 1) {
      last.endLine = Math.max(last.endLine, interval.endLine);
    } else {
      merged.push({ ...interval });
    }
  }
  return merged;
}

function splitLinesForCounting(content: string): string[] {
  if (content.length === 0) return [];
  const lines = content.split("\n");
  if (content.endsWith("\n")) lines.pop();
  return lines;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

export function truncateHead(
  content: string,
  options: { maxLines?: number; maxBytes?: number } = {},
): TruncationResult {
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const totalBytes = Buffer.byteLength(content, "utf-8");
  const lines = splitLinesForCounting(content);
  const totalLines = lines.length;
  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return {
      content,
      truncated: false,
      truncatedBy: null,
      totalLines,
      totalBytes,
      outputLines: totalLines,
      outputBytes: totalBytes,
      lastLinePartial: false,
      firstLineExceedsLimit: false,
      maxLines,
      maxBytes,
    };
  }
  const firstLineBytes = Buffer.byteLength(lines[0] ?? "", "utf-8");
  if (firstLineBytes > maxBytes) {
    return {
      content: "",
      truncated: true,
      truncatedBy: "bytes",
      totalLines,
      totalBytes,
      outputLines: 0,
      outputBytes: 0,
      lastLinePartial: false,
      firstLineExceedsLimit: true,
      maxLines,
      maxBytes,
    };
  }
  const outputLinesArr: string[] = [];
  let outputBytesCount = 0;
  let truncatedBy: "lines" | "bytes" = "lines";
  for (let i = 0; i < lines.length && i < maxLines; i++) {
    const line = lines[i]!;
    const lineBytes = Buffer.byteLength(line, "utf-8") + (i > 0 ? 1 : 0);
    if (outputBytesCount + lineBytes > maxBytes) {
      truncatedBy = "bytes";
      break;
    }
    outputLinesArr.push(line);
    outputBytesCount += lineBytes;
  }
  if (outputLinesArr.length >= maxLines && outputBytesCount <= maxBytes) {
    truncatedBy = "lines";
  }
  const outputContent = outputLinesArr.join("\n");
  const finalOutputBytes = Buffer.byteLength(outputContent, "utf-8");
  return {
    content: outputContent,
    truncated: true,
    truncatedBy,
    totalLines,
    totalBytes,
    outputLines: outputLinesArr.length,
    outputBytes: finalOutputBytes,
    lastLinePartial: false,
    firstLineExceedsLimit: false,
    maxLines,
    maxBytes,
  };
}

/** Snapshot identity and size: the only `fs.Stats` fields this codebase reads. */
export interface FileStats {
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

export interface NormFile {
  absolutePath: string;
  normalized: string;
  bom: string;
  originalEnding: LineEnding;
  /**
   * The RAW pre-image's terminators, counted once where the bytes are decoded. One decode feeds
   * both the effective-ending choice and the rewrite count, so the two can never disagree (#169).
   */
  endingCounts: LineEndingCounts;
  /** Visible-line count of `normalized` (0 for an empty file); split-compatible via `decodeTextPassCounts`. */
  lineCount: number;
  fileHashes: string[];
  /** Window-scoped anchors when a stat-hit page/window read validated chunk ranges without full assembly. */
  windowAnchors?: readonly WindowAnchorRange[];
  /** Snapshot identity the warm range anchors were validated against. */
  statSnapshotHash?: string;
  /**
   * Anchors the checksum-miss alignment retired on this load — lines the latest committed lineage
   * held and this content does not. Absent when the alignment did not run or retired nothing; the
   * read path persists them as session-retired anchors so fresh allocation cannot re-issue one.
   */
  retiredHashes?: string[];
  /** Inherited line identities from the checksum-miss alignment, `null` for an unpaired line. */
  lineIds?: (number | null)[];
  hadUtf8DecodeErrors: boolean;
}

export type SnapInfo = {
  snapshotId: string;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
};

function fmtSnapId(
  canonicalPath: string,
  info: { ino: number; mtimeMs: number; ctimeMs: number; size: number },
): string {
  return `v2|${canonicalPath}|${info.ino}|${info.mtimeMs}|${info.ctimeMs}|${info.size}`;
}

export async function fileSnap(
  absolutePath: string,
  preloadedStats?: FileStats,
): Promise<SnapInfo> {
  const canonicalPath = await resolveTarget(absolutePath);
  const stats: FileStats = preloadedStats ?? (await fsStat(canonicalPath));
  return {
    snapshotId: fmtSnapId(canonicalPath, stats),
    ino: stats.ino,
    mtimeMs: stats.mtimeMs,
    ctimeMs: stats.ctimeMs,
    size: stats.size,
  };
}

export async function normFromText(input: {
  absolutePath: string;
  rawText: string;
  displayPath: string;
  signal?: AbortSignal;
  maxLines?: number;
  store?: HashStore;
  noPersist?: boolean;
  reservedHashes?: ReadonlySet<string>;
  retiredHashes?: ReadonlySet<string>;
  /** Opt in to the checksum-miss lineage alignment; the read path sets it, the edit load does not. */
  alignOnMiss?: boolean;
  /** Which tool's cap this load enforces, so the refusal names that tool's remedy. */
  largeFileContext?: "read" | "edit";
  hadUtf8DecodeErrors?: boolean;
  previous?: { content: string; hashes: string[]; removedHashes?: Set<string> };
  /** Observed file version of an authoritative read, stamped on the snapshot it materializes. */
  statKey?: string;
  /** Requested page window for the stat-hit read; resolved against the decoded line count here. */
  warmWindow?: { startLine: number; endLine: number };
  /** Requested page/window ranges for the stat-hit read; resolved against the decoded line count here. */
  warmWindows?: readonly { startLine: number; endLine: number }[];
  /** Resolve window ranges after decode, for anchor windows that need the lease source. */
  resolveWarmWindows?: (
    normalized: string,
    lineCount: number,
  ) => Promise<readonly { startLine: number; endLine: number }[] | undefined>;
  /** Verbatim reads: no anchor allocation, no reservation, no retirement (hashless end to end). */
  hashless?: boolean;
}): Promise<NormFile> {
  const { absolutePath, displayPath, signal } = input;
  abortIf(signal);
  const decoded = decodeTextPassCounts(input.rawText);
  const { bom, normalized, originalEnding, endingCounts } = decoded;
  const splitLineCount = decoded.lineCount;
  const lineCount = normalized.length === 0 ? 0 : splitLineCount;
  if (input.maxLines !== undefined && lineCount > input.maxLines) {
    throw new Error(eLargeFileMsg(displayPath, lineCount, input.maxLines, input.largeFileContext));
  }
  const warmRanges = normalizeWarmRanges(
    input.resolveWarmWindows !== undefined
      ? await input.resolveWarmWindows(normalized, lineCount)
      : (input.warmWindows ?? (input.warmWindow === undefined ? undefined : [input.warmWindow])),
    lineCount,
  );
  const canWarmStatWindow =
    bom === "" &&
    endingCounts.crlf === 0 &&
    endingCounts.cr === 0 &&
    normalized.length <= RAW_RETAIN_MAX_BYTES;
  const mirrorHolds =
    input.hashless !== true &&
    input.previous !== undefined &&
    input.previous.content ===
      splitLines(normalized)
        .map((line) => canon(line))
        .join("\n");
  const previous = mirrorHolds ? input.previous : undefined;
  const alignedRetired = new Set<string>();
  const windowOutput: { ranges?: WindowAnchorRange[]; snapshotHash?: string } = {};
  const alignment: HashAlignmentOptions | undefined =
    input.alignOnMiss === true
      ? {
          enabled: true,
          retired: alignedRetired,
          ...(input.statKey === undefined ? {} : { statKey: input.statKey }),
          lineCount: splitLineCount,
          ...(warmRanges === undefined ? {} : { warmWindows: warmRanges, windowOutput }),
          canWarmStatWindow,
        }
      : undefined;
  const fileHashes =
    input.hashless === true
      ? []
      : await lineHashes(
          normalized,
          absolutePath,
          previous,
          input.store,
          input.noPersist !== true,
          input.reservedHashes,
          input.retiredHashes,
          alignment,
        );
  return {
    absolutePath,
    normalized,
    bom,
    originalEnding,
    endingCounts,
    lineCount,
    fileHashes,
    ...(windowOutput.ranges === undefined ? {} : { windowAnchors: windowOutput.ranges }),
    ...(windowOutput.snapshotHash === undefined
      ? {}
      : { statSnapshotHash: windowOutput.snapshotHash }),
    ...(alignedRetired.size > 0 ? { retiredHashes: [...alignedRetired] } : {}),
    ...(alignment?.lineIds === undefined ? {} : { lineIds: alignment.lineIds }),
    hadUtf8DecodeErrors: input.hadUtf8DecodeErrors === true,
  };
}

function normPosInt(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || (value as number) < 1) {
    throw new DomainError("E_BAD_PAYLOAD", {
      message: `Read request field "${name}" must be a positive integer.`,
    });
  }
  return value as number;
}

function reqPosInt(value: unknown, name: string): number {
  const normalized = normPosInt(value, name);
  if (normalized === undefined) {
    throw new DomainError("E_BAD_PAYLOAD", {
      message: `Read request field "${name}" must be a positive integer.`,
    });
  }
  return normalized;
}

/** One requested line range of a multi-window read (FU-6, port of pi-better-edit@2334352). */
export interface ReadWindow {
  offset: number;
  limit: number;
}

/** One anchor-centred window on the wire (the anchor is a bare 4-char hash). */
export interface AnchorWindow {
  around_anchor: string;
  radius?: number;
}

/** A window as the wire accepts it: a line range or an anchor-centred range. */
export type WireWindow = ReadWindow | AnchorWindow;

/** Render mode of one read: served (anchored rows), verbatim (plain rows), or outline (declarations). */
export type ReadMode = "served" | "verbatim" | "outline";

/** The mode spellings, in wire order; the schema enum and the direct-call gate share this list. */
export const READ_MODES = ["served", "verbatim", "outline"] as const satisfies readonly ReadMode[];

/** Runtime guard for the direct-call path, so an unknown mode refuses with one sentence. */
export function isReadMode(value: unknown): value is ReadMode {
  return typeof value === "string" && (READ_MODES as readonly string[]).includes(value);
}

/** The one sentence an unknown mode speaks; outline is admitted, anything else is not. */
export const READ_MODE_REFUSAL =
  'Read request field "mode" must be "served", "verbatim" or "outline".';

/** One row a read page rendered: the single card source for both modes. */
export interface ShownRow {
  position: number;
  text: string;
}

/** One admitted window: a line range, or an anchor-centred range not yet resolved to one. */
export type RequestedWindow =
  | { kind: "offset"; offset: number; limit: number }
  | { kind: "anchor"; anchor: string; radius: number };

/** The lazy lease source the read seam resolves anchor windows against. */
export type LeaseSpanSourceFactory = (
  absolutePath: string,
  normalized: string,
) => Promise<LeaseSpanSource | undefined>;

/** Default `limit` for a `{ offset }` window that names none (upstream parity). */
export const DEFAULT_WINDOW_LIMIT = 50;
/** Default `radius` for a `{ around_anchor }` window that names none (upstream parity). */
export const DEFAULT_ANCHOR_RADIUS = 10;

/** The one sentence a `windows` value that is not an array speaks. */
export const WINDOWS_ARRAY_CONTRACT =
  "windows must be an array of windows: [{ offset, limit }] or [{ around_anchor, radius }]";

const WINDOW_SHAPE =
  "must be a line window { offset, limit? } or an anchor window { around_anchor, radius? }";

/**
 * The windows rule, owned here so the preview and the serve-side full-read contract
 * cannot disagree: `undefined` and `[]` both mean "no windows" — the caller falls back to the
 * single-window `offset`/`limit` contract, so an empty array stays backward compatible.
 *
 * WHY (moved with the rule from read-and-serve): `windows: []` falls back to a
 * full read in the preview, so the full-read contract has to follow the same rule — otherwise an
 * empty array silently skips the drift clear that a full read owes. A non-empty multi-window
 * read serves sparse rows, never the full file.
 */
export function hasRequestedWindows<W>(windows: readonly W[] | undefined): windows is readonly W[] {
  return windows !== undefined && windows.length > 0;
}

/**
 * Fold a raw `windows` value to the array admission validates: a JSON-stringified array parses
 * (upstream parity for callers that bypass the live schema), and anything else present that is not
 * an array refuses with the one window-shape sentence instead of a `TypeError`.
 */
export function windowsValueOf(raw: unknown): unknown[] | undefined {
  if (typeof raw !== "string") {
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw)) {
      throw new DomainError("E_BAD_PAYLOAD", { message: WINDOWS_ARRAY_CONTRACT });
    }
    return raw;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // HACK: a malformed string is just a non-array value — the contract sentence is the remedy.
  }
  throw new DomainError("E_BAD_PAYLOAD", { message: WINDOWS_ARRAY_CONTRACT });
}

/**
 * Admit a `windows` request. The dsh schema subset declares shape only, so every bound lives
 * here: positive integers, a four-character anchor, the cap over mixed kinds, and the upstream
 * defaults (`limit` 50, `radius` 10). `undefined`/`[]` mean "no windows" (`hasRequestedWindows`).
 */
export function admitWindows(raw: unknown): RequestedWindow[] | undefined {
  const windows = windowsValueOf(raw);
  if (windows === undefined) return undefined;
  if (windows.length === 0) return undefined;
  if (windows.length > MAX_READ_WINDOWS) {
    throw new DomainError("E_BAD_PAYLOAD", {
      message: `Read request accepts at most ${MAX_READ_WINDOWS} windows.`,
    });
  }
  return windows.map((window, index) => admitWindow(window, `windows[${index}]`));
}

function admitWindow(window: unknown, label: string): RequestedWindow {
  if (window === null || typeof window !== "object") {
    throw new DomainError("E_BAD_PAYLOAD", {
      message: `Read request field "${label}" ${WINDOW_SHAPE}.`,
    });
  }
  const raw = window as Record<string, unknown>;
  const hasOffset = raw.offset !== undefined;
  const hasAnchor = raw.around_anchor !== undefined;
  if (hasOffset === hasAnchor) {
    throw new DomainError("E_BAD_PAYLOAD", {
      message: `Read request field "${label}" ${WINDOW_SHAPE}.`,
    });
  }
  if (hasAnchor) {
    const anchor = raw.around_anchor;
    if (typeof anchor !== "string" || anchor.length !== ANCHOR_LEN) {
      throw new DomainError("E_BAD_PAYLOAD", {
        message: `Read request field "${label}.around_anchor" must be a ${ANCHOR_LEN}-character anchor.`,
      });
    }
    return {
      kind: "anchor",
      anchor,
      radius:
        raw.radius === undefined ? DEFAULT_ANCHOR_RADIUS : reqPosInt(raw.radius, `${label}.radius`),
    };
  }
  return {
    kind: "offset",
    offset: reqPosInt(raw.offset, `${label}.offset`),
    limit: raw.limit === undefined ? DEFAULT_WINDOW_LIMIT : reqPosInt(raw.limit, `${label}.limit`),
  };
}

/** What one request's windows became: the line windows to render, the warnings, and the flags. */
interface WindowResolvePlan {
  windows: ReadWindow[] | undefined;
  warnings: string[];
  omittedAll: boolean;
}

interface WindowResolveContext {
  normalized: string;
  totalLines: number;
  path: string | undefined;
  leaseSource: LeaseSpanSourceFactory | undefined;
}

function anchorWarning(anchor: string): string {
  return `[Window warning: Anchor '${anchor}' not found; window omitted]`;
}

/**
 * Resolve the admitted windows into plain line windows BEFORE the union merge (ADR-0029): an
 * anchor window centres on its lease's current line and clamps to the file, and an anchor that no
 * longer resolves (missing, retired, foreign, stale epoch, empty file) omits only its own window
 * with one warning in request order. The lease source is built lazily, and only when an anchor
 * window actually needs it.
 */
async function resolveWindows(
  requested: readonly RequestedWindow[],
  ctx: WindowResolveContext,
): Promise<WindowResolvePlan> {
  const resolved: ReadWindow[] = [];
  const warnings: string[] = [];
  let source: LeaseSpanSource | undefined;
  let sourceBuilt = false;
  for (const window of requested) {
    if (window.kind === "offset") {
      resolved.push({ offset: window.offset, limit: window.limit });
      continue;
    }
    if (ctx.totalLines === 0) {
      warnings.push(anchorWarning(window.anchor));
      continue;
    }
    if (!sourceBuilt) {
      sourceBuilt = true;
      if (ctx.path !== undefined && ctx.leaseSource !== undefined) {
        source = await ctx.leaseSource(ctx.path, ctx.normalized);
      }
    }
    const lease = source?.leaseFor(window.anchor);
    const line =
      lease === undefined || lease.retiredAt !== null
        ? undefined
        : source?.rebasedLineOf(lease.lineId);
    if (line === undefined) {
      warnings.push(anchorWarning(window.anchor));
      continue;
    }
    const start = Math.max(1, line - window.radius);
    const end = Math.min(ctx.totalLines, line + window.radius);
    resolved.push({ offset: start, limit: end - start + 1 });
  }
  return {
    windows: resolved.length > 0 ? resolved : undefined,
    warnings,
    omittedAll: resolved.length === 0 && warnings.length > 0,
  };
}

export function formatPaginationHint(
  startLine: number,
  endLine: number,
  totalLines: number,
  nextOffset: number,
  byteLimit?: number,
): string {
  const sizeSuffix = byteLimit !== undefined ? ` (${formatSize(byteLimit)} limit)` : "";
  return `[Showing lines ${startLine}-${endLine} of ${totalLines}${sizeSuffix}. Use offset=${nextOffset} to continue.]`;
}

function oversizedLineFacts(oversized: { lineNumber: number }[]): {
  lineLabel: string;
  verb: string;
  pronoun: "it" | "them";
} {
  const lineLabel =
    oversized.length === 1
      ? `Line ${oversized[0]!.lineNumber}`
      : `Lines ${oversized.map((row) => row.lineNumber).join(", ")}`;
  const verb = oversized.length === 1 ? "exceeds" : "exceed";
  const pronoun = oversized.length === 1 ? "it" : "them";
  return { lineLabel, verb, pronoun };
}

function buildOversizedPreview(params: {
  rowSizes: { lineNumber: number; bytes: number }[];
  selected: string[];
  selectedHashes: string[];
  startLine: number;
  totalLines: number;
  /** The intrinsic per-line cap: a row longer than this is never rendered. */
  maxLineBytes: number;
  /** The response budget left for this page's rows: truncation stops here. */
  remainingBytes: number;
  maxTruncLines: number;
  hintRemainder?: boolean;
  /** Cite only the oversized rows the shown prefix reached (multi-window sections). */
  listedWithinShownPrefix?: boolean;
  verbatim: boolean;
}): {
  text: string;
  truncation?: TruncationResult;
  nextOffset?: number;
  served: ServedRow[];
  shown: ShownRow[];
} {
  const {
    rowSizes,
    selected,
    selectedHashes,
    startLine,
    totalLines,
    maxLineBytes,
    remainingBytes,
    maxTruncLines,
  } = params;
  const oversized = rowSizes.filter((row) => row.bytes > maxLineBytes);
  const rows = rowSizes.map((row, index) =>
    row.bytes > maxLineBytes
      ? oversizedRowPlaceholder(row)
      : fmtLines([selectedHashes[index]!], [selected[index]!], params.verbatim),
  );
  const skippedTruncation = truncateHead(rows.join("\n"), {
    maxBytes: remainingBytes,
    maxLines: maxTruncLines,
  });
  const shownRowCount =
    skippedTruncation.content === "" ? 0 : skippedTruncation.content.split("\n").length;
  const lastShownLine = shownRowCount > 0 ? startLine + shownRowCount - 1 : startLine - 1;
  const listed =
    params.listedWithinShownPrefix === true && shownRowCount > 0
      ? oversized.filter((row) => row.lineNumber < startLine + shownRowCount)
      : oversized;
  const { lineLabel, verb, pronoun } = oversizedLineFacts(listed);
  const warning =
    listed.length === 0
      ? undefined
      : `[${lineLabel} ${verb} the ${formatSize(maxLineBytes)} limit; the read tool cannot show ${pronoun}.]`;
  const warningBlock = warning === undefined ? "" : `\n\n${warning}`;
  let preview = skippedTruncation.content;
  let nextOffset: number | undefined;
  if (shownRowCount > 0 && skippedTruncation.truncated) {
    nextOffset = lastShownLine + 1;
    preview += `${warningBlock}\n\n${formatPaginationHint(startLine, lastShownLine, totalLines, nextOffset, skippedTruncation.maxBytes)}`;
  } else if (shownRowCount > 0 && params.hintRemainder !== false && lastShownLine < totalLines) {
    nextOffset = lastShownLine + 1;
    preview += `${warningBlock}\n\n${formatPaginationHint(startLine, lastShownLine, totalLines, nextOffset)}`;
  } else {
    preview += warningBlock;
  }
  const served: ServedRow[] = [];
  if (!params.verbatim) {
    for (let index = 0; index < shownRowCount; index++) {
      if (rowSizes[index]!.bytes <= maxLineBytes) {
        served.push({
          position: startLine - 1 + index,
          hash: selectedHashes[index]!,
        });
      }
    }
  }
  return {
    text: preview,
    truncation: skippedTruncation.truncated ? skippedTruncation : undefined,
    ...(nextOffset !== undefined ? { nextOffset } : {}),
    served,
    shown: shownOf(rowSizes, selected, startLine, shownRowCount, maxLineBytes, params.verbatim),
  };
}

function buildNormalPreview(params: {
  formatted: string;
  startLine: number;
  endIdx: number;
  totalLines: number;
  maxBytes: number;
  maxTruncLines: number;
  selected: string[];
  selectedHashes: string[];
  hintRemainder?: boolean;
  verbatim: boolean;
}): {
  preview: string;
  nextOffset?: number;
  truncation: ReturnType<typeof truncateHead>;
  served: ServedRow[];
  shown: ShownRow[];
} {
  const {
    formatted,
    startLine,
    endIdx,
    totalLines,
    maxBytes,
    maxTruncLines,
    selected,
    selectedHashes,
  } = params;
  const truncation = truncateHead(formatted, { maxBytes, maxLines: maxTruncLines });
  let preview = truncation.content;
  let nextOffset: number | undefined;
  if (truncation.truncated) {
    const endLineDisplay = startLine + truncation.outputLines - 1;
    nextOffset = endLineDisplay + 1;
    if (truncation.truncatedBy === "lines") {
      preview += `\n\n${formatPaginationHint(startLine, endLineDisplay, totalLines, nextOffset)}`;
    } else {
      preview += `\n\n${formatPaginationHint(startLine, endLineDisplay, totalLines, nextOffset, truncation.maxBytes)}`;
    }
  } else if (params.hintRemainder !== false && endIdx < totalLines) {
    nextOffset = endIdx + 1;
    preview += `\n\n${formatPaginationHint(startLine, endIdx, totalLines, nextOffset)}`;
  }
  const served: ServedRow[] = [];
  if (!params.verbatim) {
    for (let index = 0; index < truncation.outputLines; index++) {
      served.push({
        position: startLine - 1 + index,
        hash: selectedHashes[index]!,
      });
    }
  }
  return {
    preview,
    nextOffset,
    truncation,
    served,
    shown: shownOf(
      Array.from({ length: selected.length }, (_, index) => ({
        lineNumber: startLine + index,
        bytes: params.verbatim
          ? Buffer.byteLength(selected[index]!, "utf-8")
          : Buffer.byteLength(`${selectedHashes[index]!}${HASH_SEP}${selected[index]!}`, "utf-8"),
      })),
      selected,
      startLine,
      truncation.outputLines,
      maxBytes,
      params.verbatim,
    ),
  };
}

function windowHeader(startLine: number, endLine: number, totalLines: number): string {
  return `=== Lines ${startLine}-${endLine} of ${totalLines} ===`;
}

/** Render rows in the request's mode: anchored `HASH│content` rows, or plain text. */
function fmtLines(hashes: readonly string[], lines: readonly string[], verbatim: boolean): string {
  if (!verbatim) return fmtRegion([...hashes], [...lines]);
  const joined = lines.join("\n");
  return joined === "" && lines.length > 0 ? "[1 empty line]" : joined;
}

/** One row's rendered size — the verbatim budget excludes the anchor prefix by construction. */
function rowBytes(hash: string | undefined, line: string, verbatim: boolean): number {
  return Buffer.byteLength(verbatim ? line : `${hash}${HASH_SEP}${line}`, "utf-8");
}

/** The placeholder a row too long for the intrinsic cap renders as. */
function oversizedRowPlaceholder(row: { lineNumber: number; bytes: number }): string {
  return `[Line ${row.lineNumber}: ${formatSize(row.bytes)}; not shown.]`;
}

/** The rows a page rendered, in position order, as the card source. */
function shownOf(
  rowSizes: readonly { lineNumber: number; bytes: number }[],
  selected: readonly string[],
  startLine: number,
  shownRowCount: number,
  maxLineBytes: number,
  verbatim: boolean,
): ShownRow[] {
  const shown: ShownRow[] = [];
  for (let index = 0; index < shownRowCount; index++) {
    const row = rowSizes[index]!;
    const oversized = row.bytes > maxLineBytes;
    if (oversized && !verbatim) continue;
    shown.push({
      position: startLine - 1 + index,
      text: oversized ? oversizedRowPlaceholder(row) : selected[index]!,
    });
  }
  return shown;
}

/** One rendered section of a multi-window read: a merged run, or a window past EOF. */
type WindowPlan =
  | { kind: "run"; startLine: number; endLine: number; order: number }
  | { kind: "pastEof"; offset: number; order: number };

/**
 * Folds a `windows` request into the sections the preview renders: the requested line ranges
 * merge into their union, so every requested line renders — and is served — exactly once. Each
 * maximal contiguous span of that union is one run, carrying the smallest caller index that
 * contributed to it; ranges that touch coalesce, since no gap exists between them to frame.
 * A window past EOF contributes no interval and keeps its message at its caller slot, which
 * orders sections but never splits a run. Runs stay contiguous, so a section's rows are a single
 * slice and `startLine - 1 + index` still locates every row.
 */
function mergeWindowRuns(windows: readonly ReadWindow[], totalLines: number): WindowPlan[] {
  const intervals: { startLine: number; endLine: number; order: number }[] = [];
  const pastEof: WindowPlan[] = [];
  windows.forEach((window, order) => {
    if (window.offset > totalLines) {
      pastEof.push({ kind: "pastEof", offset: window.offset, order });
      return;
    }
    intervals.push({
      startLine: window.offset,
      endLine: Math.min(window.offset - 1 + window.limit, totalLines),
      order,
    });
  });
  intervals.sort((left, right) => left.startLine - right.startLine);
  const runs: WindowPlan[] = [];
  for (const interval of intervals) {
    const last = runs.at(-1);
    if (last?.kind === "run" && interval.startLine <= last.endLine + 1) {
      last.endLine = Math.max(last.endLine, interval.endLine);
      last.order = Math.min(last.order, interval.order);
      continue;
    }
    runs.push({ kind: "run", ...interval });
  }
  return [...runs, ...pastEof].sort((left, right) => left.order - right.order);
}

/**
 * Renders one window through the same oversized/truncation pipeline a single-window read uses, except
 * that the intrinsic per-line cap (`maxLineBytes`) and the shared response budget (`remainingBytes`)
 * stay separate: a recoverable row that misses the budget truncates or omits the section instead of
 * being mistaken for an oversized line. Only a row longer than the intrinsic cap is oversized, so its
 * placeholder and warning always cite that cap, never the budget the earlier sections spent.
 */
function buildWindowSection(params: {
  rowSizes: { lineNumber: number; bytes: number }[];
  selected: string[];
  selectedHashes: string[];
  startLine: number;
  endIdx: number;
  totalLines: number;
  /** The full single-read line cap, so a section classifies oversized lines like a lone read. */
  maxLineBytes: number;
  /** The response budget left for this section's rows. */
  remainingBytes: number;
  /** The line budget left for this section's rows. */
  remainingLines: number;
  verbatim: boolean;
}): { text: string; truncation?: TruncationResult; served: ServedRow[]; shown: ShownRow[] } {
  const {
    rowSizes,
    selected,
    selectedHashes,
    startLine,
    endIdx,
    totalLines,
    maxLineBytes,
    remainingBytes,
    remainingLines,
  } = params;
  const [firstRow] = rowSizes;
  if (firstRow !== undefined && firstRow.bytes <= maxLineBytes && firstRow.bytes > remainingBytes) {
    return {
      text: `[Section does not fit in the remaining ${formatSize(remainingBytes)} read budget; not shown. Re-read it on its own.]`,
      truncation: truncateHead(fmtLines(selectedHashes, selected, params.verbatim), {
        maxBytes: remainingBytes,
        maxLines: remainingLines,
      }),
      served: [],
      shown: [],
    };
  }
  if (rowSizes.some((row) => row.bytes > maxLineBytes)) {
    return buildOversizedPreview({
      rowSizes,
      selected,
      selectedHashes,
      startLine,
      totalLines,
      maxLineBytes,
      remainingBytes,
      maxTruncLines: remainingLines,
      hintRemainder: false,
      listedWithinShownPrefix: true,
      verbatim: params.verbatim,
    });
  }
  const normal = buildNormalPreview({
    formatted: fmtLines(selectedHashes, selected, params.verbatim),
    startLine,
    endIdx,
    totalLines,
    maxBytes: remainingBytes,
    maxTruncLines: remainingLines,
    selected,
    selectedHashes,
    hintRemainder: false,
    verbatim: params.verbatim,
  });
  return {
    text: normal.preview,
    truncation: normal.truncation.truncated ? normal.truncation : undefined,
    served: normal.served,
    shown: normal.shown,
  };
}

interface NoteResolution {
  clauses: readonly (string | undefined)[];
  failure?: SelectionNoteFailure;
}

/** Ask the note seam for one finished line per window; absent inputs are silence, never a fault. */
async function resolveNotes(
  note: SelectionNoteOptions | undefined,
  path: string | undefined,
  windows: readonly OffsetWindow[],
  totalLines: number,
  resolvedText: string,
): Promise<NoteResolution> {
  if (note === undefined || path === undefined || windows.length === 0)
    return { clauses: windows.map(() => undefined) };
  return selectionRangeNote({
    file: path,
    windows,
    totalLines,
    resolvedText,
    provider: note.provider,
    enabled: note.enabled,
  });
}

/** The finished line for one rendered page, or silence plus any fault the tool logs. */
async function pageNote(
  note: SelectionNoteOptions | undefined,
  path: string | undefined,
  startLine: number,
  endLine: number,
  totalLines: number,
  resolvedText: string,
): Promise<NoteResolution> {
  return resolveNotes(
    note,
    path,
    [{ offset: startLine, limit: endLine - startLine + 1 }],
    totalLines,
    resolvedText,
  );
}

/**
 * Multi-window read (one tool result, several requested line ranges). The ranges merge into their
 * union first (see `mergeWindowRuns`), so a line requested by several windows renders and is
 * served once and every header names the run it actually shows. Sections render in the order their
 * runs first appear in the request — that order is part of the request, so it is never sorted by
 * position — while every section draws on ONE shared byte/line budget so N windows cannot multiply
 * the auto-read budget by N. Rows are served only for the lines actually shown; because each
 * position belongs to exactly one run, the union's position record is injective by construction.
 */
async function buildWindowedPreview(params: {
  windows: ReadWindow[];
  /** Anchor-miss warnings, rendered as one leading block in request order. */
  warnings: readonly string[];
  allLines: string[];
  hashesForRange: (startLine: number, endLine: number) => string[];
  totalLines: number;
  /** The full single-read line cap, shared with every section's intrinsic oversized check. */
  maxLineBytes: number;
  maxTruncLines: number;
  verbatim: boolean;
  /** The absolute path the note names; undefined keeps every block silent. */
  path: string | undefined;
  /** The note seam's inputs; undefined or disabled keeps every block silent. */
  note: SelectionNoteOptions | undefined;
  resolvedText: string;
}): Promise<{
  text: string;
  truncation?: TruncationResult;
  served: ServedRow[];
  shown: ShownRow[];
  note?: string;
  noteFailure?: SelectionNoteFailure;
}> {
  const { windows, warnings, allLines, hashesForRange, totalLines, maxLineBytes, maxTruncLines } =
    params;
  const blocks: string[] = warnings.length > 0 ? [warnings.join("\n\n")] : [];
  const sections: string[] = [];
  const servedRows: ServedRow[] = [];
  const shownRows: ShownRow[] = [];
  let truncation: TruncationResult | undefined;
  let remainingBytes = maxLineBytes;
  let remainingLines = maxTruncLines;

  const plans = mergeWindowRuns(windows, totalLines);
  const runWindows: OffsetWindow[] = plans
    .filter((plan): plan is Extract<WindowPlan, { kind: "run" }> => plan.kind === "run")
    .map((plan) => ({ offset: plan.startLine, limit: plan.endLine - plan.startLine + 1 }));
  const notes = await resolveNotes(
    params.note,
    params.path,
    runWindows,
    totalLines,
    params.resolvedText,
  );
  let runIndex = 0;

  for (const plan of plans) {
    if (plan.kind === "pastEof") {
      sections.push(
        `Offset ${plan.offset} is beyond end of file (${totalLines} lines total). Use offset=1 to read from the start, or offset=${totalLines} to read the last line.`,
      );
      continue;
    }
    const header = windowHeader(plan.startLine, plan.endLine, totalLines);
    const selected = allLines.slice(plan.startLine - 1, plan.endLine);
    const selectedHashes = hashesForRange(plan.startLine, plan.endLine);
    if (remainingBytes <= 0 || remainingLines <= 0) {
      sections.push(
        `${header}\n[Read budget exhausted; this section is not shown. Re-read it on its own.]`,
      );
      const skipped = truncateHead(fmtLines(selectedHashes, selected, params.verbatim), {
        maxBytes: Math.max(0, remainingBytes),
        maxLines: Math.max(0, remainingLines),
      });
      if (truncation === undefined && skipped.truncated) truncation = skipped;
      continue;
    }
    const rowSizes = selected.map((line, index) => ({
      lineNumber: plan.startLine + index,
      bytes: rowBytes(selectedHashes[index], line, params.verbatim),
    }));
    const built = buildWindowSection({
      rowSizes,
      selected,
      selectedHashes,
      startLine: plan.startLine,
      endIdx: plan.endLine,
      totalLines,
      maxLineBytes,
      remainingBytes,
      remainingLines,
      verbatim: params.verbatim,
    });
    const clause = notes.clauses[runIndex++]!;
    const section = `${header}\n${built.text}`;
    sections.push(clause === undefined ? section : `${clause}\n${section}`);
    for (const row of built.served) servedRows.push(row);
    for (const row of built.shown) shownRows.push(row);
    remainingLines -= built.text === "" ? 0 : built.text.split("\n").length;
    remainingBytes -= Buffer.byteLength(`${built.text}${header}`, "utf-8");
    if (truncation === undefined && built.truncation) truncation = built.truncation;
  }

  const pageNote = notes.clauses.find((clause) => clause !== undefined);
  return {
    text: [...blocks, ...sections].join("\n\n"),
    ...(truncation ? { truncation } : {}),
    ...(pageNote === undefined ? {} : { note: pageNote }),
    ...(notes.failure === undefined ? {} : { noteFailure: notes.failure }),
    served: [...servedRows].sort((left, right) => left.position - right.position),
    shown: [...shownRows].sort((left, right) => left.position - right.position),
  };
}

/** The inline warning an outline read leaves when the caller also named windows or a page. */
export const OUTLINE_IGNORED_WINDOWS_WARNING =
  "[Window warning: caller windows ignored in outline mode]";

/** What an outline serves when the seam answered nothing, declined, or was cold. */
export const NO_SYMBOLS_FOUND = "[No symbols found.]";

/** The outline page's decided plan: sorted declaration lines plus the facts the banner states. */
export interface OutlineRequest {
  /** Sorted, deduped 1-indexed declaration lines; one single-line window per line. */
  readonly lines: readonly number[];
  /** Row header per declaration line (`[L<n> · ...]`), rendered before its anchored row. */
  readonly headers: ReadonlyMap<number, string>;
  /** Symbols the provider answered (a line shared by two symbols still counts twice). */
  readonly symbolCount: number;
  /** True when the caller named windows, offset or limit and the mode overrode them. */
  readonly ignoredCallerWindows: boolean;
  /** The path as the caller named it, so the banner and the card label agree. */
  readonly label: string;
}

/** Whether the caller actually named windows; `undefined` and `[]` both mean none. */
function namedCallerWindows(windows: unknown): boolean {
  if (windows === undefined) return false;
  if (Array.isArray(windows)) return windows.length > 0;
  return true;
}

/** Ask the provider's outline seam for declaration lines; any answer is silence, never a fault. */
async function outlineRequestFor(
  provider: SpanProvider | undefined,
  file: string,
  label: string,
  opts: { windows?: unknown; offset?: number; limit?: number },
): Promise<OutlineRequest> {
  const ignoredCallerWindows =
    namedCallerWindows(opts.windows) || opts.offset !== undefined || opts.limit !== undefined;
  const seam = outlineSeamOf(provider);
  let symbols: readonly OutlineSymbol[] = [];
  if (seam !== undefined) {
    try {
      symbols = await seam(file);
    } catch {
      symbols = [];
    }
  }
  const lines = new Set<number>();
  const headers = new Map<number, string>();
  const seenLines = new Set<number>();
  for (const symbol of symbols) {
    if (!Number.isInteger(symbol.line) || symbol.line < 1) continue;
    lines.add(symbol.line);
    if (seenLines.has(symbol.line)) continue;
    seenLines.add(symbol.line);
    if (typeof symbol.kind === "string") {
      headers.set(symbol.line, formatOutlineRowHeader(symbol));
    }
  }
  return {
    lines: [...lines].sort((left, right) => left - right),
    headers,
    symbolCount: symbols.length,
    ignoredCallerWindows,
    label,
  };
}

/** The one leading outline line; it replaces every per-row `=== Lines a-b of N ===` tick. */
function outlineBanner(outline: OutlineRequest, totalLines: number, foldedRegions: number): string {
  return `◤ outline · ${outline.label} · ${outline.symbolCount} symbols in ${totalLines} lines · ${foldedRegions} folded regions`;
}

/**
 * The outline page: the banner, then one leased single-line row per declaration line, then an
 * honest truncation notice when the shared budget cut the set. No per-row ticks and no note.
 */
async function buildOutlinePage(
  text: string,
  outline: OutlineRequest,
  fileHashes: string[] | undefined,
  path: string | undefined,
  maxLineBytes: number,
  maxTruncLines: number,
): Promise<{
  text: string;
  truncation?: TruncationResult;
  served: ServedRow[];
  shown: ShownRow[];
  note?: string;
}> {
  const allLines = visLines(text);
  const totalLines = allLines.length;
  const badges = outline.ignoredCallerWindows ? [OUTLINE_IGNORED_WINDOWS_WARNING] : [];
  const lines = outline.lines.filter(
    (line) => Number.isInteger(line) && line >= 1 && line <= totalLines,
  );
  if (lines.length === 0) {
    return { text: [...badges, NO_SYMBOLS_FOUND].join("\n\n"), served: [], shown: [] };
  }

  const allHashes =
    fileHashes ?? (await (path === undefined ? lineHashes(text) : lineHashes(text, path)));
  const oversized = new Map<number, number>();
  const rows = lines.map((line) => {
    const hash = allHashes[line - 1]!;
    const bytes = rowBytes(hash, allLines[line - 1]!, false);
    if (bytes > maxLineBytes) oversized.set(line, bytes);
    return bytes > maxLineBytes
      ? oversizedRowPlaceholder({ lineNumber: line, bytes })
      : `${hash}${HASH_SEP}${allLines[line - 1]!}`;
  });
  const truncation = truncateHead(rows.join("\n"), {
    maxBytes: maxLineBytes,
    maxLines: maxTruncLines,
  });
  const shownRows = truncation.firstLineExceedsLimit ? 0 : truncation.outputLines;
  const served: ServedRow[] = [];
  const shown: ShownRow[] = [];
  const rendered: string[] = [];
  for (let index = 0; index < shownRows; index++) {
    const line = lines[index]!;
    shown.push({ position: line - 1, text: rows[index]! });
    const header = outline.headers.get(line);
    if (header !== undefined) rendered.push(header);
    rendered.push(rows[index]!);
    if (!oversized.has(line)) served.push({ position: line - 1, hash: allHashes[line - 1]! });
  }

  const foldedRegions = outlineFoldRangesOf(served.map((row) => row.position + 1)).length;
  const banner = outlineBanner(outline, totalLines, foldedRegions);
  const page = [banner, ...rendered];
  if (truncation.truncated) {
    page.push(
      `[Outline truncated at the read budget: ${shownRows} of ${lines.length} declaration lines shown. Use mode "served" with offset/limit to read more.]`,
    );
  }
  return {
    text: [...badges, page.join("\n")].join("\n\n"),
    ...(truncation.truncated ? { truncation } : {}),
    served,
    shown,
    note: banner,
  };
}

function slicePrecomputedHashes(
  hashRanges: readonly WindowAnchorRange[] | undefined,
  hashes: readonly string[] | undefined,
  startLine: number,
  endLine: number,
): string[] | undefined {
  if (hashRanges !== undefined) {
    const out: string[] = [];
    for (const range of hashRanges) {
      const from = Math.max(startLine, range.startLine);
      const to = Math.min(endLine, range.endLine);
      if (from > to) continue;
      const offset = from - range.startLine;
      out.push(...range.hashes.slice(offset, offset + (to - from + 1)));
    }
    return out;
  }
  return hashes === undefined ? undefined : hashes.slice(startLine - 1, endLine);
}

export async function fmtReadPreview(
  text: string,
  options: {
    offset?: number;
    limit?: number;
    windows?: unknown;
    /** Resolve `around_anchor` windows through the shared read-only lease source. */
    leaseSource?: LeaseSpanSourceFactory;
    /** The note seam's inputs; absent means no note. */
    note?: SelectionNoteOptions;
    /** The outline plan; when present it replaces every other selection rule. */
    outline?: OutlineRequest;
    /** true renders plain rows: no anchors, nothing served, prefix-free size accounting. */
    verbatim?: boolean;
    /** Precomputed visible-line total of `text`; skips the preview's own full line split. */
    lineCount?: number;
    /** Window-scoped anchors for a warm stat read; slices replace complete `precomputedHashes`. */
    hashRanges?: readonly WindowAnchorRange[];
  },
  precomputedHashes?: string[],
  path?: string,
  maxLineBytes = MAX_READ_LINE_BYTES,
  maxTruncLines = DEFAULT_MAX_LINES,
  precomputedTotalLines?: number,
): Promise<{
  text: string;
  truncation?: TruncationResult;
  nextOffset?: number;
  served: ServedRow[];
  shown: ShownRow[];
  note?: string;
  noteFailure?: SelectionNoteFailure;
}> {
  const totalLines =
    text.length === 0 ? 0 : (precomputedTotalLines ?? options.lineCount ?? visibleLineCount(text));
  if (options.outline !== undefined) {
    return buildOutlinePage(
      text,
      options.outline,
      precomputedHashes,
      path,
      maxLineBytes,
      maxTruncLines,
    );
  }
  const startLine = normPosInt(options.offset, "offset") ?? 1;
  const verbatim = options.verbatim === true;
  const noteInput = verbatim ? undefined : options.note;
  const requested = admitWindows(options.windows);
  const plan = hasRequestedWindows(requested)
    ? await resolveWindows(requested, {
        normalized: text,
        totalLines,
        path,
        leaseSource: options.leaseSource,
      })
    : undefined;
  const leading = plan?.warnings ?? [];
  if (plan?.omittedAll) {
    return { text: leading.join("\n\n"), served: [], shown: [] };
  }
  const lead = leading.length > 0 ? `${leading.join("\n\n")}\n\n` : "";
  if (totalLines === 0) {
    if (verbatim) return { text: `${lead}[File is empty.]`, served: [], shown: [] };
    const emptyStart = plan?.windows?.[0]?.offset ?? startLine;
    if (emptyStart === 1) {
      const allHashes =
        precomputedHashes ?? (await (path ? lineHashes(text, path) : lineHashes(text)));
      const emptyLineHash = allHashes[0]!;
      return {
        text: `${lead}${emptyLineHash}${HASH_SEP}\n[File is empty. Use edit to insert content.]`,
        served: [{ position: 0, hash: emptyLineHash }],
        shown: [],
      };
    }
    return {
      text: `${lead}Offset ${emptyStart} is beyond end of file (0 lines total). The file is empty. Use edit to insert content.`,
      served: [],
      shown: [],
    };
  }
  if (plan?.windows) {
    const allLines = visLines(text);
    const hashRanges = options.hashRanges;
    const fullHashes =
      hashRanges !== undefined
        ? undefined
        : (precomputedHashes ??
          (verbatim ? [] : await (path ? lineHashes(text, path) : lineHashes(text))));
    const hashesForRange = (startLine: number, endLine: number): string[] =>
      slicePrecomputedHashes(hashRanges, fullHashes, startLine, endLine) ?? [];
    return buildWindowedPreview({
      windows: plan.windows,
      warnings: leading,
      allLines,
      hashesForRange,
      totalLines,
      maxLineBytes,
      maxTruncLines,
      verbatim,
      path,
      note: noteInput,
      resolvedText: text,
    });
  }
  if (startLine > totalLines) {
    return {
      text: `Offset ${startLine} is beyond end of file (${totalLines} lines total). Use offset=1 to read from the start, or offset=${totalLines} to read the last line.`,
      served: [],
      shown: [],
    };
  }
  const limit = normPosInt(options.limit, "limit");
  const endIdx = limit ? Math.min(startLine - 1 + limit, totalLines) : totalLines;
  const selected = sliceVisLines(text, startLine - 1, endIdx);
  const hashRanges = options.hashRanges;
  const allHashes =
    hashRanges !== undefined
      ? undefined
      : (precomputedHashes ??
        (verbatim ? [] : await (path ? lineHashes(text, path) : lineHashes(text))));
  const selectedHashes = slicePrecomputedHashes(hashRanges, allHashes, startLine, endIdx) ?? [];
  const formatted = fmtLines(selectedHashes, selected, verbatim);
  const maxBytes = maxLineBytes;
  const rowSizes = selected.map((line, index) => ({
    lineNumber: startLine + index,
    bytes: rowBytes(selectedHashes[index], line, verbatim),
  }));
  if (rowSizes.some((row) => row.bytes > maxBytes)) {
    const oversized = buildOversizedPreview({
      rowSizes,
      selected,
      selectedHashes,
      startLine,
      totalLines,
      maxLineBytes: maxBytes,
      remainingBytes: maxBytes,
      maxTruncLines,
      verbatim,
    });
    const page = await pageNote(noteInput, path, startLine, endIdx, totalLines, text);
    return {
      ...oversized,
      ...(page.clauses[0] === undefined
        ? {}
        : { text: `${page.clauses[0]}\n${oversized.text}`, note: page.clauses[0] }),
      ...(page.failure === undefined ? {} : { noteFailure: page.failure }),
    };
  }
  const normal = buildNormalPreview({
    formatted,
    startLine,
    endIdx,
    totalLines,
    maxBytes,
    maxTruncLines,
    selected,
    selectedHashes,
    verbatim,
  });
  const page = await pageNote(noteInput, path, startLine, endIdx, totalLines, text);
  return {
    text: page.clauses[0] === undefined ? normal.preview : `${page.clauses[0]}\n${normal.preview}`,
    truncation: normal.truncation.truncated ? normal.truncation : undefined,
    ...(normal.nextOffset !== undefined ? { nextOffset: normal.nextOffset } : {}),
    ...(page.clauses[0] === undefined ? {} : { note: page.clauses[0] }),
    ...(page.failure === undefined ? {} : { noteFailure: page.failure }),
    served: normal.served,
    shown: normal.shown,
  };
}

export interface FileView {
  text: string;
  /**
   * Anchors this read resolved: all lines for full/cold reads, or the requested window ranges only
   * when `statWindow` is present (warm stat-hit chunk-range output).
   */
  hashes: string[];
  /** Present when `hashes` were validated from chunk range bytes against an existing stat snapshot. */
  statWindow?: StatWindowContext;
  served: ServedRow[];
  /** The rows the page rendered, post-cap and position-sorted — the card source for both modes. */
  shown: ShownRow[];
  absolutePath: string;
  truncation?: TruncationResult;
  nextOffset?: number;
  /** Chrome above the rows: the selection-range note or the outline banner; never a row. */
  note?: string;
  /** The note seam's fault, reported by the tool once per session; absence is silence. */
  noteFailure?: SelectionNoteFailure;
  /** Anchors this read's alignment retired; `read-and-serve` persists them after the serve write. */
  retiredHashes?: string[];
  /** Inherited line identities from the checksum-miss alignment, `null` for an unpaired line. */
  lineIds?: (number | null)[];
  /** Observed file version this read handed to the snapshot lookup; `read-and-serve` stamps it. */
  statKey?: string;
  /** Visible-line count of `normalized` (0 for an empty file). */
  lineCount: number;
  /**
   * The full-read verdict — computed HERE and nowhere else (ADR-0035).
   *
   * True only for an untruncated whole-file read: no `offset`, no `limit` and no requested windows
   * (`undefined`/`[]` both mean none, per `hasRequestedWindows`), and nothing cut by the render.
   * A page that happens to cover every line is still a page.
   *
   * WHY here: the request shape lives in this seam — the consumers of the verdict (session-view's
   * `recordServed`, read-and-serve's drift clear) see only rows, and any verdict re-derived from
   * rows says "full" for a page whose rows turn out dense.
   */
  fullRead: boolean;
  hadUtf8DecodeErrors: boolean;
  bom: string;
  originalEnding: LineEnding;
  /**
   * The RAW pre-image's terminator counts, carried out of `normFromText` where the bytes are
   * decoded (#169). Whole-file by construction, so a page or a window reports the same counts as
   * a full read; the read tier's mixed-EOL notice is derived from them, never re-counted.
   */
  endingCounts: LineEndingCounts;
  normalized: string;
}

export interface PreviewOpts {
  offset?: number;
  limit?: number;
  /** FU-6 (2334352) + anchor windows: wins over offset/limit when non-empty; admitted downstream. */
  windows?: unknown;
  /** The note seam's inputs; absent means no note. */
  note?: SelectionNoteOptions;
}

export interface ReadViewOpts extends PreviewOpts {
  encoding?: string;
  signal?: AbortSignal;
  reservedHashes?: ReadonlySet<string>;
  retiredHashes?: ReadonlySet<string>;
  previous?: { content: string; hashes: string[]; removedHashes?: Set<string> };
  /** Observed file version; absent lets the read take its own from the IO seam. */
  statKey?: string;
  /** Resolve `around_anchor` windows through the shared read-only lease source. */
  leaseSource?: LeaseSpanSourceFactory;
  /** Render mode; absent means `served`. `verbatim` is hashless; `outline` ignores caller windows. */
  mode?: ReadMode;
}

async function observedStatKey(
  io: FileIO,
  absolutePath: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (typeof io.statVersion !== "function") return undefined;
  try {
    return await io.statVersion(absolutePath, signal);
  } catch {
    return undefined;
  }
}

function warmWindowRequestFor(
  opts: ReadViewOpts,
  modeName: string | undefined,
  verbatim: boolean,
): { startLine: number; endLine: number } | undefined {
  if (modeName === "outline" || verbatim) return undefined;
  if (namedCallerWindows(opts.windows)) return undefined;
  if (opts.offset === undefined && opts.limit === undefined) return undefined;
  if (opts.offset !== undefined && (!Number.isInteger(opts.offset) || opts.offset < 1)) {
    return undefined;
  }
  if (opts.limit !== undefined && (!Number.isInteger(opts.limit) || opts.limit < 1))
    return undefined;
  const startLine = opts.offset ?? 1;
  const endLine = opts.limit === undefined ? Number.MAX_SAFE_INTEGER : startLine - 1 + opts.limit;
  return { startLine, endLine };
}

export async function readView(
  io: FileIO,
  path: string,
  cwd: string,
  opts: ReadViewOpts = {},
): Promise<FileView> {
  const { signal } = opts;
  const verbatim = opts.mode === "verbatim";
  const modeName: string | undefined = opts.mode;
  const note = modeName === "verbatim" || modeName === "outline" ? undefined : opts.note;
  const absolutePath = await io.resolve(path, cwd, signal);
  const statKey = verbatim
    ? undefined
    : (opts.statKey ?? (await observedStatKey(io, absolutePath, signal)));
  const rawText = await io.readText(absolutePath, signal, opts.encoding);
  const baseLeaseSource = opts.leaseSource;
  let cachedLeaseNormalized: string | undefined;
  let cachedLeasePromise: Promise<LeaseSpanSource | undefined> | undefined;
  const leaseSource: LeaseSpanSourceFactory | undefined =
    baseLeaseSource === undefined
      ? undefined
      : (targetPath, normalized) => {
          if (cachedLeasePromise === undefined || cachedLeaseNormalized !== normalized) {
            cachedLeaseNormalized = normalized;
            cachedLeasePromise = baseLeaseSource(targetPath, normalized);
          }
          return cachedLeasePromise;
        };
  const resolveWarmWindows =
    modeName === "outline" || verbatim
      ? undefined
      : async (
          normalized: string,
          lineCount: number,
        ): Promise<readonly { startLine: number; endLine: number }[] | undefined> => {
          const requested = admitWindows(opts.windows);
          if (hasRequestedWindows(requested)) {
            const plan = await resolveWindows(requested, {
              normalized,
              totalLines: lineCount,
              path: absolutePath,
              leaseSource,
            });
            if (plan.omittedAll || plan.windows === undefined) return undefined;
            return plan.windows.map((window) => ({
              startLine: window.offset,
              endLine: Math.min(window.offset - 1 + window.limit, lineCount),
            }));
          }
          const single = warmWindowRequestFor(opts, modeName, verbatim);
          return single === undefined ? undefined : [single];
        };
  const {
    normalized,
    fileHashes,
    windowAnchors,
    statSnapshotHash,
    retiredHashes,
    lineIds,
    hadUtf8DecodeErrors,
    bom,
    originalEnding,
    endingCounts,
    lineCount,
  } = await normFromText({
    absolutePath,
    rawText,
    displayPath: path,
    signal,
    maxLines: SERVED_MAX_LINES,
    largeFileContext: "read",
    reservedHashes: opts.reservedHashes,
    retiredHashes: opts.retiredHashes,
    alignOnMiss: true,
    previous: opts.previous,
    ...(statKey === undefined ? {} : { statKey }),
    ...(resolveWarmWindows === undefined ? {} : { resolveWarmWindows }),
    hashless: verbatim,
  });
  const outline =
    modeName === "outline"
      ? await outlineRequestFor(opts.note?.provider, absolutePath, path, opts)
      : undefined;
  const r = await fmtReadPreview(
    normalized,
    {
      offset: opts.offset,
      limit: opts.limit,
      windows: opts.windows,
      leaseSource,
      verbatim,
      lineCount,
      ...(windowAnchors === undefined ? {} : { hashRanges: windowAnchors }),
      ...(note === undefined ? {} : { note }),
      ...(outline === undefined ? {} : { outline }),
    },
    fileHashes,
    absolutePath,
  );
  const admitted = modeName === "outline" ? undefined : admitWindows(opts.windows);
  const fullRead =
    modeName !== "outline" &&
    opts.offset === undefined &&
    opts.limit === undefined &&
    !hasRequestedWindows(admitted) &&
    !r.truncation?.truncated;
  const statWindow =
    windowAnchors === undefined || statSnapshotHash === undefined || statKey === undefined
      ? undefined
      : { snapshotHash: statSnapshotHash, statKey, lineCount, ranges: windowAnchors };
  return {
    text: r.text,
    hashes: fileHashes,
    ...(statWindow === undefined ? {} : { statWindow }),
    served: r.served,
    shown: r.shown,
    absolutePath,
    truncation: r.truncation,
    nextOffset: r.nextOffset,
    ...(r.note === undefined ? {} : { note: r.note }),
    ...(r.noteFailure === undefined ? {} : { noteFailure: r.noteFailure }),
    fullRead,
    hadUtf8DecodeErrors,
    bom,
    originalEnding,
    endingCounts,
    normalized,
    lineCount,
    ...(retiredHashes === undefined ? {} : { retiredHashes }),
    ...(lineIds === undefined ? {} : { lineIds }),
    ...(statKey === undefined ? {} : { statKey }),
  };
}
