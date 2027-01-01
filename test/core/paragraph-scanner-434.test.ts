/**
 * Ticket #434 item 6: the bounded paragraph scanner must match the full split reference across
 * LF, CRLF, lone-CR, BOM, blank and Unicode whitespace corpora, and a deep window must stop at
 * nearby blank-line boundaries without splitting or trimming the whole file.
 */
import { describe, expect, it, vi } from "vitest";
import {
  findParagraph,
  type ParagraphSection,
} from "../../src/selection-note/paragraph-section.js";
import { splitVisibleLines } from "../../src/selection-note/text-lines.js";

function referenceFindParagraph(
  text: string,
  requestedStart: number,
  requestedEnd: number,
): ParagraphSection | null {
  const lines = splitVisibleLines(text);
  if (requestedStart < 1 || requestedEnd < requestedStart || requestedEnd > lines.length)
    return null;
  let runStart = -1;
  let hasBlankLine = false;
  const paragraphs: ParagraphSection[] = [];
  for (let index = 0; index < lines.length; index++) {
    if (lines[index]!.trim() === "") {
      hasBlankLine = true;
      if (runStart >= 0) {
        paragraphs.push({ start: runStart + 1, end: index });
        runStart = -1;
      }
    } else if (runStart < 0) {
      runStart = index;
    }
  }
  if (runStart >= 0) paragraphs.push({ start: runStart + 1, end: lines.length });
  if (!hasBlankLine) return null;
  return (
    paragraphs.find(
      (paragraph) => paragraph.start <= requestedStart && paragraph.end >= requestedEnd,
    ) ?? null
  );
}

const FIXED_CORPUS = [
  "",
  "\uFEFF",
  "\n",
  "\n\n",
  "\r",
  "\r\n",
  "\r\n\r\n",
  "\uFEFF\n",
  "\uFEFF\r\n",
  "\uFEFF\r\r\n",
  "a",
  "a\n",
  "a\nb",
  "a\nb\n",
  "a\r\nb\r\nc",
  "a\rb\rc",
  "a\r\nb\rc\n",
  "\uFEFFa\r\nb\rc\n",
  "a\n\nb",
  "a\n\nb\n",
  "a\n\nb\n\n",
  "\n\na\nb\n\n",
  "   \n\t\n",
  "\u00a0\n\nx\n",
  "a\n\u00a0\nb\n",
  "a\n\u1680\nb\n",
  "a\n\u2000\u200a\nb\n",
  "a\n\u2028\u2029\nb\n",
  "a\n\u202f\u205f\u3000\nb\n",
  "a\n\ufeff\nb\n",
  "a\n\u0085\nb\n",
  "a\n\u200b\nb\n",
  "a\n\u180e\nb\n",
  "a\r\n \r\nb\r\n",
  "\n\u00a0\n",
  "\u00a0\n\n\u00a0",
  "one\ntwo\n\nthree\nfour\n",
  "\uFEFFone\r\ntwo\r\n\r\nthree\r\nfour\r\n",
];

function buildRandomCorpus(): string[] {
  const tokens = [
    "a",
    "bc",
    "é",
    "\n",
    "\r",
    "\r\n",
    " ",
    "\t",
    "\u00a0",
    "\u2003",
    "\u3000",
    "\ufeff",
    "\u200b",
    "\u0085",
    "\u2028",
  ];
  let state = 0x43406;
  const rand = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const corpus: string[] = [];
  for (let trial = 0; trial < 180; trial++) {
    let text = "";
    const length = Math.floor(rand() * 14);
    for (let index = 0; index < length; index++) {
      text += tokens[Math.floor(rand() * tokens.length)]!;
    }
    corpus.push(text);
  }
  return corpus;
}

describe("bounded paragraph scanner parity (#434 item 6)", () => {
  it("matches the split reference for every window over fixed and random corpora", () => {
    const corpus = [...FIXED_CORPUS, ...buildRandomCorpus()];
    for (const text of corpus) {
      const lineCount = splitVisibleLines(text).length;
      for (let start = 0; start <= lineCount + 2; start++) {
        for (let end = 0; end <= lineCount + 2; end++) {
          expect(
            findParagraph(text, start, end),
            `${JSON.stringify(text)} ${start}-${end}`,
          ).toEqual(referenceFindParagraph(text, start, end));
        }
      }
    }
  });

  it("matches the split reference for fractional and non-finite window bounds", () => {
    const texts = [
      "",
      "\uFEFF",
      "\n",
      "a\n\nb\n",
      "a\nb\nc\n",
      "a\n\u00a0\nb\nc",
      "a\r\n\r\nb\r\nc\r\n",
    ];
    const bounds = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -0,
      0,
      0.5,
      1.2,
      1.5,
      2.9,
      3,
    ];
    for (const text of texts) {
      for (const start of bounds) {
        for (const end of bounds) {
          expect(
            findParagraph(text, start, end),
            `${JSON.stringify(text)} ${String(start)}-${String(end)}`,
          ).toEqual(referenceFindParagraph(text, start, end));
        }
      }
    }
  });

  it("keeps shared no-blank, Unicode-trim, BOM, CRLF and lone-CR outcomes exact", () => {
    const cases: Array<[string, number, number, ParagraphSection | null]> = [
      ["flat\nno\nblank\n", 1, 1, null],
      ["flat\nno\nblank\n", 2, 3, null],
      ["\uFEFF", 1, 1, null],
      ["", 1, 1, null],
      ["\n", 1, 1, null],
      ["a\n\u00a0\nb\n", 1, 1, { start: 1, end: 1 }],
      ["a\n\u00a0\nb\n", 3, 3, { start: 3, end: 3 }],
      ["a\n\u00a0\nb\n", 1, 3, null],
      ["a\n\u200b\nb\n", 1, 1, null],
      ["a\n\u200b\n\nb\n", 1, 1, { start: 1, end: 2 }],
      ["\n\na\nb\n\n", 3, 4, { start: 3, end: 4 }],
      ["a\r\n\r\nb\r\nc\r\n", 3, 4, { start: 3, end: 4 }],
      ["a\rb\r\rc", 1, 1, { start: 1, end: 2 }],
      ["a\rb\r\rc", 4, 4, { start: 4, end: 4 }],
      ["a\rb\r\rc", 3, 3, null],
      ["a\rb\r\rc", 1, 4, null],

      ["\uFEFFa\r\nb\r\n\r\nc\r\n", 1, 2, { start: 1, end: 2 }],
      ["one\ntwo\n\nthree\nfour\n", 4, 5, { start: 4, end: 5 }],
      ["one\ntwo\n\nthree\nfour\n", 5, 5, { start: 4, end: 5 }],
      ["one\ntwo\n\nthree\nfour\n", 2, 4, null],
      ["one\ntwo\n\nthree\nfour\n", 0, 1, null],
      ["one\ntwo\n\nthree\nfour\n", 4, 6, null],
    ];
    for (const [text, start, end, expected] of cases) {
      const label = `${JSON.stringify(text)} ${start}-${end}`;
      expect(findParagraph(text, start, end), label).toEqual(expected);
      expect(referenceFindParagraph(text, start, end), label).toEqual(expected);
    }
  });

  it("stops a deep LF window at nearby blank boundaries without splitting or trimming the file", () => {
    const totalLines = 20_000;
    const lines = Array.from({ length: totalLines }, (_, index) =>
      (index + 1) % 6 === 0 ? "" : `paragraph line ${index + 1}`,
    );
    const text = `${lines.join("\n")}\n`;
    const splitSpy = vi.spyOn(String.prototype, "split");
    const trimSpy = vi.spyOn(String.prototype, "trim");
    let actual: ParagraphSection | null = null;
    let splitCalls = 0;
    let trimCalls = 0;
    try {
      actual = findParagraph(text, 9998, 10000);
      splitCalls = splitSpy.mock.calls.length;
      trimCalls = trimSpy.mock.calls.length;
    } finally {
      splitSpy.mockRestore();
      trimSpy.mockRestore();
    }
    expect(actual).toEqual({ start: 9997, end: 10001 });
    expect(splitCalls).toBe(0);
    expect(trimCalls).toBe(0);
    expect(referenceFindParagraph(text, 9998, 10000)).toEqual(actual);
  });

  it("stops a deep CRLF window at nearby blank boundaries without splitting or trimming the file", () => {
    const totalLines = 6_000;
    const lines = Array.from({ length: totalLines }, (_, index) =>
      (index + 1) % 5 === 0 ? "\u00a0" : `crlf line ${index + 1}`,
    );
    const text = `${lines.join("\r\n")}\r\n`;
    const splitSpy = vi.spyOn(String.prototype, "split");
    const trimSpy = vi.spyOn(String.prototype, "trim");
    let actual: ParagraphSection | null = null;
    let splitCalls = 0;
    let trimCalls = 0;
    try {
      actual = findParagraph(text, 2996, 2998);
      splitCalls = splitSpy.mock.calls.length;
      trimCalls = trimSpy.mock.calls.length;
    } finally {
      splitSpy.mockRestore();
      trimSpy.mockRestore();
    }
    expect(actual).toEqual({ start: 2996, end: 2999 });
    expect(splitCalls).toBe(0);
    expect(trimCalls).toBe(0);
    expect(referenceFindParagraph(text, 2996, 2998)).toEqual(actual);
  });

  it("stops at the next blank instead of walking a long LF tail", () => {
    const totalLines = 100_000;
    const lines = Array.from({ length: totalLines }, (_, index) =>
      (index + 1) % 6 === 0 ? "" : `deep line ${index + 1}`,
    );
    const text = `${lines.join("\n")}\n`;
    const indexOfSpy = vi.spyOn(String.prototype, "indexOf");
    let actual: ParagraphSection | null = null;
    let indexOfCalls = 0;
    try {
      actual = findParagraph(text, 9998, 10000);
      indexOfCalls = indexOfSpy.mock.calls.length;
    } finally {
      indexOfSpy.mockRestore();
    }
    expect(actual).toEqual({ start: 9997, end: 10001 });
    expect(indexOfCalls).toBeLessThan(12_000);
  });

  it("matches the reference on a 20k-line no-blank file without splitting or trimming", () => {
    const lines = Array.from({ length: 20_000 }, (_, index) => `flat line ${index + 1}`);
    const text = `${lines.join("\n")}\n`;
    const splitSpy = vi.spyOn(String.prototype, "split");
    const trimSpy = vi.spyOn(String.prototype, "trim");
    let actual: ParagraphSection | null = null;
    let splitCalls = 0;
    let trimCalls = 0;
    try {
      actual = findParagraph(text, 9998, 10000);
      splitCalls = splitSpy.mock.calls.length;
      trimCalls = trimSpy.mock.calls.length;
    } finally {
      splitSpy.mockRestore();
      trimSpy.mockRestore();
    }
    expect(actual).toBeNull();
    expect(splitCalls).toBe(0);
    expect(trimCalls).toBe(0);
    expect(referenceFindParagraph(text, 9998, 10000)).toBeNull();
  });

  it("matches the reference on deep 20k windows with and without blanks", () => {
    const withBlanks = Array.from({ length: 20_000 }, (_, index) =>
      (index + 1) % 6 === 0 ? "" : `paragraph line ${index + 1}`,
    ).join("\n");
    const noBlanks = Array.from({ length: 20_000 }, (_, index) => `flat line ${index + 1}`).join(
      "\n",
    );
    for (const text of [withBlanks, noBlanks]) {
      for (const [start, end] of [
        [9998, 10000],
        [1, 1],
        [10_000, 10_005],
        [19_999, 20_000],
      ] as const) {
        expect(findParagraph(text, start, end)).toEqual(referenceFindParagraph(text, start, end));
      }
    }
  });
});
