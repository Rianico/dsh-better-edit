/**
 * The persisted presentation contract for `edit` and `read`: the one owner of the version field,
 * the semantic payloads each tool carries on its canonical output value, and the narrowers a slot
 * view runs on cold replay (possibly against a card written by an older or newer build).
 *
 * The projection seam (`output.presentationMeta`) only ever sees `args` + the canonical value, so
 * the value is what must carry this data. Narrowing never throws and never guesses: an unknown
 * version, a foreign kind, or a malformed field is `undefined`.
 * @module dsh-better-edit/presentation-meta
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const PRESENTATION_META_VERSION = 2;

type PresentationKind = "diff" | "read";

interface PresentationMeta {
  version: number;
  kind: PresentationKind;
}

/**
 * One row of the diff the model received: the marker, the anchor when the tool served one for
 * that row, and the content. A `fold` row hides lines rather than naming one, and a `sub` row is
 * the caret disclosure line for its diff row's invisible code points; both carry the whole rendered
 * line as `text` and never an anchor.
 */
type EditRowMarker = " " | "+" | "-" | "fold" | "sub";
export interface EditRow {
  marker: EditRowMarker;
  anchor?: string;
  text: string;
}

/** The coded `[W_*]` notices the result carries, without opening the text. */
export interface PresentationWarnings {
  count: number;
  codes: string[];
}

interface EditPresentationMeta extends PresentationMeta {
  kind: "diff";
  dryRun: boolean;
  warnings: PresentationWarnings;
}
export interface DiffHunk {
  /** Workspace-relative path: the card's header chip, never the model's absolute form. */
  path: string;
  /** Absolute form of the same file, for a link target the host may need. */
  absolutePath: string;
  oldText: string | null;
  newText: string;
  /** The rows the model received for this file, in render order. */
  rows: EditRow[];
  added: number;
  removed: number;
}

export interface EditPresentation {
  diffs: DiffHunk[];
  presentationMeta: EditPresentationMeta;
}
export interface ReadLine {
  number: number;
  text: string;
}

export interface ReadPresentation {
  label: string;
  lines: ReadLine[];
  totalLines: number;
  lang?: string;
  /** Chrome above the rows: the selection-range note, or the outline banner. Never a row. */
  note?: string;
  presentationMeta: PresentationMeta;
}

export function buildEditPresentation(
  diffs: readonly DiffHunk[],
  input: { dryRun: boolean; warnings: readonly string[] },
): EditPresentation {
  return {
    diffs: [...diffs],
    presentationMeta: {
      version: PRESENTATION_META_VERSION,
      kind: "diff",
      dryRun: input.dryRun,
      warnings: summarizeWarnings(input.warnings),
    },
  };
}

export function buildReadPresentation(content: {
  label: string;
  lines: readonly ReadLine[];
  totalLines: number;
  lang?: string;
  note?: string;
}): ReadPresentation {
  return {
    label: content.label,
    lines: content.lines.map((line) => ({ number: line.number, text: detachString(line.text) })),
    totalLines: content.totalLines,
    ...(content.lang === undefined ? {} : { lang: content.lang }),
    ...(content.note === undefined ? {} : { note: content.note }),
    presentationMeta: { version: PRESENTATION_META_VERSION, kind: "read" },
  };
}

const WARNING_CODE_RE = /\[(W_[A-Z0-9_]+)\]/g;

/** Count the notices and collect their distinct codes; an uncoded notice still counts. */
function summarizeWarnings(warnings: readonly string[]): PresentationWarnings {
  const codes: string[] = [];
  const seen = new Set<string>();
  for (const warning of warnings) {
    for (const match of warning.matchAll(WARNING_CODE_RE)) {
      const code = match[1]!;
      if (seen.has(code)) continue;
      seen.add(code);
      codes.push(code);
    }
  }
  return { count: warnings.length, codes };
}

function narrowPresentationMeta(
  input: unknown,
  kind: PresentationKind,
): PresentationMeta | undefined {
  if (!isRecord(input)) return undefined;
  const meta = input.presentationMeta;
  if (!isRecord(meta)) return undefined;
  if (meta.version !== PRESENTATION_META_VERSION) return undefined;
  if (meta.kind !== kind) return undefined;
  return { version: PRESENTATION_META_VERSION, kind };
}

function narrowWarnings(input: unknown): PresentationWarnings | undefined {
  if (!isRecord(input)) return undefined;
  const { count, codes } = input;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0) return undefined;
  if (!Array.isArray(codes)) return undefined;
  const narrowed: string[] = [];
  for (const code of codes) {
    if (typeof code !== "string") return undefined;
    narrowed.push(code);
  }
  return { count, codes: narrowed };
}

function narrowEditMeta(input: unknown): EditPresentationMeta | undefined {
  if (!isRecord(input)) return undefined;
  if (narrowPresentationMeta(input, "diff") === undefined) return undefined;
  const meta = input.presentationMeta as Record<string, unknown>;
  if (typeof meta.dryRun !== "boolean") return undefined;
  const warnings = narrowWarnings(meta.warnings);
  if (warnings === undefined) return undefined;
  return { version: PRESENTATION_META_VERSION, kind: "diff", dryRun: meta.dryRun, warnings };
}

const EDIT_ROW_MARKERS: readonly string[] = [" ", "+", "-", "fold", "sub"];

function narrowRow(input: unknown): EditRow | undefined {
  if (!isRecord(input)) return undefined;
  const { marker, anchor, text } = input;
  if (typeof marker !== "string" || !EDIT_ROW_MARKERS.includes(marker)) return undefined;
  if (anchor !== undefined && typeof anchor !== "string") return undefined;
  if (typeof text !== "string") return undefined;
  if ((marker === "fold" || marker === "sub") && anchor !== undefined) return undefined;
  return {
    marker: marker as EditRowMarker,
    ...(anchor === undefined ? {} : { anchor }),
    text,
  };
}

function narrowCount(input: unknown): number | undefined {
  if (typeof input !== "number" || !Number.isInteger(input) || input < 0) return undefined;
  return input;
}

function narrowDiff(input: unknown, dryRun: boolean): DiffHunk | undefined {
  if (!isRecord(input)) return undefined;
  const { path, absolutePath, oldText, newText, rows: rawRows, added, removed } = input;
  if (typeof path !== "string" || typeof absolutePath !== "string") return undefined;
  if (oldText !== null && typeof oldText !== "string") return undefined;
  if (typeof newText !== "string") return undefined;
  const rowsCount = narrowCount(added);
  const removedCount = narrowCount(removed);
  if (rowsCount === undefined || removedCount === undefined) return undefined;
  if (!Array.isArray(rawRows)) return undefined;
  const rows: EditRow[] = [];
  for (const raw of rawRows) {
    const row = narrowRow(raw);
    if (row === undefined) return undefined;
    if (dryRun && row.anchor !== undefined) return undefined;
    rows.push(row);
  }
  return { path, absolutePath, oldText, newText, rows, added: rowsCount, removed: removedCount };
}

function narrowLine(input: unknown): ReadLine | undefined {
  if (!isRecord(input)) return undefined;
  const { number, text } = input;
  if (typeof number !== "number" || !Number.isInteger(number) || number < 1) return undefined;
  if (typeof text !== "string") return undefined;
  return { number, text };
}

export function narrowEditPresentation(input: unknown): EditPresentation | undefined {
  try {
    const presentationMeta = narrowEditMeta(input);
    if (presentationMeta === undefined || !isRecord(input)) return undefined;
    const rawDiffs = input.diffs;
    if (!Array.isArray(rawDiffs)) return undefined;
    const diffs: DiffHunk[] = [];
    for (const raw of rawDiffs) {
      const hunk = narrowDiff(raw, presentationMeta.dryRun);
      if (hunk === undefined) return undefined;
      diffs.push(hunk);
    }
    return { diffs, presentationMeta };
  } catch {
    return undefined;
  }
}

export function narrowReadPresentation(input: unknown): ReadPresentation | undefined {
  try {
    const presentationMeta = narrowPresentationMeta(input, "read");
    if (presentationMeta === undefined || !isRecord(input)) return undefined;
    const { label, totalLines, lang, note } = input;
    if (typeof label !== "string") return undefined;
    if (typeof totalLines !== "number" || !Number.isInteger(totalLines) || totalLines < 0) {
      return undefined;
    }
    if (lang !== undefined && typeof lang !== "string") return undefined;
    if (note !== undefined && typeof note !== "string") return undefined;
    const rawLines = input.lines;
    if (!Array.isArray(rawLines)) return undefined;
    const lines: ReadLine[] = [];
    for (const raw of rawLines) {
      const line = narrowLine(raw);
      if (line === undefined) return undefined;
      lines.push(line);
    }
    return {
      label,
      lines,
      totalLines,
      ...(lang === undefined ? {} : { lang }),
      ...(note === undefined ? {} : { note }),
      presentationMeta,
    };
  } catch {
    return undefined;
  }
}

const LANG_BY_EXTENSION: Record<string, string> = {
  ts: "ts",
  tsx: "tsx",
  js: "js",
  jsx: "jsx",
  mjs: "mjs",
  cjs: "cjs",
  json: "json",
  md: "md",
  py: "py",
  rs: "rs",
  go: "go",
  java: "java",
  c: "c",
  h: "h",
  cpp: "cpp",
  hpp: "hpp",
  cc: "cc",
  css: "css",
  scss: "scss",
  html: "html",
  sh: "sh",
  bash: "bash",
  yml: "yaml",
  yaml: "yaml",
  toml: "toml",
  sql: "sql",
  rb: "rb",
  php: "php",
  kt: "kt",
  swift: "swift",
  cs: "cs",
  xml: "xml",
  ini: "ini",
};

/** The card's language id for a path, or `undefined` when the extension is not a known one. */
export function langForPath(path: string): string | undefined {
  const dot = path.lastIndexOf(".");
  if (dot === -1) return undefined;
  return LANG_BY_EXTENSION[path.slice(dot + 1).toLowerCase()];
}

/** A standalone copy of `text` sharing no backing store with its source string. */
export function detachString(text: string): string {
  return Buffer.from(text, "utf16le").toString("utf16le");
}

/** `text` cut to at most `maxBytes` UTF-8 bytes on a code-point boundary. */
export function capReadLine(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf-8") <= maxBytes) return text;
  let bytes = 0;
  let capped = "";
  for (const ch of text) {
    const size = Buffer.byteLength(ch, "utf-8");
    if (bytes + size > maxBytes) break;
    bytes += size;
    capped += ch;
  }
  return capped;
}
