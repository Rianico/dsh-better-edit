/**
 * Fence-aware ATX heading sections for Markdown reads.
 * @module dsh-better-edit/selection-note/markdown-section
 */

import { splitVisibleLines } from "./text-lines.js";

interface MarkdownSection {
  /** 1-indexed heading line. */
  readonly start: number;
  /** 1-indexed last line before the next equal-or-higher heading, or EOF. */
  readonly end: number;
  /** Heading text, or `(untitled)` for an empty ATX heading. */
  readonly title: string;
}

/** One ATX heading in 1-indexed visible-line terms, with its section end. */
export interface MarkdownHeading {
  /** 1-indexed heading line. */
  readonly line: number;
  readonly level: number;
  /** Heading text, or `(untitled)` for an empty ATX heading. */
  readonly title: string;
  /** 1-indexed last line before the next equal-or-higher heading, or EOF. */
  readonly endLine: number;
}

interface Fence {
  readonly char: "`" | "~";
  readonly length: number;
}

const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

/**
 * Parse one ATX heading line with index scanning (CommonMark: 0-3 leading spaces, 1-6 `#`,
 * then end-of-line or space/tab before the title). Hand-scanned instead of a regex so a crafted
 * huge-whitespace line stays linear; closing-hash cleanup mirrors the trailing-hash rule.
 */
function atxHeading(line: string): { level: number; title: string } | null {
  let index = 0;
  while (line[index] === " ") index++;
  if (index > 3) return null;
  const levelStart = index;
  while (line[index] === "#") index++;
  const level = index - levelStart;
  if (level < 1 || level > 6) return null;
  if (index === line.length) return { level, title: "(untitled)" };
  if (line[index] !== " " && line[index] !== "\t") return null;
  while (line[index] === " " || line[index] === "\t") index++;
  const titleStart = index;
  let titleEnd = line.length;
  while (titleEnd > titleStart && (line[titleEnd - 1] === " " || line[titleEnd - 1] === "\t")) {
    titleEnd--;
  }
  let hashStart = titleEnd;
  while (hashStart > titleStart && line[hashStart - 1] === "#") hashStart--;
  if (
    hashStart < titleEnd &&
    hashStart > titleStart &&
    (line[hashStart - 1] === " " || line[hashStart - 1] === "\t")
  ) {
    let closingStart = hashStart;
    while (
      closingStart > titleStart &&
      (line[closingStart - 1] === " " || line[closingStart - 1] === "\t")
    ) {
      closingStart--;
    }
    titleEnd = closingStart;
  }
  const title = line.slice(titleStart, titleEnd).trim();
  return { level, title: title === "" ? "(untitled)" : title };
}

function fenceOpen(line: string): Fence | null {
  const match = FENCE_OPEN.exec(line);
  if (match === null) return null;
  const marker = match[1]!;
  const char = marker[0] as "`" | "~";
  const info = match[2] ?? "";
  if (char === "`" && info.includes("`")) return null;
  return { char, length: marker.length };
}

function fenceCloses(line: string, fence: Fence): boolean {
  const match = FENCE_CLOSE.exec(line);
  if (match === null) return false;
  const marker = match[1]!;
  return marker[0] === fence.char && marker.length >= fence.length;
}

function hasSetextHeading(lines: readonly string[], index: number): boolean {
  if (index === 0 || !SETEXT_UNDERLINE.test(lines[index]!)) return false;
  const previous = lines[index - 1]!;
  if (FENCE_OPEN.test(previous) || FENCE_CLOSE.test(previous)) return false;
  return (
    previous.trim() !== "" && atxHeading(previous) === null && !SETEXT_UNDERLINE.test(previous)
  );
}

/**
 * Every ATX heading outside fences and leading YAML frontmatter, in line order, or null when the
 * strict outline scan refuses the file (a Setext heading anywhere, an unclosed fence, or unclosed
 * leading frontmatter). A file with no ATX heading scans to an empty list. Each heading carries its
 * section end: the last line before the next equal-or-higher heading, or EOF.
 */
export function listMarkdownHeadings(text: string): readonly MarkdownHeading[] | null {
  const lines = splitVisibleLines(text);
  return scanMarkdownHeadings(lines, true);
}

function scanMarkdownHeadings(
  lines: readonly string[],
  strictFrontmatter: boolean,
): readonly MarkdownHeading[] | null {
  let scanStart = 0;
  if (lines[0]?.trim() === "---") {
    const close = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
    if (close > 0) {
      scanStart = close + 1;
    } else if (strictFrontmatter) {
      return null;
    }
  }

  const found: Array<{ line: number; level: number; title: string }> = [];
  let fence: Fence | null = null;
  for (let index = scanStart; index < lines.length; index++) {
    const line = lines[index]!;
    if (fence !== null) {
      if (fenceCloses(line, fence)) fence = null;
      continue;
    }
    const opening = fenceOpen(line);
    if (opening !== null) {
      fence = opening;
      continue;
    }
    if (hasSetextHeading(lines, index)) return null;
    const heading = atxHeading(line);
    if (heading !== null) found.push({ line: index + 1, ...heading });
  }
  if (fence !== null) return null;

  return found.map((heading, index) => {
    let endLine = lines.length;
    for (let next = index + 1; next < found.length; next++) {
      if (found[next]!.level <= heading.level) {
        endLine = found[next]!.line - 1;
        break;
      }
    }
    return { ...heading, endLine };
  });
}

/**
 * The deepest ATX section containing the requested 1-indexed window, or null when the file has no
 * usable section (no heading, Setext heading, unclosed fence, pre-heading probe, or a request that
 * spans sections). A leading `---` with no closing delimiter scans from line 1, preserving the
 * selection-range note's pre-outline tolerance; the outline heading lister refuses that file.
 */
export function findMarkdownSection(
  text: string,
  requestedStart: number,
  requestedEnd: number,
): MarkdownSection | null {
  const lines = splitVisibleLines(text);
  if (requestedStart < 1 || requestedEnd < requestedStart || requestedEnd > lines.length)
    return null;
  const headings = scanMarkdownHeadings(lines, false);
  if (headings === null || headings.length === 0) return null;

  let best: MarkdownSection | null = null;
  for (const heading of headings) {
    const section = { start: heading.line, end: heading.endLine, title: heading.title };
    if (section.start > requestedStart || section.end < requestedEnd) continue;
    if (
      best === null ||
      section.end - section.start < best.end - best.start ||
      (section.end - section.start === best.end - best.start && section.start > best.start)
    ) {
      best = section;
    }
  }
  return best;
}
