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

export const PRESENTATION_META_VERSION = 1;

export type PresentationKind = "diff" | "read";

export interface PresentationMeta {
  version: number;
  kind: PresentationKind;
}

export interface DiffHunk {
  path: string;
  oldText: string | null;
  newText: string;
}

export interface EditPresentation {
  diffs: DiffHunk[];
  presentationMeta: PresentationMeta;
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
  presentationMeta: PresentationMeta;
}

export function buildEditPresentation(diffs: readonly DiffHunk[]): EditPresentation {
  return {
    diffs: [...diffs],
    presentationMeta: { version: PRESENTATION_META_VERSION, kind: "diff" },
  };
}

export function buildReadPresentation(content: {
  label: string;
  lines: readonly ReadLine[];
  totalLines: number;
  lang?: string;
}): ReadPresentation {
  return {
    label: content.label,
    lines: [...content.lines],
    totalLines: content.totalLines,
    ...(content.lang === undefined ? {} : { lang: content.lang }),
    presentationMeta: { version: PRESENTATION_META_VERSION, kind: "read" },
  };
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

function narrowDiff(input: unknown): DiffHunk | undefined {
  if (!isRecord(input)) return undefined;
  const { path, oldText, newText } = input;
  if (typeof path !== "string") return undefined;
  if (oldText !== null && typeof oldText !== "string") return undefined;
  if (typeof newText !== "string") return undefined;
  return { path, oldText, newText };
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
    const presentationMeta = narrowPresentationMeta(input, "diff");
    if (presentationMeta === undefined || !isRecord(input)) return undefined;
    const rawDiffs = input.diffs;
    if (!Array.isArray(rawDiffs)) return undefined;
    const diffs: DiffHunk[] = [];
    for (const raw of rawDiffs) {
      const hunk = narrowDiff(raw);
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
    const { label, totalLines, lang } = input;
    if (typeof label !== "string") return undefined;
    if (typeof totalLines !== "number" || !Number.isInteger(totalLines) || totalLines < 0) {
      return undefined;
    }
    if (lang !== undefined && typeof lang !== "string") return undefined;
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
