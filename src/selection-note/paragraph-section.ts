/**
 * Blank-line-delimited plain-text paragraphs. The scanner is intentionally small: a paragraph is a
 * maximal run of non-blank lines, and a request must sit wholly inside one run. A file with no
 * blank line has no paragraph delimiter, so it stays exact.
 * @module dsh-better-edit/selection-note/paragraph-section
 */

export interface ParagraphSection {
  /** 1-indexed first line. */
  readonly start: number;
  /** 1-indexed last line. */
  readonly end: number;
}

const BOM = 0xfeff;
const CR = 0x0d;
const LF = 0x0a;

function isTrimWhitespace(code: number): boolean {
  return (
    (code >= 0x09 && code <= 0x0d) ||
    code === 0x20 ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function isBlankSpan(text: string, start: number, end: number): boolean {
  for (let index = start; index < end; index++) {
    if (!isTrimWhitespace(text.charCodeAt(index))) return false;
  }
  return true;
}

function lineEndAt(text: string, start: number, contentEnd: number, hasCr: boolean): number {
  const lf = text.indexOf("\n", start);
  const lfAt = lf !== -1 && lf < contentEnd ? lf : -1;
  if (!hasCr) return lfAt === -1 ? contentEnd : lfAt;
  const cr = text.indexOf("\r", start);
  const crAt = cr !== -1 && cr < contentEnd ? cr : -1;
  if (crAt === -1) return lfAt === -1 ? contentEnd : lfAt;
  if (lfAt === -1 || crAt < lfAt) return crAt;
  return lfAt;
}

function nextLineAt(text: string, lineEnd: number, contentEnd: number): number {
  return text.charCodeAt(lineEnd) === CR &&
    lineEnd + 1 < contentEnd &&
    text.charCodeAt(lineEnd + 1) === LF
    ? lineEnd + 2
    : lineEnd + 1;
}

/** The paragraph containing the requested 1-indexed window, or null when no single run does. */
export function findParagraph(
  text: string,
  requestedStart: number,
  requestedEnd: number,
): ParagraphSection | null {
  if (requestedStart < 1 || requestedEnd < requestedStart) return null;
  if (!Number.isFinite(requestedStart) || !Number.isFinite(requestedEnd)) return null;
  const firstLine = Math.floor(requestedStart);
  const lastLine = Math.ceil(requestedEnd);
  if (firstLine < 1 || lastLine < firstLine) return null;

  const textStart = text.charCodeAt(0) === BOM ? 1 : 0;
  if (textStart >= text.length) return null;
  let contentEnd = text.length;
  const lastCode = text.charCodeAt(contentEnd - 1);
  if (lastCode === LF) {
    contentEnd -= text.charCodeAt(contentEnd - 2) === CR ? 2 : 1;
  } else if (lastCode === CR) {
    contentEnd -= 1;
  }
  const firstCr = text.indexOf("\r", textStart);
  const hasCr = firstCr !== -1 && firstCr < contentEnd;

  let pos = textStart;
  let line = 1;
  let lastBlank = 0;
  let windowRunStart = -1;
  let windowLineEnd = contentEnd;
  for (;;) {
    const end = lineEndAt(text, pos, contentEnd, hasCr);
    const blank = isBlankSpan(text, pos, end);
    if (line >= firstLine) {
      if (blank) return null;
      if (line === firstLine) windowRunStart = lastBlank + 1;
      if (line === lastLine) {
        windowLineEnd = end;
        break;
      }
    } else if (blank) {
      lastBlank = line;
    }
    if (end === contentEnd) return null;
    pos = nextLineAt(text, end, contentEnd);
    line++;
  }
  if (windowRunStart < 0) return null;
  if (windowLineEnd === contentEnd) {
    if (lastBlank === 0) return null;
    return { start: windowRunStart, end: lastLine };
  }

  let forwardLine = lastLine + 1;
  pos = nextLineAt(text, windowLineEnd, contentEnd);
  for (;;) {
    const end = lineEndAt(text, pos, contentEnd, hasCr);
    if (isBlankSpan(text, pos, end)) {
      return { start: windowRunStart, end: forwardLine - 1 };
    }
    if (end === contentEnd) {
      if (lastBlank === 0) return null;
      return { start: windowRunStart, end: forwardLine };
    }
    pos = nextLineAt(text, end, contentEnd);
    forwardLine++;
  }
}
