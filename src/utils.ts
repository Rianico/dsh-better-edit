import { DomainError } from "./domain-errors.js";

export function isRec(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeFilePath(record: Record<string, unknown>): void {
  if (typeof record.path !== "string" && typeof record.file_path === "string") {
    record.path = record.file_path;
    delete record.file_path;
  }
}

export function splitLines(text: string): string[] {
  if (text.length === 0) return [""];
  const lines = text.split("\n");
  return text.endsWith("\n") ? lines.slice(0, -1) : lines;
}

export function visLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split("\n");
  return text.endsWith("\n") ? lines.slice(0, -1) : lines;
}

export function visibleLineCount(text: string): number {
  if (text.length === 0) return 0;
  let count = 0;
  let at = text.indexOf("\n");
  while (at !== -1) {
    count++;
    at = text.indexOf("\n", at + 1);
  }
  return text.charCodeAt(text.length - 1) === 0x0a ? count : count + 1;
}

function sliceBound(index: number, total: number): number {
  if (Number.isNaN(index)) return 0;
  if (index === Infinity) return total;
  if (index === -Infinity) return 0;
  const truncated = Math.trunc(index);
  return truncated < 0 ? Math.max(total + truncated, 0) : Math.min(truncated, total);
}

export function sliceVisLines(text: string, startIndex: number, endIndex?: number): string[] {
  if (text.length === 0) return [];
  let start: number;
  let end: number;
  if (
    endIndex === undefined ||
    !Number.isFinite(startIndex) ||
    !Number.isFinite(endIndex) ||
    startIndex < 0 ||
    endIndex < 0
  ) {
    const total = visibleLineCount(text);
    start = sliceBound(startIndex, total);
    end = endIndex === undefined ? total : sliceBound(endIndex, total);
  } else {
    start = Math.trunc(startIndex);
    end = Math.trunc(endIndex);
  }
  if (end <= start) return [];
  const lines: string[] = [];
  let lineIndex = 0;
  let startAt = 0;
  while (lineIndex < end) {
    let endAt = text.indexOf("\n", startAt);
    if (endAt === -1) endAt = text.length;
    if (lineIndex >= start) lines.push(text.slice(startAt, endAt));
    lineIndex++;
    startAt = endAt + 1;
    if (endAt === text.length || startAt >= text.length) break;
  }
  return lines;
}

/**
 * Char offsets at which each visible line of `text` starts — the same line space as `visLines` and
 * `sliceVisLines` (LF-separated; a trailing newline is a sentinel, not an extra line; empty text
 * has no lines). `maxLineCount` bounds the walk to that many line starts, so a deep page never
 * scans past its own last line. One index can slice every range of the same decoded text.
 */
export function visLineStarts(text: string, maxLineCount?: number): number[] {
  const starts: number[] = [];
  if (text.length === 0) return starts;
  let pos = 0;
  for (;;) {
    starts.push(pos);
    if (maxLineCount !== undefined && starts.length >= maxLineCount) break;
    const nl = text.indexOf("\n", pos);
    if (nl === -1 || nl === text.length - 1) break;
    pos = nl + 1;
  }
  return starts;
}

/**
 * Slice visible lines from a precomputed `visLineStarts` index. Callers pass validated,
 * non-negative bounds (`endIndex <= starts.length`); `starts` must cover `endIndex + 1` when the
 * range stops before end of text. The result matches `sliceVisLines(text, startIndex, endIndex)`.
 */
export function sliceVisLinesAt(
  text: string,
  starts: readonly number[],
  startIndex: number,
  endIndex: number,
): string[] {
  if (endIndex <= startIndex) return [];
  const lines: string[] = [];
  const lastLineEnd = text.charCodeAt(text.length - 1) === 0x0a ? text.length - 1 : text.length;
  for (let index = startIndex; index < endIndex; index++) {
    const from = starts[index];
    if (from === undefined) break;
    const next = starts[index + 1];
    lines.push(text.slice(from, next === undefined ? lastLineEnd : next - 1));
  }
  return lines;
}

const validatedLineSlices = new WeakMap<object, readonly string[]>();

/**
 * Remember the visible lines a warm stat-window validation already sliced from the decoded text,
 * keyed by the range object that travels to the serve seam, so the canon extraction never
 * re-walks the same offsets. Side-table only: the range shape stays byte-identical for callers.
 */
export function attachValidatedLines<T extends object>(carrier: T, lines: readonly string[]): T {
  validatedLineSlices.set(carrier, lines);
  return carrier;
}

/** The validated lines attached to a range carrier, or undefined when none were recorded. */
export function validatedLinesOf<T extends object>(carrier: T): readonly string[] | undefined {
  return validatedLineSlices.get(carrier);
}

export function rejectUnknownFields(
  obj: Record<string, unknown>,
  allowed: Set<string>,
  label: string,
  hint?: string,
): void {
  const unknown = Object.keys(obj).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    const suffix = hint ? ` ${hint}` : "";
    throw new DomainError("E_BAD_PAYLOAD", {
      message: `${label} contains unknown or unsupported fields: ${unknown.join(", ")}.${suffix}`,
    });
  }
}

export function abortIf(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("Operation aborted");
}

export function errCode(error: unknown): string | undefined {
  if (error instanceof DomainError) return error.code;
  if (error instanceof Error) {
    return (error as NodeJS.ErrnoException).code;
  }
  return undefined;
}

export function lastNonEmptyIndex(lines: string[]): number {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i]!.length > 0) return i;
  }
  return -1;
}

export function firstNonEmptyIndex(lines: string[]): number {
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.length > 0) return i;
  }
  return -1;
}

export function lastNonEmpty(lines: string[]): string | undefined {
  const idx = lastNonEmptyIndex(lines);
  return idx >= 0 ? lines[idx] : undefined;
}

export function firstNonEmpty(lines: string[]): string | undefined {
  const idx = firstNonEmptyIndex(lines);
  return idx >= 0 ? lines[idx] : undefined;
}

export function clipLine(line: string, maxLen = 200): string {
  const flat = line.replace(/\n/g, "\\n");
  return flat.length > maxLen ? `${flat.slice(0, maxLen)}...` : flat;
}

const CODED_RE = /\[(E_[A-Z_]+)\]/;

/**
 * Structured bare-code read for any tool error: DomainError carrier first,
 * then the `[E_*]` message convention as a legacy fallback
 * registry members route the typed path; the regex is last resort).
 */
export function codeOf(error: unknown): string | undefined {
  if (error instanceof DomainError) return error.code;
  if (error instanceof Error) {
    const m = error.message.match(CODED_RE);
    if (m) return m[1]!;
  }
  return undefined;
}
