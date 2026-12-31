import { beforeAll, describe, expect, it } from "vitest";

import { localIO } from "../../src/fs-bridge.js";
import { buildReadTool } from "../../src/tool-read.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import {
  HEADER_CHAIN_MAX_LEVELS,
  sanitizeHeaderName,
} from "../../src/selection-note/header-name.js";
import { formatOutlineRowHeader } from "../../src/selection-note/outline-row-header.js";
import {
  createMarkdownSpanProvider,
  markdownOutlineSymbols,
} from "../../src/selection-note/markdown-provider.js";
import {
  findMarkdownSection,
  listMarkdownHeadings,
} from "../../src/selection-note/markdown-section.js";
import { createReadSpanProvider } from "../../src/selection-note/read-provider.js";
import { makeExec, withTempFile } from "../support/fixtures.js";

beforeAll(async () => {
  await initHasher();
});

const GUIDE = "# Guide\n\nIntro.\n\n## Language\n\nAlpha.\nBeta.\n\n## Next\n\ntail\n";
const ANCHOR_ROW = /^[A-Za-z0-9]{4}│/;

function rowsOf(text: string): string[] {
  return text
    .split("\n")
    .filter((line) => ANCHOR_ROW.test(line))
    .map((line) => line.slice(line.indexOf("│") + 1));
}

describe("listMarkdownHeadings", () => {
  it("lists flat and nested ATX headings with section spans", () => {
    expect(listMarkdownHeadings(GUIDE)).toEqual([
      { line: 1, level: 1, title: "Guide", endLine: 12 },
      { line: 5, level: 2, title: "Language", endLine: 9 },
      { line: 10, level: 2, title: "Next", endLine: 12 },
    ]);
  });

  it("ignores headings in backtick and tilde fences and in leading frontmatter", () => {
    const text =
      "---\ntitle: x\n# Not a heading\n---\n# Real\n```\n# fenced\n```\n~~~\n# tilde\n~~~\n## Sub\nbody\n";
    expect(listMarkdownHeadings(text)).toEqual([
      { line: 5, level: 1, title: "Real", endLine: 13 },
      { line: 12, level: 2, title: "Sub", endLine: 13 },
    ]);
  });

  it("returns an empty list when there are no headings", () => {
    expect(listMarkdownHeadings("plain\ntext\n")).toEqual([]);
    expect(listMarkdownHeadings("```\n# fenced\n```\n")).toEqual([]);
  });

  it("refuses the file for a Setext heading", () => {
    expect(listMarkdownHeadings("# A\n\nTitle\n===\n")).toBeNull();
    expect(listMarkdownHeadings("Title\n---\n\n# A\n")).toBeNull();
  });

  it("refuses the file for an unclosed fence", () => {
    expect(listMarkdownHeadings("# A\n```\n# B\n")).toBeNull();
    expect(listMarkdownHeadings("# A\n~~~\n# B\n")).toBeNull();
  });

  it("refuses the file for unclosed leading frontmatter", async () => {
    const text = "---\n# yaml comment\n# Real\n";
    expect(listMarkdownHeadings(text)).toBeNull();
    expect(markdownOutlineSymbols(text)).toEqual([]);
    expect(
      await createMarkdownSpanProvider({ readTextFile: async () => text }).outline("guide.md"),
    ).toEqual([]);
  });

  it("keeps the tolerant findMarkdownSection scan for unclosed leading frontmatter", () => {
    expect(findMarkdownSection("---\n# Real\ntail\n", 2, 3)).toEqual({
      start: 2,
      end: 3,
      title: "Real",
    });
  });

  it("preserves ATX recognition and closing-hash cleanup", () => {
    const titles = (text: string) => listMarkdownHeadings(text)?.map((h) => [h.level, h.title]);
    expect(titles("# Title ##\n")).toEqual([[1, "Title"]]);
    expect(titles("# Title#\n")).toEqual([[1, "Title#"]]);
    expect(titles("# ##\n")).toEqual([[1, "##"]]);
    expect(titles("# A ## B ##\n")).toEqual([[1, "A ## B"]]);
    expect(titles("# \n")).toEqual([[1, "(untitled)"]]);
    expect(titles("   ###  Indented\t##  \n")).toEqual([[3, "Indented"]]);
    expect(titles("##\tTabbed\n")).toEqual([[2, "Tabbed"]]);
    expect(listMarkdownHeadings("####### Too deep\n")).toEqual([]);
    expect(listMarkdownHeadings("    # Code block\n")).toEqual([]);
    expect(listMarkdownHeadings("#NoSpace\n")).toEqual([]);
  });

  it("parses a heading line with a huge whitespace run in bounded time", () => {
    const spaced = `#${" ".repeat(50_000)}x\nbody\n`;
    const started = performance.now();
    expect(listMarkdownHeadings(spaced)).toEqual([{ line: 1, level: 1, title: "x", endLine: 2 }]);
    expect(listMarkdownHeadings(`#${" ".repeat(50_000)}\n`)).toEqual([
      { line: 1, level: 1, title: "(untitled)", endLine: 1 },
    ]);
    expect(listMarkdownHeadings(`# Title${" ".repeat(50_000)}##  \n`)).toEqual([
      { line: 1, level: 1, title: "Title", endLine: 1 },
    ]);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("markdownOutlineSymbols", () => {
  it("serves one section row per heading with outermost-first chains", () => {
    expect(markdownOutlineSymbols(GUIDE)).toEqual([
      {
        name: "Guide",
        kind: "section",
        line: 1,
        startLine: 1,
        endLine: 12,
        exported: false,
        chain: [{ name: "Guide", kind: "section", startLine: 1, endLine: 12, exported: false }],
      },
      {
        name: "Language",
        kind: "section",
        line: 5,
        startLine: 5,
        endLine: 9,
        exported: false,
        chain: [
          { name: "Guide", kind: "section", startLine: 1, endLine: 12, exported: false },
          { name: "Language", kind: "section", startLine: 5, endLine: 9, exported: false },
        ],
      },
      {
        name: "Next",
        kind: "section",
        line: 10,
        startLine: 10,
        endLine: 12,
        exported: false,
        chain: [
          { name: "Guide", kind: "section", startLine: 1, endLine: 12, exported: false },
          { name: "Next", kind: "section", startLine: 10, endLine: 12, exported: false },
        ],
      },
    ]);
  });

  it("caps the chain at HEADER_CHAIN_MAX_LEVELS, innermost kept", () => {
    const symbols = markdownOutlineSymbols("# L1\n## L2\n### L3\n#### L4\n##### L5\nbody\n");
    expect(symbols).toHaveLength(5);
    expect(symbols[2]!.chain.map((level) => level.name)).toEqual(["L1", "L2", "L3"]);
    const deepest = symbols.at(-1)!;
    expect(deepest.chain).toHaveLength(HEADER_CHAIN_MAX_LEVELS);
    expect(deepest.chain.map((level) => level.name)).toEqual(["L3", "L4", "L5"]);
  });

  it("pops siblings and shallower headings from the chain", () => {
    const symbols = markdownOutlineSymbols("# A\n### C\n## B\n");
    expect(symbols.map((symbol) => symbol.chain.map((level) => level.name))).toEqual([
      ["A"],
      ["A", "C"],
      ["A", "B"],
    ]);
    expect(symbols[1]).toMatchObject({ line: 2, startLine: 2, endLine: 2 });
  });

  it("yields no symbols for empty, Setext, and unclosed-fence files", () => {
    expect(markdownOutlineSymbols("plain\n")).toEqual([]);
    expect(markdownOutlineSymbols("Title\n===\n")).toEqual([]);
    expect(markdownOutlineSymbols("# A\n```\n# B\n")).toEqual([]);
  });
});

describe("markdown outline through the providers", () => {
  it("answers outline(.md) and declines other paths on the markdown provider", async () => {
    const provider = createMarkdownSpanProvider({
      readTextFile: async () => GUIDE,
    });
    expect((await provider.outline("guide.markdown")).map((symbol) => symbol.name)).toEqual([
      "Guide",
      "Language",
      "Next",
    ]);
    expect(await provider.outline("guide.txt")).toEqual([]);
  });

  it("routes .md to the markdown outline and keeps other paths on the AST seam", async () => {
    const provider = createReadSpanProvider({
      readTextFile: async () => GUIDE,
      runtimeAvailable: async () => false,
    });
    expect((await provider.outline("guide.md")).map((symbol) => symbol.kind)).toEqual([
      "section",
      "section",
      "section",
    ]);
    expect(await provider.outline("notes.txt")).toEqual([]);
  });
});

describe("read mode outline on Markdown", () => {
  it("serves heading lines as leased anchors with row headers and no body", async () => {
    await withTempFile("guide.md", GUIDE, async ({ cwd }) => {
      const tool = buildReadTool(localIO(), {
        spanProvider: createReadSpanProvider(),
      }) as unknown as {
        execute(args: unknown, exec: unknown): Promise<{ text: string }>;
      };
      const { text } = await tool.execute(
        { path: "guide.md", mode: "outline" },
        makeExec(cwd)({}) as never,
      );
      expect(text).toContain("◤ outline · guide.md · 3 symbols in 12 lines · 2 folded regions");
      expect(text.split("\n").filter((line) => line.startsWith("[L"))).toEqual([
        "[L1 · section Guide (1-12)]",
        "[L5 · section Guide > section Language (5-9)]",
        "[L10 · section Guide > section Next (10-12)]",
      ]);
      expect(rowsOf(text)).toEqual(["# Guide", "## Language", "## Next"]);
      expect(text).not.toContain("Alpha.");
    });
  });

  it("names the miss for Setext and heading-less Markdown files", async () => {
    for (const [name, content] of [
      ["setext.md", "Title\n===\n\n# A\n"],
      ["empty.md", "plain\ntext\n"],
      ["unclosed.md", "# A\n```\n# B\n"],
    ] as const) {
      await withTempFile(name, content, async ({ cwd }) => {
        const tool = buildReadTool(localIO(), {
          spanProvider: createReadSpanProvider(),
        }) as unknown as {
          execute(args: unknown, exec: unknown): Promise<{ text: string }>;
        };
        const { text } = await tool.execute(
          { path: name, mode: "outline" },
          makeExec(cwd)({}) as never,
        );
        expect(rowsOf(text)).toEqual([]);
        expect(text).toContain("[No symbols found.]");
      });
    }
  });
});

describe("sanitizeHeaderName", () => {
  it("strips brackets and controls, collapses whitespace, and caps at 60 code points", () => {
    expect(sanitizeHeaderName("  evil]\n[L1 \u0001\u200Bfunction   x  ")).toBe(
      "evil L1 function x",
    );
    expect(sanitizeHeaderName("😀".repeat(70))).toBe("😀".repeat(60));
    expect(sanitizeHeaderName(`${"\u200B".repeat(100)}${"a".repeat(70)}`)).toBe("a".repeat(60));
    expect(sanitizeHeaderName("   \t  ")).toBe("");
  });

  it.each([
    ["empty input", "", ""],
    ["whitespace-only input", " \t\n ", ""],
    ["controls-only input", " \u200B\u0001 ", ""],
    ["brackets stripped", "[a]b[c]", "abc"],
    ["bracket inside a whitespace run does not break it", "a [ b", "a b"],
    ["bracket after a space", "a ]b", "a b"],
    ["whitespace runs collapse", "a \t\n  b", "a b"],
    ["unicode whitespace collapses", "a\u00A0\u2003\u2028b", "a b"],
    ["Cc controls stripped", "a\u0001\u001Fb", "ab"],
    ["NEL (Cc but not JS whitespace) stripped", "a\u0085b", "ab"],
    ["Cf controls stripped", "a\u200B\u200E\u2060b", "ab"],
    ["Cf breaks a whitespace run", "a \u200B b", "a  b"],
    ["FEFF counts as whitespace", "a\uFEFFb", "a b"],
    ["kept prefix caps at 60 code points", "a".repeat(70), "a".repeat(60)],
    [
      "emoji cap counts code points, not UTF-16 units",
      `${"a".repeat(59)}\u{1F600}\u{1F600}`,
      `${"a".repeat(59)}\u{1F600}`,
    ],
    ["outer whitespace trimmed", "  a b  ", "a b"],
  ])("matches the sanitizer contract: %s", (_label, input, expected) => {
    expect(sanitizeHeaderName(input)).toBe(expected);
  });

  it("formats many rows under a huge ancestor title in bounded time", () => {
    const hugeTitle = "a".repeat(1_000_000);
    const text = `# ${hugeTitle}\n${"## Sub\n".repeat(500)}`;
    const symbols = markdownOutlineSymbols(text);
    const started = performance.now();
    const headers = symbols.map(formatOutlineRowHeader);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(headers[0]).toBe(`[L1 · section ${"a".repeat(60)} (1-501)]`);
    expect(headers[1]).toBe(`[L2 · section ${"a".repeat(60)} > section Sub]`);
    expect(headers.at(-1)).toContain("section Sub");
  });

  it("formats many rows under a skipped-heavy ancestor title in bounded time", () => {
    const skippedTitle = `a${" ".repeat(80_000)}${"\u200B".repeat(80_000)}${"[".repeat(40_000)}b`;
    const text = `# ${skippedTitle}\n${"## Sub\n".repeat(500)}`;
    const symbols = markdownOutlineSymbols(text);
    expect(symbols[1]!.chain[0]).toBe(symbols[0]!.chain[0]);
    const started = performance.now();
    const headers = symbols.map(formatOutlineRowHeader);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(headers[0]).toBe("[L1 \u00B7 section a b (1-501)]");
    expect(headers[1]).toBe("[L2 \u00B7 section a b > section Sub]");
    expect(headers.at(-1)).toContain("section a b > section Sub");
  });
});
