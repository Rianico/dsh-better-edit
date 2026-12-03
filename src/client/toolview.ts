/**
 * Browser-safe card models: the key/priority decisions, the chat/details row caps, the render-site
 * labels, and the pure metadata-to-card mappings. The edit card is a composed row (summary + one
 * section per file + a client line clamp over the server's rows); the read card is still the host
 * `ReadBlock`. No host or React import, so the client bundle carries only this module and the
 * narrowers it reuses.
 */
import { narrowEditPresentation, narrowReadPresentation } from "../presentation-meta.js";
import type { EditRow } from "../presentation-meta.js";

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
export interface EditCardSummary {
  path?: string;
  fileCount: number;
  added?: number;
  removed?: number;
}

/** One file's block in the expanded body: its path, its own totals and the rows to render. */
export interface EditCardSection {
  path: string;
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
}

/** The composed row starts collapsed: the header carries the path, the body carries the diff. */
export const EDIT_CARD_DEFAULT_OPEN = false;

export interface EditCardSlice {
  head: EditRow[];
  tail: EditRow[];
  fold?: string;
}

/**
 * Clamp a file's rows to `maxLines` by keeping both ends and folding the middle into one notice. A
 * cap below 2 cannot show both ends, so the rows pass whole rather than half-rendered.
 */
export function editCardSlice(rows: readonly EditRow[], maxLines: number): EditCardSlice {
  if (rows.length <= maxLines || maxLines < 2) return { head: [...rows], tail: [] };
  const headLen = Math.ceil(maxLines / 2);
  const tailLen = maxLines - headLen;
  const hidden = rows.length - maxLines;
  return {
    head: rows.slice(0, headLen),
    tail: rows.slice(rows.length - tailLen),
    fold: `Show ${hidden} more diff lines (lines ${headLen + 1}–${rows.length - tailLen})`,
  };
}

/** Map persisted `edit` metadata to the composed row; `undefined` declines to the generic row. */
export function editCardModel(
  meta: unknown,
  surface: EditCardSurface = "chat",
): EditCardModel | undefined {
  const presentation = narrowEditPresentation(meta);
  if (presentation === undefined || presentation.diffs.length === 0) return undefined;
  const maxLines = surface === "details" ? DETAILS_DIFF_MAX_LINES : CHAT_DIFF_MAX_LINES;
  if (presentation.diffs.length === 1) {
    const [single] = presentation.diffs;
    return {
      summary: { path: single.path, fileCount: 1, added: single.added, removed: single.removed },
      sections: [{ ...single, showHeader: false }],
      maxLines,
    };
  }
  return {
    summary: { fileCount: presentation.diffs.length },
    sections: presentation.diffs.map((diff) => ({ ...diff, showHeader: true })),
    maxLines,
  };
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
