/**
 * Browser-safe card models: the key/priority decisions, the chat/details row caps, the render-site
 * labels, and the pure metadata-to-card mappings. The edit card is a composed row (summary + one
 * section per file + a client line clamp over the server's rows); the read card is still the host
 * `ReadBlock`. No host or React import, so the client bundle carries only this module and the
 * narrowers it reuses.
 */
import { narrowEditPresentation, narrowReadPresentation } from "../presentation-meta.js";
import type { DiffHunk, EditRow, PresentationWarnings } from "../presentation-meta.js";

/**
 * The DOM view markers: one attribute carrying which branch drew the row. `diff`/`read` name the
 * card, `generic` marks a row that mounted without a card (a pending phase OR a declined result),
 * and the attribute's absence proves the view never mounted — the three-way distinction the live
 * checklist's selector needs, because a mounted-without-card row is otherwise a plain div
 * indistinguishable from one whose view never mounted at all.
 */
export const TOOLVIEW_VIEW_ATTRIBUTE = "data-dsh-better-edit-view";
export const TOOLVIEW_VIEW_MARKERS = { diff: "diff", read: "read", generic: "generic" } as const;
export type ToolviewView = keyof typeof TOOLVIEW_VIEW_MARKERS;
export const EDIT_TOOLVIEW_KEY = "edit";

/**
 * Cell shadowing rank (x-slots): ascending, default 0, the LOWEST live entry renders, and a
 * second registration at the same key + priority throws. The host FileMutationRow takes the
 * default 0, so -1 shadows it for the `edit` wire name; a distinct key would never render.
 */
export const EDIT_TOOLVIEW_PRIORITY = -1;

export const EDIT_TOOLVIEW_REGISTRATION = {
  name: "tool.call.toolview",
  key: EDIT_TOOLVIEW_KEY,
  priority: EDIT_TOOLVIEW_PRIORITY,
} as const;

export const CHAT_DIFF_MAX_LINES = 9;
export const DETAILS_DIFF_MAX_LINES = 16;

export type EditCardSurface = "chat" | "details";

/**
 * The collapsed header's content: the one path a single-file edit touched, or the file count for a
 * multi-file edit, plus per-file totals only when they describe a single file. A multi-file edit
 * never re-aggregates the per-file numbers the server already sent.
 */
/**
 * The collapsed header's content: the one path a single-file edit touched (full for the tooltip,
 * `displayPath` folded for the chip), or the file count for a multi-file edit, plus per-file
 * totals only when they describe a single file. A multi-file edit never re-aggregates the numbers
 * the server already sent.
 */
export interface EditCardSummary {
  path?: string;
  displayPath?: string;
  fileCount: number;
  added?: number;
  removed?: number;
}

/** One file's block in the expanded body: its path, its folded chip text and the rows to render. */
export interface EditCardSection {
  path: string;
  displayPath: string;
  absolutePath: string;
  added: number;
  removed: number;
  rows: EditRow[];
  showHeader: boolean;
}

export interface EditCardModel {
  summary: EditCardSummary;
  sections: EditCardSection[];
  maxLines: number;
  dryRun: boolean;
  warnings: PresentationWarnings;
}

/** The composed row starts collapsed: the header carries the path, the body carries the diff. */
export const EDIT_CARD_DEFAULT_OPEN = false;

/** A refusal opens: the code, the nothing-written state and the remedy must be visible, not hidden. */
export const REFUSAL_DEFAULT_OPEN = true;

export interface EditCardSlice {
  head: EditRow[];
  tail: EditRow[];
  fold?: string;
}

/**
 * Clamp a file's rows to `maxLines` by keeping both ends and folding the middle into one notice. A
 * cap below 2 cannot show both ends, so the rows pass whole rather than half-rendered. A `sub`
 * row belongs to the row before it, so a boundary never splits the pair: the head absorbs a `sub`
 * at its edge, the tail reaches back to the sub's row, and a budget the pairs consume returns
 * every row unfolded.
 */
export function editCardSlice(rows: readonly EditRow[], maxLines: number): EditCardSlice {
  if (rows.length <= maxLines || maxLines < 2) return { head: [...rows], tail: [] };
  const half = Math.ceil(maxLines / 2);
  let headEnd = half;
  while (rows[headEnd]?.marker === "sub") headEnd++;
  let tailStart = rows.length - (maxLines - half);
  while (rows[tailStart]?.marker === "sub") tailStart--;
  if (tailStart - headEnd <= 0) return { head: [...rows], tail: [] };
  return {
    head: rows.slice(0, headEnd),
    tail: rows.slice(tailStart),
    fold: `Show ${tailStart - headEnd} more diff lines (lines ${headEnd + 1}–${tailStart})`,
  };
}

const ELLIPSIS = "…";
const LEADING_DOT_SEGMENT_RE = /^(?:\.\/|\.\\)/;
const LEADING_PARENT_RUN_RE = /^\.\.(?:[\\/]\.\.)*([\\/]|$)/;

/**
 * Fold a leading `..` run into one `…` for display only. The persisted `path` is the tooltip's full
 * value; this is the chip's text. Split on both separators (a Windows path can replay elsewhere),
 * match only whole `..` segments, and keep the separator that followed the run so `../` becomes
 * `…/`. A path with no leading `..` run — absolute, UNC, drive-relative, `~`-prefixed, already
 * folded, interior `..` — returns unchanged, including a leading `./` that has no run behind it.
 */
export function compactDisplayPath(path: string): string {
  let rest = path;
  while (LEADING_DOT_SEGMENT_RE.test(rest)) rest = rest.slice(2);
  const run = LEADING_PARENT_RUN_RE.exec(rest);
  if (run === null) return path;
  return `${ELLIPSIS}${run[1]}${rest.slice(run[0].length)}`;
}

export interface ChipPathParts {
  directory: string;
  filename: string;
}

/** Split a chip path at its last separator, so the directory can ellipsize and the name cannot. */
export function chipPathParts(displayPath: string): ChipPathParts {
  const separator = Math.max(displayPath.lastIndexOf("/"), displayPath.lastIndexOf("\\"));
  if (separator < 0) return { directory: "", filename: displayPath };
  return {
    directory: displayPath.slice(0, separator + 1),
    filename: displayPath.slice(separator + 1),
  };
}

function cardSection(diff: DiffHunk, showHeader: boolean): EditCardSection {
  return { ...diff, displayPath: compactDisplayPath(diff.path), showHeader };
}

/** Map persisted `edit` metadata to the composed row; `undefined` declines to the generic row. */
export function editCardModel(
  meta: unknown,
  surface: EditCardSurface = "chat",
): EditCardModel | undefined {
  const presentation = narrowEditPresentation(meta);
  if (presentation === undefined || presentation.diffs.length === 0) return undefined;
  const { dryRun, warnings } = presentation.presentationMeta;
  const maxLines = surface === "details" ? DETAILS_DIFF_MAX_LINES : CHAT_DIFF_MAX_LINES;
  if (presentation.diffs.length === 1) {
    const [single] = presentation.diffs;
    return {
      summary: {
        path: single.path,
        displayPath: compactDisplayPath(single.path),
        fileCount: 1,
        added: single.added,
        removed: single.removed,
      },
      sections: [cardSection(single, false)],
      maxLines,
      dryRun,
      warnings,
    };
  }
  return {
    summary: { fileCount: presentation.diffs.length },
    sections: presentation.diffs.map((diff) => cardSection(diff, true)),
    maxLines,
    dryRun,
    warnings,
  };
}

/**
 * The totals as the card states them: a landed edit reports what it wrote, a dry run reports what
 * it would have written, so the frame and the label cannot disagree.
 */
export function totalsLabel(added: number, removed: number, dryRun: boolean): string {
  const totals = `+${added} −${removed}`;
  return dryRun ? `would be ${totals}` : totals;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The joined `text` parts of a tool result block; anything else contributes nothing. */
export function contentText(block: unknown): string {
  if (!isRecord(block) || !Array.isArray(block.content)) return "";
  const parts: string[] = [];
  for (const part of block.content) {
    if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
      parts.push(part.text);
    }
  }
  return parts.join("\n");
}

/**
 * A reported refusal: the code the tool emitted, whether the tool stated nothing was written, and
 * the text verbatim. Nothing here is composed — an unrecognised or absent `[E_*]` token declines, so
 * the card can never name a code the tool did not send.
 */
export interface RefusalModel {
  code: string;
  nothingWritten: boolean;
  text: string;
}

const REFUSAL_CODE_RE = /\[(E_[A-Z0-9_]+)\]/;
const REFUSAL_NOTHING_WRITTEN_RE = /Nothing was written/i;
const WARNING_TOKEN_RE = /\[W_[A-Z0-9_]+\]/;

/** Map an error result block to the refusal row; `undefined` keeps the generic row. */
export function refusalModel(block: unknown): RefusalModel | undefined {
  if (!isRecord(block) || block.isError !== true) return undefined;
  const text = contentText(block);
  if (text === "") return undefined;
  const match = REFUSAL_CODE_RE.exec(text);
  if (match === null) return undefined;
  return { code: match[1]!, nothingWritten: REFUSAL_NOTHING_WRITTEN_RE.test(text), text };
}

/** The result lines that carry a `[W_*]` token, in the order the tool emitted them. */
export function warningLines(text: string): string[] {
  return text.split("\n").filter((line) => WARNING_TOKEN_RE.test(line));
}

/** True when an `edit` result has no renderable card and must take the generic/pending path. */
export function declinesEditCard(meta: unknown): boolean {
  return editCardModel(meta) === undefined;
}

export const READ_TOOLVIEW_KEY = "read";

/**
 * Same rank rule as edit: the built-in read row takes the default 0, so -1 shadows it for the
 * `read` wire name at the same key.
 */
export const READ_TOOLVIEW_PRIORITY = -1;

export const READ_TOOLVIEW_REGISTRATION = {
  name: "tool.call.toolview",
  key: READ_TOOLVIEW_KEY,
  priority: READ_TOOLVIEW_PRIORITY,
} as const;

export const CHAT_READ_MAX_LINES = 8;
export const DETAILS_READ_MAX_LINES = 16;

export interface ReadLine {
  number: number;
  text: string;
}

export interface ReadBlockLabels {
  codeLabel: string;
  wrapLabel: string;
  unwrapLabel: string;
  window: (shown: number, total: number) => string;
  copy: string;
  copied: string;
  collapseAria: string;
  expandAria: (hidden: number) => string;
  collapse: string;
  expand: (hidden: number) => string;
}

export const READ_BLOCK_LABELS: ReadBlockLabels = {
  codeLabel: "text",
  wrapLabel: "Wrap lines",
  unwrapLabel: "No wrap",
  window: (shown, total) => `showing ${shown} of ${total} lines`,
  copy: "Copy",
  copied: "Copied",
  collapseAria: "Collapse the read",
  expandAria: (hidden) => `Expand ${hidden} hidden lines`,
  collapse: "Collapse",
  expand: (hidden) => `Show ${hidden} more lines`,
};

export interface ReadCardModel {
  label: string;
  lines: ReadLine[];
  totalLines: number;
  lang?: string;
  /** Chrome above the rows; absent on every card with no note due. */
  note?: string;
  maxLines: number;
}

/** Map persisted `read` metadata to ReadBlock props; `undefined` declines to the generic row. */
export function readCardModel(
  meta: unknown,
  surface: EditCardSurface = "chat",
): ReadCardModel | undefined {
  const presentation = narrowReadPresentation(meta);
  if (presentation === undefined || presentation.lines.length === 0) return undefined;
  return {
    label: presentation.label,
    lines: presentation.lines,
    totalLines: presentation.totalLines,
    ...(presentation.lang === undefined ? {} : { lang: presentation.lang }),
    ...(presentation.note === undefined ? {} : { note: presentation.note }),
    maxLines: surface === "details" ? DETAILS_READ_MAX_LINES : CHAT_READ_MAX_LINES,
  };
}

/** True when a `read` result has no renderable card and must take the generic/pending path. */
export function declinesReadCard(meta: unknown): boolean {
  return readCardModel(meta) === undefined;
}

/** The settled, non-error result block, or undefined when the row must take the generic path. */
export function resultBlock(phase: string, block: unknown): Record<string, unknown> | undefined {
  if (phase !== "result") return undefined;
  if (typeof block !== "object" || block === null || Array.isArray(block)) return undefined;
  const record = block as Record<string, unknown>;
  if (record.isError === true) return undefined;
  return record;
}
