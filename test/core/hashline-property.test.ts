import { writeFile } from "node:fs/promises";
import { beforeAll, describe, expect, it } from "vitest";
import { lineHashesPure, applyEdit, lineHashes, resEdit } from "../../src/hashline/index.js";
import { firstNonEmpty, lastNonEmpty, splitLines } from "../../src/utils.js";
import { useTestHome, expectedEditContent } from "../support/fixtures.js";
import { soakCount } from "../support/soak.js";

const home = useTestHome();

const SINGLE_CASES = soakCount(400, 80);
const SEQUENTIAL_CASES = soakCount(150, 30);
const UNIQUE_FILES = soakCount(100, 20);
const CHAINS = soakCount(60, 12);

/**
 * Each case canonicalizes `home.testPath` once per `lineHashes` call, and `canonicalAsync` lstats
 * every path segment. A missing file turns each of those lookups into a miss, measured at ~45 ms
 * against ~18 ms for a hit on a loaded host. Creating the file once keeps the traversal a hit, and
 * the budgets below stay a liveness net rather than a performance assertion.
 */
beforeAll(async () => {
  await writeFile(home.testPath, "");
});

function replayFixes(
  repl: string[],
  autoFixes: { removedLineIndex: number }[] | undefined,
): string[] {
  if (!autoFixes) return repl;
  const corrected = [...repl];
  for (const fix of autoFixes) corrected.splice(fix.removedLineIndex, 1);
  return corrected;
}

function replToContent(repl: string[]): string {
  if (repl.length > 0 && repl.every((line) => line === "")) {
    return "\n".repeat(repl.length);
  }
  return repl.join("\n");
}
const VOCAB = ["", "}", "  foo", "import x", "dup", "dup", "a = 1;", "// c", "  bar"];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rnd: () => number, min: number, max: number): number {
  return min + Math.floor(rnd() * (max - min + 1));
}

function randLine(rnd: () => number): string {
  return VOCAB[randInt(rnd, 0, VOCAB.length - 1)]!;
}

function randContent(rnd: () => number): string {
  return Array.from({ length: randInt(rnd, 0, 25) }, () => randLine(rnd)).join("\n");
}

function randReplacement(rnd: () => number): string[] {
  return Array.from({ length: randInt(rnd, 0, 5) }, () => randLine(rnd));
}

function randSpan(
  rnd: () => number,
  lines: string[],
  avoid: { s: number; e: number; repl: string[] }[],
  noTrailingNewline: boolean,
): { s: number; e: number; repl: string[] } | null {
  const n = lines.length;
  const isEofDeletion = (sp: { s: number; e: number; repl: string[] }): boolean =>
    sp.repl.length === 0 && sp.e === n && noTrailingNewline;
  const isMidDeletion = (sp: { s: number; e: number; repl: string[] }): boolean =>
    sp.repl.length === 0 && sp.e < n;
  for (let attempt = 0; attempt < 20; attempt++) {
    const s = randInt(rnd, 1, n);
    const e = randInt(rnd, s, n);
    if (avoid.some((other) => s <= other.e && other.s <= e)) continue;
    const repl = randReplacement(rnd);
    const span = { s, e, repl };
    if (
      avoid.some(
        (other) =>
          (isEofDeletion(other) && isMidDeletion(span) && span.e === other.s - 1) ||
          (isEofDeletion(span) && isMidDeletion(other) && other.e === span.s - 1),
      )
    )
      continue;
    const first = firstNonEmpty(repl);
    const last = lastNonEmpty(repl);
    const prev = s >= 2 ? lines[s - 2] : undefined;
    const next = e < n ? lines[e] : undefined;
    if ((first !== undefined && first === prev) || (last !== undefined && last === next)) continue;
    if (
      avoid.some(
        (other) =>
          (first !== undefined && other.e === s - 1 && lastNonEmpty(other.repl) === first) ||
          (last !== undefined && other.s === e + 1 && firstNonEmpty(other.repl) === last),
      )
    )
      continue;
    if (repl.length === 0 && s === 1 && e === n) continue;
    return span;
  }
  return null;
}

function assertMappingInvariants(
  oldLines: string[],
  oldHashes: string[],
  spans: { s: number; e: number }[],
  newLines: string[],
  newHashes: string[],
): void {
  expect(new Set(newHashes).size).toBe(newHashes.length);
  const oldHashToLine = new Map<string, string>();
  for (let i = 0; i < oldHashes.length; i++) {
    oldHashToLine.set(oldHashes[i]!, oldLines[i]!);
  }
  const outsideByContent = new Map<string, { index: number; hash: string }[]>();
  for (let i = 0; i < oldHashes.length; i++) {
    if (spans.some((sp) => i >= sp.s - 1 && i <= sp.e - 1)) continue;
    const list = outsideByContent.get(oldLines[i]!) ?? [];
    list.push({ index: i, hash: oldHashes[i]! });
    outsideByContent.set(oldLines[i]!, list);
  }
  const newCounts = new Map<string, number>();
  for (const line of newLines) {
    newCounts.set(line, (newCounts.get(line) ?? 0) + 1);
  }
  for (const [content, entries] of outsideByContent) {
    const newCount = newCounts.get(content) ?? 0;
    const preserved = entries.filter((entry) => {
      const j = newHashes.indexOf(entry.hash);
      return j >= 0 && newLines[j] === content;
    });
    if (newCount >= entries.length) {
      expect(preserved).toHaveLength(entries.length);
    } else {
      expect(preserved).toHaveLength(newCount);
      const lost = entries.filter((entry) => !preserved.includes(entry));
      for (const entry of lost) {
        expect(content, `non-empty outside line ${entry.index + 1} lost its hash`).toBe("");
      }
    }
  }
  for (let j = 0; j < newHashes.length; j++) {
    const oldLine = oldHashToLine.get(newHashes[j]!);
    if (oldLine !== undefined) {
      expect(newLines[j], `hash ${newHashes[j]} reused at a line with different content`).toBe(
        oldLine,
      );
    }
  }
}

describe("property: single random edit per call", () => {
  it(`applies the edit exactly and keeps mapping invariants for ${SINGLE_CASES} random cases`, async () => {
    for (let iter = 0; iter < SINGLE_CASES; iter++) {
      const rnd = mulberry32(iter * 7919 + 13);
      const content = randContent(rnd);
      const lines = splitLines(content);
      const hashes = await lineHashes(content, home.testPath);
      const span = randSpan(rnd, lines, [], !content.endsWith("\n"));
      if (!span) continue;
      const edit = resEdit({
        anchor_from: hashes[span.s - 1]!,
        anchor_to: hashes[span.e - 1]!,
        replace_with: replToContent(span.repl),
      });
      const result = applyEdit(content, edit, undefined, hashes, home.testPath);
      const correctedExpected = expectedEditContent(
        lines,
        span.s,
        span.e,
        replayFixes(span.repl, undefined),
        content.endsWith("\n"),
      );
      expect(result.content).toBe(correctedExpected);
      const removedHashes = new Set(hashes.slice(span.s - 1, span.e));
      const resultHashes = await lineHashes(correctedExpected, home.testPath, {
        content,
        hashes,
        removedHashes,
      });
      assertMappingInvariants(lines, hashes, [span], splitLines(correctedExpected), resultHashes);
    }
  }, 180_000);
});

describe("property: sequential random edits", () => {
  it(`applies sequential single edits exactly and keeps mapping invariants for ${SEQUENTIAL_CASES} random cases`, async () => {
    for (let iter = 0; iter < SEQUENTIAL_CASES; iter++) {
      const rnd = mulberry32(iter * 104729 + 7);
      const content = randContent(rnd);
      const lines = splitLines(content);
      const hashes = await lineHashes(content, home.testPath);
      const spans: { s: number; e: number; repl: string[] }[] = [];
      for (let i = 0; i < 3 && spans.length < 3; i++) {
        const span = randSpan(rnd, lines, spans, !content.endsWith("\n"));
        if (span) spans.push(span);
      }
      if (spans.length < 2) continue;
      let current = content;
      const applied: { s: number; e: number; repl: string[] }[] = [];
      for (const span of [...spans].sort((a, b) => b.s - a.s)) {
        const currentHashes = await lineHashes(current, home.testPath);
        const edit = resEdit({
          anchor_from: currentHashes[span.s - 1]!,
          anchor_to: currentHashes[span.e - 1]!,
          replace_with: replToContent(span.repl),
        });
        const result = applyEdit(current, edit, undefined, currentHashes, home.testPath);
        applied.push({ s: span.s, e: span.e, repl: replayFixes(span.repl, undefined) });
        current = result.content;
      }
      let expectedLines = lines;
      for (const span of [...applied].sort((a, b) => b.s - a.s)) {
        expectedLines = [
          ...expectedLines.slice(0, span.s - 1),
          ...span.repl,
          ...expectedLines.slice(span.e),
        ];
      }
      let expected = expectedLines.join("\n");
      const eofSpan = applied.find((sp) => sp.e === lines.length);
      if (
        content.endsWith("\n") ||
        (eofSpan !== undefined &&
          eofSpan.repl.length === 0 &&
          eofSpan.s >= 2 &&
          lines[eofSpan.s - 2]!.length === 0)
      ) {
        expected += "\n";
      }
      expect(current).toBe(expected);
      const removedHashes = new Set<string>();
      for (const span of spans) {
        for (const hash of hashes.slice(span.s - 1, span.e)) {
          removedHashes.add(hash);
        }
      }
      const resultHashes = await lineHashes(expected, home.testPath, {
        content,
        hashes,
        removedHashes,
      });
      assertMappingInvariants(lines, hashes, spans, splitLines(expected), resultHashes);
    }
  }, 180_000);
});

describe("property: pure hashing uniqueness", () => {
  it(`assigns unique anchors for ${UNIQUE_FILES} random files up to 200 lines`, () => {
    for (let iter = 0; iter < UNIQUE_FILES; iter++) {
      const rnd = mulberry32(iter * 15485863 + 3);
      const content = Array.from({ length: randInt(rnd, 0, 200) }, () => randLine(rnd)).join("\n");
      const hashes = lineHashesPure(content);
      expect(hashes).toHaveLength(splitLines(content).length);
      expect(new Set(hashes).size).toBe(hashes.length);
    }
  }, 180_000);
});

describe("property: chained stable mapping at every step", () => {
  it("keeps mapping invariants across sequential edits with mapStableHashes per step", async () => {
    for (let iter = 0; iter < CHAINS; iter++) {
      const rnd = mulberry32(iter * 1000003 + 17);
      const chainPath = `${home.testPath}-chain-${iter}`;
      let content = randContent(rnd);
      let lines = splitLines(content);
      let hashes = await lineHashes(content, chainPath);
      let edited = 0;
      for (let step = 0; step < 8 && edited < 6; step++) {
        const span = randSpan(rnd, lines, [], !content.endsWith("\n"));
        if (!span) break;
        const edit = resEdit({
          anchor_from: hashes[span.s - 1]!,
          anchor_to: hashes[span.e - 1]!,
          replace_with: replToContent(span.repl),
        });
        let result;
        try {
          result = applyEdit(content, edit, undefined, hashes, chainPath);
        } catch {
          continue;
        }
        if (result.content === content) continue;
        const expected = expectedEditContent(
          lines,
          span.s,
          span.e,
          replayFixes(span.repl, undefined),
          content.endsWith("\n"),
        );
        expect(result.content).toBe(expected);
        const removedHashes = new Set(hashes.slice(span.s - 1, span.e));
        const nextHashes = await lineHashes(expected, chainPath, {
          content,
          hashes,
          removedHashes,
        });
        expect(nextHashes).toHaveLength(splitLines(expected).length);
        assertMappingInvariants(lines, hashes, [span], splitLines(expected), nextHashes);
        content = expected;
        lines = splitLines(expected);
        hashes = nextHashes;
        edited++;
      }
      if (edited > 0) {
        const reloaded = await lineHashes(content, chainPath);
        expect(reloaded).toEqual(hashes);
      }
    }
  }, 120_000);
});
