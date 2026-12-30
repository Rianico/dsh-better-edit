import { describe, expect, it } from "vitest";
import { detectEnding, stripBOM, toLF } from "../../src/edit-diff.js";
import { countLineEndings } from "../../src/eol-config.js";
import { splitLines } from "../../src/utils.js";
import { decodeTextPassCounts } from "../../src/text-decode.js";

function expected(raw: string): {
  bom: string;
  normalized: string;
  originalEnding: "\r\n" | "\n" | "\r";
  endingCounts: { crlf: number; lf: number; cr: number };
  lineCount: number;
} {
  const { bom, text } = stripBOM(raw);
  const normalized = toLF(text);
  return {
    bom,
    normalized,
    originalEnding: detectEnding(text),
    endingCounts: countLineEndings(text),
    lineCount: splitLines(normalized).length,
  };
}

describe("decodeTextPassCounts parity (#447b)", () => {
  it("matches the separate decode helpers across edge cases", () => {
    const cases = [
      "",
      "a",
      "a\n",
      "a\nb",
      "a\nb\n",
      "\n",
      "\n\n",
      "a\r\nb\r\n",
      "a\r\nb",
      "\r\n",
      "a\rb\rc",
      "a\rb\r",
      "\r",
      "a\r\nb\nc\rd",
      "a\nb\r\nc\rd\r\n",
      "\uFEFFa\r\nb\n",
      "\uFEFF",
      "\uFEFF\n",
      "tail\r",
      "a\r\n",
      "a\r",
    ];
    for (const raw of cases) {
      expect(decodeTextPassCounts(raw), JSON.stringify(raw)).toEqual(expected(raw));
    }
  });

  it("matches across seeded random corpora", () => {
    let state = 0x447;
    const rand = (): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
    const parts = ["a", "bc", " ", "\t", "\n", "\r", "\r\n", "\uFEFF", "é"];
    for (let trial = 0; trial < 300; trial++) {
      let raw = "";
      const length = Math.floor(rand() * 24);
      for (let i = 0; i < length; i++) raw += parts[Math.floor(rand() * parts.length)]!;
      expect(decodeTextPassCounts(raw), JSON.stringify(raw)).toEqual(expected(raw));
    }
  });
});
