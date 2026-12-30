import * as Diff from "diff";
import { DIFF_REMOVED_CAP, DIFF_REMOVED_EDGE } from "./constants.js";
import { lineHashesPure, ANCHOR_LEN, HASH_SEP } from "./hashline/index.js";
import { invisibleName, scanInvisibleLine } from "./invisible.js";
import type { ServedRow } from "./hashline/anchor-pipeline.js";
import type { EditRow } from "./presentation-meta.js";
export type LineEnding = "\r\n" | "\n" | "\r";

/** Terminator counts by kind: a CRLF pair counts once, never as CR plus LF. */
export interface LineEndingCounts {
  readonly crlf: number;
  readonly lf: number;
  readonly cr: number;
}

export function detectEnding(content: string): LineEnding {
  const lfIdx = content.indexOf("\n");
  if (lfIdx === -1) {
    return content.indexOf("\r") >= 0 ? "\r" : "\n";
  }
  const crlfIdx = content.indexOf("\r\n");
  if (crlfIdx === -1) return "\n";
  return crlfIdx < lfIdx ? "\r\n" : "\n";
}

export function toLF(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function restoreEndings(text: string, ending: LineEnding): string {
  if (ending === "\r\n") return text.replace(/\n/g, "\r\n");
  if (ending === "\r") return text.replace(/\n/g, "\r");
  return text;
}

export function stripBOM(content: string): { bom: string; text: string } {
  return content.startsWith("\uFEFF")
    ? { bom: "\uFEFF", text: content.slice(1) }
    : { bom: "", text: content };
}

const SUB_ROW_BYTE_CAP = 200;
const SUB_ROW_CARET = "\u25B2";

function hexToken(codePoint: number): string {
  return `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
}

function entryToken(codePoint: number): string {
  const name = invisibleName(codePoint);
  return name === undefined ? hexToken(codePoint) : `${hexToken(codePoint)} ${name}`;
}

/**
 * The sub-row is row-intrinsic: it lists only the in-scope code points of its own row, in column
 * order, with the direction word naming the row kind. The caret points at the first entry's
 * column; past the byte cap the caret and its padding are dropped rather than pointed at nothing,
 * while every entry keeps its column and full name.
 */
function subRowForLine(line: string, direction: "removed" | "added"): string | undefined {
  const found = scanInvisibleLine(line);
  if (found.length === 0) return undefined;
  const first = found[0]!;
  const entries = found
    .map((occurrence) => `col ${occurrence.column}: ${entryToken(occurrence.codePoint)}`)
    .join("; ");
  const body = `[${entries} ${direction}]`;
  const gutter = " ".repeat(ANCHOR_LEN + 1) + HASH_SEP;
  const caretForm = `${gutter}${" ".repeat(first.column - 1)}${SUB_ROW_CARET} ${body}`;
  if (Buffer.byteLength(caretForm, "utf-8") > SUB_ROW_BYTE_CAP) return `${gutter} ${body}`;
  return caretForm;
}

function fmtDiffLine(prefix: " " | "+" | "-", line: string, hash: string | undefined): string {
  if (hash === undefined) {
    return `${prefix}${" ".repeat(ANCHOR_LEN)}${HASH_SEP}${line}`;
  }
  return `${prefix}${hash}${HASH_SEP}${line}`;
}

interface PartLines {
  readonly count: number;
  lineAt(index: number): string;
}

type DiffPartLines =
  | { readonly kind: "context"; readonly lines: PartLines }
  | { readonly kind: "added" | "removed"; readonly lines: PartLines };

function linesRange(source: readonly string[], start: number, count: number): PartLines {
  return { count, lineAt: (index) => source[start + index]! };
}

function linesArray(lines: readonly string[]): PartLines {
  return linesRange(lines, 0, lines.length);
}

function formatRemovedLines(
  displayLines: PartLines,
  oldContentHashes: string[] | undefined,
  oldLineNum: number,
  served: readonly (string | null)[] | undefined,
  dryRun: boolean,
): { rows: EditRow[]; lines: string[]; nextOldLineNum: number; unservedRemovedLines: number[] } {
  const rows: EditRow[] = [];
  const lines: string[] = [];
  const unservedRemovedLines: number[] = [];
  let cursor = oldLineNum;
  const emit = (line: string): void => {
    const unserved = served?.[cursor - 1] === null;
    if (unserved) unservedRemovedLines.push(cursor);
    const hash = unserved ? undefined : oldContentHashes?.[cursor - 1];
    lines.push(fmtDiffLine("-", line, hash));
    rows.push({
      marker: "-",
      ...(hash === undefined || dryRun ? {} : { anchor: hash }),
      text: line,
    });
    const subRow = subRowForLine(line, "removed");
    if (subRow !== undefined) {
      lines.push(subRow);
      rows.push({ marker: "sub", text: subRow });
    }
    cursor++;
  };
  const count = displayLines.count;
  if (count <= DIFF_REMOVED_CAP) {
    for (let k = 0; k < count; k++) emit(displayLines.lineAt(k));
    return { rows, lines, nextOldLineNum: cursor, unservedRemovedLines };
  }
  const omitted = count - DIFF_REMOVED_EDGE * 2;
  for (let k = 0; k < DIFF_REMOVED_EDGE; k++) emit(displayLines.lineAt(k));
  let hiddenUnserved = 0;
  for (let line = cursor; line < cursor + omitted; line++) {
    if (served?.[line - 1] === null) {
      hiddenUnserved++;
      unservedRemovedLines.push(line);
    }
  }
  const unservedSuffix = hiddenUnserved > 0 ? ` (${hiddenUnserved} unserved)` : "";
  const fold = ` - ... [${omitted} lines deleted]${unservedSuffix} ...`;
  lines.push(fold);
  rows.push({ marker: "fold", text: fold });
  cursor += omitted;
  for (let k = count - DIFF_REMOVED_EDGE; k < count; k++) emit(displayLines.lineAt(k));
  return { rows, lines, nextOldLineNum: cursor, unservedRemovedLines };
}

/** The renderer's own line split: `split("\n")` with the trailing empty element dropped. */
function renderLines(content: string): string[] {
  const lines = content.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function renderLineCount(content: string): number {
  if (content === "") return 0;
  let count = 0;
  let index = content.indexOf("\n");
  while (index !== -1) {
    count++;
    index = content.indexOf("\n", index + 1);
  }
  return content.endsWith("\n") ? count : count + 1;
}

function pushAddedLines(
  displayLines: PartLines,
  effectiveNewHashes: string[],
  newLineNum: { value: number },
  output: string[],
  rows: EditRow[],
  servedRows: ServedRow[],
  dryRun: boolean,
): void {
  for (let k = 0; k < displayLines.count; k++) {
    const line = displayLines.lineAt(k);
    const hash = dryRun ? undefined : effectiveNewHashes[newLineNum.value - 1];
    output.push(fmtDiffLine("+", line, hash));
    rows.push({
      marker: "+",
      ...(hash === undefined ? {} : { anchor: hash }),
      text: line,
    });
    const subRow = subRowForLine(line, "added");
    if (subRow !== undefined) {
      output.push(subRow);
      rows.push({ marker: "sub", text: subRow });
    }
    if (hash !== undefined) {
      servedRows.push({ position: newLineNum.value - 1, hash });
    }
    newLineNum.value++;
  }
}

interface LineMatch {
  readonly oldIndex: number;
  readonly newIndex: number;
}

/**
 * Order-preserving greedy pairing of old lines to new lines by line identity. Old lines are walked
 * ascending and each takes the earliest still-unclaimed new index after the previous match, so the
 * result is a monotone alignment: every matched index pair is used at most once.
 */
function matchLinesByAnchor(
  oldLines: readonly string[],
  newLines: readonly string[],
  oldHashes: readonly string[],
  newHashes: readonly string[],
): LineMatch[] {
  const newIndexesByHash = new Map<string, number[]>();
  for (let j = 0; j < newHashes.length; j++) {
    const hash = newHashes[j]!;
    const indexes = newIndexesByHash.get(hash);
    if (indexes === undefined) newIndexesByHash.set(hash, [j]);
    else indexes.push(j);
  }
  const matches: LineMatch[] = [];
  let lastNewIndex = -1;
  for (let i = 0; i < oldHashes.length; i++) {
    const candidates = newIndexesByHash.get(oldHashes[i]!);
    if (candidates === undefined) continue;
    const newIndex = candidates.find((j) => j > lastNewIndex && newLines[j] === oldLines[i]);
    if (newIndex === undefined) continue;
    matches.push({ oldIndex: i, newIndex });
    lastNewIndex = newIndex;
  }
  return matches;
}

function partsDisagreeByAnchor(
  parts: readonly DiffPartLines[],
  oldHashes: readonly string[],
  newHashes: readonly string[],
): boolean {
  let oldIndex = 0;
  let newIndex = 0;
  for (const part of parts) {
    const count = part.lines.count;
    if (part.kind === "added") {
      newIndex += count;
    } else if (part.kind === "removed") {
      oldIndex += count;
    } else {
      for (let k = 0; k < count; k++) {
        if (oldHashes[oldIndex] !== newHashes[newIndex]) return true;
        oldIndex++;
        newIndex++;
      }
    }
  }
  return false;
}

function rebuildParts(
  oldLines: readonly string[],
  newLines: readonly string[],
  matches: readonly LineMatch[],
): DiffPartLines[] {
  const parts: DiffPartLines[] = [];
  let oldCursor = 0;
  let newCursor = 0;
  let contextStart = 0;
  let contextCount = 0;
  const flushContext = (): void => {
    if (contextCount === 0) return;
    parts.push({ kind: "context", lines: linesRange(oldLines, contextStart, contextCount) });
    contextCount = 0;
  };
  for (const match of matches) {
    if (match.oldIndex > oldCursor) {
      flushContext();
      parts.push({
        kind: "removed",
        lines: linesRange(oldLines, oldCursor, match.oldIndex - oldCursor),
      });
    }
    if (match.newIndex > newCursor) {
      flushContext();
      parts.push({
        kind: "added",
        lines: linesRange(newLines, newCursor, match.newIndex - newCursor),
      });
    }
    if (contextCount === 0) contextStart = match.oldIndex;
    contextCount++;
    oldCursor = match.oldIndex + 1;
    newCursor = match.newIndex + 1;
  }
  flushContext();
  if (oldCursor < oldLines.length) {
    parts.push({
      kind: "removed",
      lines: linesRange(oldLines, oldCursor, oldLines.length - oldCursor),
    });
  }
  if (newCursor < newLines.length) {
    parts.push({
      kind: "added",
      lines: linesRange(newLines, newCursor, newLines.length - newCursor),
    });
  }
  return parts;
}

/**
 * Anchor refinement of the text diff (#151). A context pairing is valid only when both sides name
 * the SAME line identity: Myers pairs byte-identical lines by position, so two equal `dup` lines are
 * interchangeable to it — but not to the anchors, where the replaced line's anchor is retired and the
 * survivor keeps its own. Line identity therefore refines the text pairing, never the reverse.
 *
 * Returns `parts` untouched when no context pair disagrees on identity, and also when nothing matches
 * at all — a rewrite retires every identity, so the text diff is already the best projection there.
 */
function refinePartsByAnchor(
  parts: readonly DiffPartLines[],
  oldLines: readonly string[],
  newLines: readonly string[],
  oldHashes: readonly string[],
  newHashes: readonly string[],
): readonly DiffPartLines[] {
  if (!partsDisagreeByAnchor(parts, oldHashes, newHashes)) return parts;
  const matches = matchLinesByAnchor(oldLines, newLines, oldHashes, newHashes);
  if (matches.length === 0) return parts;
  return rebuildParts(oldLines, newLines, matches);
}

function myersPartsToLines(
  parts: readonly Diff.Change[],
  aligned: boolean,
  oldLines: readonly string[],
  newLines: readonly string[],
  oldStart: number,
  newStart: number,
): DiffPartLines[] {
  const out: DiffPartLines[] = [];
  let oldCursor = oldStart;
  let newCursor = newStart;
  for (const part of parts) {
    const raw = part.value.split("\n");
    if (raw.at(-1) === "") raw.pop();
    const count = raw.length;
    if (part.added) {
      out.push({
        kind: "added",
        lines: aligned ? linesRange(newLines, newCursor, count) : linesArray(raw),
      });
      newCursor += count;
    } else if (part.removed) {
      out.push({
        kind: "removed",
        lines: aligned ? linesRange(oldLines, oldCursor, count) : linesArray(raw),
      });
      oldCursor += count;
    } else {
      out.push({
        kind: "context",
        lines: aligned ? linesRange(oldLines, oldCursor, count) : linesArray(raw),
      });
      oldCursor += count;
      newCursor += count;
    }
  }
  return out;
}

function diffPartsFromLines(
  oldContent: string,
  newContent: string,
  oldLines: readonly string[],
  newLines: readonly string[],
  oldContentHashes: string[] | undefined,
  newContentHashes: string[] | undefined,
): readonly DiffPartLines[] {
  const aligned =
    oldLines.length === renderLineCount(oldContent) &&
    newLines.length === renderLineCount(newContent);
  const effectiveOld = aligned ? oldLines : renderLines(oldContent);
  const effectiveNew = aligned ? newLines : renderLines(newContent);
  const parts = myersPartsToLines(
    Diff.diffLines(oldContent, newContent),
    aligned,
    oldLines,
    newLines,
    0,
    0,
  );
  if (!Array.isArray(oldContentHashes) || !Array.isArray(newContentHashes)) return parts;
  if (oldContentHashes.length !== effectiveOld.length) return parts;
  if (newContentHashes.length !== effectiveNew.length) return parts;
  return refinePartsByAnchor(parts, effectiveOld, effectiveNew, oldContentHashes, newContentHashes);
}

function firstContextLines(segments: readonly PartLines[], n: number): string[] {
  const lines: string[] = [];
  for (const segment of segments) {
    for (let k = 0; k < segment.count && lines.length < n; k++) lines.push(segment.lineAt(k));
    if (lines.length >= n) break;
  }
  return lines;
}

function lastContextLines(segments: readonly PartLines[], n: number): string[] {
  const lines: string[] = [];
  for (let s = segments.length - 1; s >= 0 && lines.length < n; s--) {
    const segment = segments[s]!;
    for (let k = segment.count - 1; k >= 0 && lines.length < n; k--) {
      lines.push(segment.lineAt(k));
    }
  }
  return lines.reverse();
}

export interface GenDiffResult {
  diff: string;
  firstChangedLine: number | undefined;
  servedRows: ServedRow[];
  /** The same rows the model reads, structured: the card's source of truth for markers and anchors. */
  rows: EditRow[];
  unservedRemovedLines: number[];
  /** Every removed OLD line in the whole diff, whatever the fold cap and the mirror say. */
  removedLineCount: number;
}

export interface GenDiffFromLinesInput {
  oldContent: string;
  newContent: string;
  oldLines: readonly string[];
  newLines: readonly string[];
  contextLines?: number;
  newContentHashes?: string[];
  oldContentHashes?: string[];
  served?: readonly (string | null)[];
  dryRun?: boolean;
}

export function genDiffFromLines(input: GenDiffFromLinesInput): GenDiffResult {
  const {
    oldContent,
    newContent,
    oldLines,
    newLines,
    contextLines = 2,
    newContentHashes,
    oldContentHashes,
    served,
    dryRun = false,
  } = input;
  const oldRenderLines = oldContent === "" ? [] : oldLines;
  const newRenderLines = newContent === "" ? [] : newLines;
  const effectiveNewHashes = newContentHashes ?? lineHashesPure(newContent);
  const parts = diffPartsFromLines(
    oldContent,
    newContent,
    oldRenderLines,
    newRenderLines,
    oldContentHashes,
    newContentHashes,
  );
  const output: string[] = [];
  const rows: EditRow[] = [];
  const servedRows: ServedRow[] = [];
  const unservedRemovedLines: number[] = [];
  let removedLineCount = 0;
  let newLineNum = 1;
  let oldLineNum = 1;
  let lastWasChange = false;
  let firstChangedLine: number | undefined;

  const emitContextLine = (line: string): void => {
    const hash = effectiveNewHashes[newLineNum - 1];
    output.push(fmtDiffLine(" ", line, hash));
    rows.push({
      marker: " ",
      ...(hash === undefined || dryRun ? {} : { anchor: hash }),
      text: line,
    });
    if (hash !== undefined && !dryRun) {
      servedRows.push({ position: newLineNum - 1, hash });
    }
    newLineNum++;
    oldLineNum++;
  };

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part.kind !== "context") {
      if (firstChangedLine === undefined) firstChangedLine = newLineNum;
      if (part.kind === "added") {
        const n = { value: newLineNum };
        pushAddedLines(part.lines, effectiveNewHashes, n, output, rows, servedRows, dryRun);
        newLineNum = n.value;
      } else {
        const removed = formatRemovedLines(
          part.lines,
          oldContentHashes,
          oldLineNum,
          served,
          dryRun,
        );
        for (const line of removed.lines) output.push(line);
        rows.push(...removed.rows);
        unservedRemovedLines.push(...removed.unservedRemovedLines);
        oldLineNum = removed.nextOldLineNum;
        removedLineCount += part.lines.count;
      }
      lastWasChange = true;
      continue;
    }

    const segments: PartLines[] = [part.lines];
    let runEnd = i + 1;
    while (runEnd < parts.length && parts[runEnd]!.kind === "context") {
      segments.push(parts[runEnd]!.lines);
      runEnd++;
    }
    const total = segments.reduce((sum, segment) => sum + segment.count, 0);
    const nextPartIsChange = runEnd < parts.length;
    if (lastWasChange || nextPartIsChange) {
      let showFirst = 0;
      let showLast = 0;
      let skipStart = 0;
      let skipMiddle = 0;
      let skipEnd = 0;
      if (!lastWasChange) {
        showLast = Math.min(total, contextLines);
        skipStart = total - showLast;
      } else if (nextPartIsChange && total > contextLines * 2) {
        showFirst = contextLines;
        showLast = contextLines;
        skipMiddle = total - contextLines * 2;
      } else if (!nextPartIsChange && total > contextLines) {
        showFirst = contextLines;
        skipEnd = total - contextLines;
      } else {
        showFirst = total;
      }
      if (skipStart > 0) {
        output.push(" ...");
        rows.push({ marker: "fold", text: " ..." });
        newLineNum += skipStart;
        oldLineNum += skipStart;
      }
      for (const line of firstContextLines(segments, showFirst)) emitContextLine(line);
      if (skipMiddle > 0) {
        const untouched = ` ... [${skipMiddle} lines untouched] ...`;
        output.push(untouched);
        rows.push({ marker: "fold", text: untouched });
        newLineNum += skipMiddle;
        oldLineNum += skipMiddle;
      }
      for (const line of lastContextLines(segments, showLast)) emitContextLine(line);
      newLineNum += skipEnd;
      oldLineNum += skipEnd;
    } else {
      newLineNum += total;
      oldLineNum += total;
    }
    i = runEnd - 1;
    lastWasChange = false;
  }

  return {
    diff: output.join("\n"),
    firstChangedLine,
    servedRows,
    rows,
    unservedRemovedLines,
    removedLineCount,
  };
}

/**
 * genDiff is the single diff projection (#169). Return contract:
 * - every emitted row's anchor equals the true new-file line content hash at that
 *   position; removed rows carry the true old-file hash when old hashes are provided.
 * - every emitted marker's count equals the span it hides:
 *   ` ... [N lines untouched] ...` advances both cursors past N hidden rows (lease-covered,
 *   they stay addressable through the served leases), and ` - ... [N lines deleted] ...`
 *   advances the old cursor past N deleted rows (cursor-exact).
 * - collapse invariant: a middle gap smaller than 2×context renders whole (#166/#172);
 *   at context 0 every non-empty middle gap collapses to a single counted untouched
 *   marker (#170); bare ` ...` appears only at leading/trailing edges; added spans are never collapsed.
 */
export function genDiff(
  oldContent: string,
  newContent: string,
  contextLines = 2,
  newContentHashes?: string[],
  oldContentHashes?: string[],
  served?: readonly (string | null)[],
  dryRun = false,
): GenDiffResult {
  return genDiffFromLines({
    oldContent,
    newContent,
    oldLines: renderLines(oldContent),
    newLines: renderLines(newContent),
    contextLines,
    newContentHashes,
    oldContentHashes,
    served,
    dryRun,
  });
}
