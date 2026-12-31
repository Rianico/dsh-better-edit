import { beforeAll, describe, expect, it, vi } from "vitest";
import iconv from "iconv-lite";

import { localIO } from "../../src/fs-bridge.js";
import { buildReadTool, type ReadToolOptions } from "../../src/tool-read.js";
import { buildEditTool } from "../../src/tool-edit.js";
import { assertReadRequest } from "../../src/contract.js";
import { DEFAULT_MAX_LINES, OUTLINE_IGNORED_WINDOWS_WARNING } from "../../src/file-view.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import { loadServed } from "../../src/session-view.js";
import { _resetConfigCache } from "../../src/store-config.js";
import { withWorkspace } from "../../src/workspace-context.js";
import type { SpanProvider } from "../../src/selection-note/provider-contract.js";
import type { OutlineSymbol } from "../../src/selection-note/ast-provider.js";
import { makeExec, makeTestSandbox, withTempBytes, withTempFile } from "../support/fixtures.js";

beforeAll(async () => {
  await initHasher();
});

const ANCHOR_ROW = /^[A-Za-z0-9]{4}│/;

const SAMPLE = `const VERSION = "1.0";
function helper() {
  return VERSION;
}
export class Rectangle {
  area(): number {
    return 1;
  }
}
export function create(): number {
  return 1;
}
`;

function outlineLevel(
  name: string,
  kind: OutlineSymbol["kind"],
  startLine: number,
  endLine: number,
  exported = false,
) {
  return { name, kind, startLine, endLine, exported };
}

function outlineRow(
  name: string,
  kind: OutlineSymbol["kind"],
  line: number,
  endLine = line,
  exported = false,
  enclosing?: ReturnType<typeof outlineLevel>,
): OutlineSymbol {
  const self = outlineLevel(name, kind, line, endLine, exported);
  return {
    name,
    kind,
    line,
    startLine: line,
    endLine,
    exported,
    chain: enclosing === undefined ? [self] : [enclosing, self],
  };
}

const SYMBOLS: readonly OutlineSymbol[] = [
  outlineRow("VERSION", "constant", 1),
  outlineRow("helper", "function", 2, 4),
  outlineRow("Rectangle", "class", 5, 9, true),
  outlineRow("area", "method", 6, 8, false, outlineLevel("Rectangle", "class", 5, 9, true)),
  outlineRow("create", "function", 10, 12, true),
];

type OutlineFake = SpanProvider & {
  outline?: (file: string) => Promise<readonly { line: number }[]>;
};

function makeProvider(options: {
  symbols?: readonly { line: number }[];
  chain?: SpanProvider["enclosingChain"];
  outline?: OutlineFake["outline"];
}): SpanProvider {
  const provider: OutlineFake = {
    enclosingChain: options.chain ?? (() => null),
    ...(options.symbols === undefined ? {} : { outline: async () => options.symbols! }),
    ...(options.outline === undefined ? {} : { outline: options.outline }),
  };
  return provider;
}

function reader(options: ReadToolOptions) {
  const tool = buildReadTool(localIO(), options) as unknown as {
    execute(args: unknown, exec: unknown): Promise<{ text: string }>;
  };
  return (cwd: string, args: Record<string, unknown>) =>
    tool.execute(args, makeExec(cwd)(args) as never);
}

function rowsOf(text: string): string[] {
  return text
    .split("\n")
    .filter((line) => ANCHOR_ROW.test(line))
    .map((line) => line.slice(line.indexOf("│") + 1));
}

function hashesOf(text: string): string[] {
  return text
    .split("\n")
    .filter((line) => ANCHOR_ROW.test(line))
    .map((line) => line.slice(0, 4));
}

function noteLines(text: string): string[] {
  return text.split("\n").filter((line) => line.startsWith("◤ "));
}

describe("outline mode: admission and rows", () => {
  it("admits outline on the direct contract path", () => {
    expect(() => assertReadRequest({ path: "a.ts", mode: "outline" })).not.toThrow();
  });

  it("serves one leased anchor per declaration line and no body", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd, path }) => {
      const { text } = await reader({ spanProvider: makeProvider({ symbols: SYMBOLS }) })(cwd, {
        path: "sample.ts",
        mode: "outline",
      });
      expect(rowsOf(text)).toEqual([
        'const VERSION = "1.0";',
        "function helper() {",
        "export class Rectangle {",
        "  area(): number {",
        "export function create(): number {",
      ]);
      expect(text.split("\n").filter((line) => line.startsWith("[L"))).toEqual([
        "[L1 · constant VERSION]",
        "[L2 · function helper (2-4)]",
        "[L5 · export class Rectangle (5-9)]",
        "[L6 · export class Rectangle > method area (6-8)]",
        "[L10 · export function create (10-12)]",
      ]);
      expect(rowsOf(text)).not.toContain("  return VERSION;");
      expect(text).not.toMatch(/^[A-Za-z0-9]{4}│\}/m);
      const hashes = hashesOf(text);
      expect(hashes).toHaveLength(5);
      for (const hash of hashes) expect(hash).toMatch(/^[A-Za-z0-9]{4}$/);

      const served = await withWorkspace(cwd, () => loadServed("test-session", path));
      const servedPositions = served.flatMap((hash, index) => (hash === null ? [] : [index + 1]));
      expect(servedPositions).toEqual([1, 2, 5, 6, 10]);
    });
  });

  it("makes each declaration row a live edit anchor", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd }) => {
      const { text } = await reader({ spanProvider: makeProvider({ symbols: SYMBOLS }) })(cwd, {
        path: "sample.ts",
        mode: "outline",
      });
      const [first] = hashesOf(text);
      const editTool = buildEditTool(localIO(), makeTestSandbox()) as unknown as {
        execute(args: unknown, exec: unknown): Promise<{ text: string }>;
      };
      const edited = await editTool.execute(
        {
          file: "sample.ts",
          edits: [[first, first, 'const VERSION = "2.0";']],
        },
        makeExec(cwd)({}) as never,
      );
      expect(edited.text).toContain("Successfully edited");
    });
  });

  it("dedupes symbols that share one declaration line", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd }) => {
      const { text } = await reader({
        spanProvider: makeProvider({
          symbols: [
            outlineRow("Rectangle", "class", 5, 9, true),
            outlineRow(
              "T",
              "typeParameter",
              5,
              5,
              false,
              outlineLevel("Rectangle", "class", 5, 9, true),
            ),
            outlineRow("create", "function", 10, 12, true),
          ],
        }),
      })(cwd, { path: "sample.ts", mode: "outline" });
      expect(rowsOf(text)).toHaveLength(2);
      expect(text).toContain("3 symbols in 12 lines");
      expect(
        text.split("\n").filter((line) => line.startsWith("[L5 · export class Rectangle")),
      ).toHaveLength(1);
    });
  });

  it("renders a row header for a single-symbol outline", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd }) => {
      const { text } = await reader({
        spanProvider: makeProvider({ symbols: [outlineRow("VERSION", "constant", 1)] }),
      })(cwd, { path: "sample.ts", mode: "outline" });
      expect(text).toContain("[L1 · constant VERSION]\n");
      expect(rowsOf(text)).toHaveLength(1);
    });
  });

  it("renders symbol-driven headers for re-exports, type aliases, visibility, and chains", async () => {
    const source = [
      "export {",
      "  alpha,",
      "  beta,",
      '} from "./dep.js";',
      "type RangeBox = { from: number; to: number };",
      "export type PublicBox = RangeBox;",
      "type ToolDef = {",
      "  cancelArmedPreview(): void;",
      "};",
      "export function buildToolDef() {",
      "  return { async execute() {} };",
      "}",
      "",
    ].join("\n");
    const symbols: readonly OutlineSymbol[] = [
      outlineRow("", "re-export", 1, 4, true),
      outlineRow("RangeBox", "typeAlias", 5),
      outlineRow("PublicBox", "typeAlias", 6, 6, true),
      outlineRow("ToolDef", "typeAlias", 7, 9),
      outlineRow(
        "cancelArmedPreview",
        "method",
        8,
        8,
        false,
        outlineLevel("ToolDef", "typeAlias", 7, 9),
      ),
      outlineRow("buildToolDef", "function", 10, 12, true),
    ];
    await withTempFile("chain.ts", source, async ({ cwd }) => {
      const { text } = await reader({ spanProvider: makeProvider({ symbols }) })(cwd, {
        path: "chain.ts",
        mode: "outline",
      });
      expect(text.split("\n").filter((line) => line.startsWith("[L"))).toEqual([
        "[L1 · export re-export (1-4)]",
        "[L5 · type RangeBox]",
        "[L6 · export type PublicBox]",
        "[L7 · type ToolDef (7-9)]",
        "[L8 · type ToolDef > method cancelArmedPreview]",
        "[L10 · export function buildToolDef (10-12)]",
      ]);
    });
  });
});

describe("outline mode: banner and chrome", () => {
  it("shows one banner with the full shape and no per-row tick", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd }) => {
      const { text } = await reader({ spanProvider: makeProvider({ symbols: SYMBOLS }) })(cwd, {
        path: "sample.ts",
        mode: "outline",
      });
      expect(text).toContain("◤ outline · sample.ts · 5 symbols in 12 lines · 2 folded regions");
      expect(noteLines(text)).toHaveLength(1);
      expect(text).not.toContain("=== Lines");
      expect(text).not.toContain("[Lines ");
    });
  });

  it("ignores caller windows with exactly one named warning", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd }) => {
      const { text } = await reader({ spanProvider: makeProvider({ symbols: SYMBOLS }) })(cwd, {
        path: "sample.ts",
        mode: "outline",
        windows: [{ offset: 3, limit: 2 }],
      });
      expect(rowsOf(text)).toHaveLength(5);
      expect(text.split(OUTLINE_IGNORED_WINDOWS_WARNING)).toHaveLength(2);
    });
  });

  it("ignores caller offset and limit with the same warning", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd }) => {
      const { text } = await reader({ spanProvider: makeProvider({ symbols: SYMBOLS }) })(cwd, {
        path: "sample.ts",
        mode: "outline",
        offset: 2,
        limit: 1,
      });
      expect(rowsOf(text)).toHaveLength(5);
      expect(text).toContain(OUTLINE_IGNORED_WINDOWS_WARNING);
    });
  });

  it("admits a 17-window call that the capped modes refuse", async () => {
    const callerWindows = Array.from({ length: 17 }, (_, index) => ({
      offset: index + 1,
      limit: 1,
    }));
    expect(() =>
      assertReadRequest({ path: "sample.ts", windows: callerWindows, mode: "outline" }),
    ).not.toThrow();
    await withTempFile("sample.ts", SAMPLE, async ({ cwd }) => {
      const { text } = await reader({ spanProvider: makeProvider({ symbols: SYMBOLS }) })(cwd, {
        path: "sample.ts",
        mode: "outline",
        windows: callerWindows,
      });
      expect(rowsOf(text)).toHaveLength(5);
      expect(text).toContain(OUTLINE_IGNORED_WINDOWS_WARNING);
    });
  });

  it("keeps outline enabled when the note setting is off", async () => {
    process.env.DSH_BETTER_EDIT_SELECTION_RANGE = "false";
    _resetConfigCache();
    try {
      await withTempFile("sample.ts", SAMPLE, async ({ cwd }) => {
        const { text } = await reader({ spanProvider: makeProvider({ symbols: SYMBOLS }) })(cwd, {
          path: "sample.ts",
          mode: "outline",
        });
        expect(rowsOf(text)).toHaveLength(5);
        expect(text).toContain("◤ outline");
      });
    } finally {
      delete process.env.DSH_BETTER_EDIT_SELECTION_RANGE;
      _resetConfigCache();
    }
  });

  it("admits an outline larger than the caller-window cap", async () => {
    const lines = Array.from({ length: 20 }, (_, index) => `const A${index + 1} = ${index + 1};`);
    const symbols = lines.map((_, index) => ({ line: index + 1 }));
    await withTempFile("many.ts", `${lines.join("\n")}\n`, async ({ cwd }) => {
      const { text } = await reader({ spanProvider: makeProvider({ symbols }) })(cwd, {
        path: "many.ts",
        mode: "outline",
      });
      expect(rowsOf(text)).toHaveLength(20);
    });
  });
});

describe("outline mode: empty and failure posture", () => {
  it("serves [No symbols found.] and no banner for an empty list", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd }) => {
      const { text } = await reader({ spanProvider: makeProvider({ symbols: [] }) })(cwd, {
        path: "sample.ts",
        mode: "outline",
      });
      expect(rowsOf(text)).toEqual([]);
      expect(text).toContain("[No symbols found.]");
      expect(text).not.toContain("◤ outline");
    });
  });

  it("serves [No symbols found.] when the provider has no outline seam", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd }) => {
      const { text } = await reader({ spanProvider: makeProvider({}) })(cwd, {
        path: "sample.ts",
        mode: "outline",
      });
      expect(rowsOf(text)).toEqual([]);
      expect(text).toContain("[No symbols found.]");
    });
  });

  it("serves [No symbols found.] for a cold grammar answer", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd }) => {
      const { text } = await reader({
        spanProvider: makeProvider({ outline: async () => [] }),
      })(cwd, { path: "sample.ts", mode: "outline" });
      expect(rowsOf(text)).toEqual([]);
      expect(text).toContain("[No symbols found.]");
    });
  });

  it("keeps the warning alongside [No symbols found.]", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd }) => {
      const { text } = await reader({ spanProvider: makeProvider({ symbols: [] }) })(cwd, {
        path: "sample.ts",
        mode: "outline",
        windows: [{ offset: 3, limit: 2 }],
      });
      expect(text).toContain(OUTLINE_IGNORED_WINDOWS_WARNING);
      expect(text).toContain("[No symbols found.]");
    });
  });
});

describe("outline mode: no note, budget, disclosures", () => {
  it("never asks for and never prints a selection-range note", async () => {
    const chain = vi.fn(() => ({
      spans: [
        { start: 1, end: 11, kind: "class" as const, name: "Sample", source: "ast" as const },
      ],
    }));
    await withTempFile("sample.ts", SAMPLE, async ({ cwd }) => {
      const { text } = await reader({
        spanProvider: makeProvider({ symbols: SYMBOLS, chain }),
      })(cwd, { path: "sample.ts", mode: "outline" });
      expect(chain).not.toHaveBeenCalled();
      expect(text).not.toMatch(/^◤ in /m);
      expect(text).not.toContain(" · span ");
    });
  });

  it("truncates outline rows on the shared line budget", async () => {
    const count = DEFAULT_MAX_LINES + 100;
    const lines = Array.from(
      { length: count },
      (_, index) => `const A${index + 1} = ${index + 1};`,
    );
    const symbols = lines.map((_, index) => ({ line: index + 1 }));
    await withTempFile("many.ts", `${lines.join("\n")}\n`, async ({ cwd }) => {
      const { text } = await reader({ spanProvider: makeProvider({ symbols }) })(cwd, {
        path: "many.ts",
        mode: "outline",
      });
      expect(rowsOf(text)).toHaveLength(DEFAULT_MAX_LINES);
      expect(text).toContain(
        `[Outline truncated at the read budget: ${DEFAULT_MAX_LINES} of ${count} declaration lines shown.`,
      );
    });
  });

  it("keeps the mixed-EOL disclosure in outline mode", async () => {
    const mixed = "a.ts\nb\na.ts2\r\nc\n";
    await withTempFile("mixed.ts", mixed, async ({ cwd }) => {
      const { text } = await reader({
        spanProvider: makeProvider({ symbols: [{ line: 1 }, { line: 3 }] }),
      })(cwd, { path: "mixed.ts", mode: "outline" });
      expect(text).toContain("[W_MIXED_EOL]");
      expect(rowsOf(text)).toHaveLength(2);
    });
  });

  it("keeps an explicit encoding bind in outline mode", async () => {
    const bytes = iconv.encode("你好\nsecond\n", "gbk");
    await withTempBytes("gbk.ts", bytes, async ({ cwd }) => {
      const { text } = await reader({
        spanProvider: makeProvider({ symbols: [{ line: 1 }, { line: 2 }] }),
      })(cwd, { path: "gbk.ts", mode: "outline", encoding: "gbk" });
      expect(rowsOf(text)).toEqual(["你好", "second"]);
      expect(text).not.toContain("\uFFFD");
    });
  });
});
