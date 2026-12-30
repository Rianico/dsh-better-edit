import type { LineEnding, LineEndingCounts } from "./edit-diff.js";

// Ref: docs/absorption-plan.md — warm stat-window reads stop at this retained-content budget.
export const RAW_RETAIN_MAX_BYTES = 1024 * 1024;

export { sliceVisLines, visibleLineCount } from "./utils.js";

export interface DecodedTextCounts {
  bom: string;
  normalized: string;
  originalEnding: LineEnding;
  endingCounts: LineEndingCounts;
  lineCount: number;
}

export function decodeTextPassCounts(raw: string): DecodedTextCounts {
  const bom = raw.charCodeAt(0) === 0xfeff ? "\uFEFF" : "";
  const text = bom === "" ? raw : raw.slice(1);
  if (text.indexOf("\r") === -1) {
    let lf = 0;
    let breakAt = text.indexOf("\n");
    while (breakAt !== -1) {
      lf++;
      breakAt = text.indexOf("\n", breakAt + 1);
    }
    const lineCount =
      text.length === 0 ? 1 : text.charCodeAt(text.length - 1) === 0x0a ? lf : lf + 1;
    return {
      bom,
      normalized: text,
      originalEnding: "\n",
      endingCounts: { crlf: 0, lf, cr: 0 },
      lineCount,
    };
  }

  let crlf = 0;
  let lf = 0;
  let cr = 0;
  let firstLf = -1;
  let firstCrlf = -1;
  const parts: string[] = [];
  let chunkStart = 0;
  let index = 0;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code === 0x0d) {
      const isCrlf = text.charCodeAt(index + 1) === 0x0a;
      if (isCrlf && firstCrlf === -1) firstCrlf = index;
      if (isCrlf && firstLf === -1) firstLf = index + 1;
      if (chunkStart < index) parts.push(text.slice(chunkStart, index));
      parts.push("\n");
      if (isCrlf) {
        crlf += 1;
        index += 2;
      } else {
        cr += 1;
        index += 1;
      }
      chunkStart = index;
      continue;
    }
    if (code === 0x0a) {
      if (firstLf === -1) firstLf = index;
      lf += 1;
      index += 1;
      continue;
    }
    index += 1;
  }
  if (chunkStart < text.length) parts.push(text.slice(chunkStart));
  const normalized = parts.join("");
  const lineCount =
    normalized.length === 0
      ? 1
      : normalized.charCodeAt(normalized.length - 1) === 0x0a
        ? lf + crlf + cr
        : lf + crlf + cr + 1;
  const originalEnding: LineEnding =
    firstLf === -1 ? "\r" : firstCrlf === -1 ? "\n" : firstCrlf < firstLf ? "\r\n" : "\n";
  return { bom, normalized, originalEnding, endingCounts: { crlf, lf, cr }, lineCount };
}
