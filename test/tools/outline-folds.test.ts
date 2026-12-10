import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";

import { localIO } from "../../src/fs-bridge.js";
import { buildReadTool, type ReadToolOptions } from "../../src/tool-read.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import { canonicalSync } from "../../src/paths.js";
import { loadServedStore } from "../../src/hash-store.js";
import { DEFAULT_MAX_LINES } from "../../src/file-view.js";
import { loadOutlineFolds } from "../../src/session-view.js";
import { withWorkspace } from "../../src/workspace-context.js";
import type { SpanProvider } from "../../src/selection-note/provider-contract.js";
import { getText, makeExec, setupIntegrationTest, withTempFile } from "../support/fixtures.js";

beforeAll(async () => {
  await initHasher();
});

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

const SYMBOLS = [
  { name: "VERSION", kind: "constant" as const, line: 1 },
  { name: "helper", kind: "function" as const, line: 2 },
  { name: "Rectangle", kind: "class" as const, line: 5 },
  { name: "area", kind: "method" as const, line: 6 },
  { name: "create", kind: "function" as const, line: 10 },
];

type ReadValue = { text: string };

function providerFor(symbols: readonly { line: number }[] = SYMBOLS): SpanProvider {
  return {
    enclosingChain: () => null,
    outline: async () =>
      symbols.map((symbol) => ({ name: "x", kind: "constant", line: symbol.line })),
  } as unknown as SpanProvider;
}

function reader(options: ReadToolOptions) {
  const tool = buildReadTool(localIO(), options) as unknown as {
    execute(args: unknown, exec: unknown): Promise<ReadValue>;
  };
  return (cwd: string, args: Record<string, unknown>) =>
    tool.execute(args, makeExec(cwd)(args) as never);
}

function hashesOf(text: string): string[] {
  return text
    .split("\n")
    .filter((line) => /^[A-Za-z0-9]{4}│/.test(line))
    .map((line) => line.slice(0, 4));
}

async function foldsAt(cwd: string, path: string) {
  return withWorkspace(cwd, () => loadOutlineFolds("test-session", canonicalSync(path)));
}

async function storeFolds(cwd: string, path: string, folds: unknown): Promise<void> {
  await withWorkspace(cwd, async () => {
    const store = await loadServedStore();
    store.upsertOutlineFolds("test-session", canonicalSync(path), JSON.stringify(folds));
  });
}

async function rejection(promise: Promise<unknown>): Promise<{ code?: string; message: string }> {
  let error: unknown;
  try {
    await promise;
  } catch (e) {
    error = e;
  }
  if (error === undefined) throw new Error("expected the edit to reject");
  const shaped = error as { code?: string; message?: string };
  return {
    ...(shaped.code === undefined ? {} : { code: shaped.code }),
    message: shaped.message ?? String(error),
  };
}

describe("outline folds: the record", () => {
  it("records the gaps between declaration rows and reports them in the banner", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd, path }) => {
      const { text } = await reader({ spanProvider: providerFor() })(cwd, {
        path: "sample.ts",
        mode: "outline",
      });
      expect(text).toContain("◤ outline · sample.ts · 5 symbols in 12 lines · 2 folded regions");
      expect(await foldsAt(cwd, path)).toEqual([
        { startLine: 3, endLine: 4 },
        { startLine: 7, endLine: 9 },
      ]);
    });
  });

  it("clears the record on a full read", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd, path }) => {
      await reader({ spanProvider: providerFor() })(cwd, { path: "sample.ts", mode: "outline" });
      expect(await foldsAt(cwd, path)).toHaveLength(2);

      await reader({ spanProvider: providerFor() })(cwd, { path: "sample.ts" });
      expect(await foldsAt(cwd, path)).toEqual([]);
    });
  });

  it("stores no folds after a non-outline page", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd, path }) => {
      await reader({ spanProvider: providerFor() })(cwd, { path: "sample.ts", mode: "outline" });
      await reader({ spanProvider: providerFor() })(cwd, {
        path: "sample.ts",
        offset: 11,
        limit: 1,
      });
      expect(await foldsAt(cwd, path)).toEqual([]);
    });
  });

  it("reports the same folded-region count the truncated record stores", async () => {
    const declarations = DEFAULT_MAX_LINES + 100;
    const lines = Array.from({ length: declarations * 2 }, (_, index) =>
      index % 2 === 0 ? `const A${index / 2 + 1} = ${index / 2 + 1};` : "filler",
    );
    const symbols = Array.from({ length: declarations }, (_, index) => ({
      line: index * 2 + 1,
    }));
    await withTempFile("many.ts", `${lines.join("\n")}\n`, async ({ cwd, path }) => {
      const { text } = await reader({
        spanProvider: {
          enclosingChain: () => null,
          outline: async () =>
            symbols.map((symbol) => ({ name: "x", kind: "constant", ...symbol })),
        } as unknown as SpanProvider,
      })(cwd, { path: "many.ts", mode: "outline" });

      const weird = /· (\d+) folded regions/.exec(text);
      expect(weird).not.toBeNull();
      const bannerCount = Number(weird![1]);
      const stored = await foldsAt(cwd, path);
      expect(bannerCount).toBe(stored.length);
      expect(stored.length).toBe(DEFAULT_MAX_LINES - 1);
    });
  });

  it("stores no folds for an empty outline", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd, path }) => {
      await reader({ spanProvider: providerFor() })(cwd, { path: "sample.ts", mode: "outline" });
      await reader({ spanProvider: providerFor([]) })(cwd, {
        path: "sample.ts",
        mode: "outline",
      });
      expect(await foldsAt(cwd, path)).toEqual([]);
    });
  });
});

describe("outline folds: the stale-range gate", () => {
  it("refuses a multi-line replacement across an unserved fold with a fresh range", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd, path }) => {
      const before = readFileSync(path, "utf-8");
      const { text } = await reader({ spanProvider: providerFor() })(cwd, {
        path: "sample.ts",
        mode: "outline",
      });
      const hashes = hashesOf(text);
      const { editTool } = setupIntegrationTest(cwd);

      const error = await rejection(
        editTool.execute("e", {
          path: "sample.ts",
          edits: [[hashes[0]!, hashes[2]!, 'const VERSION = "2.0";']],
        }),
      );

      expect(error.message).toContain("[E_STALE_RANGE]");
      expect(error.message).toContain("folded outline body");
      expect(error.message.match(/[A-Za-z0-9]{4}│/g)?.length).toBeGreaterThan(1);
      expect(readFileSync(path, "utf-8")).toBe(before);
    });
  });

  it("applies a single-line replacement on a declaration row", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd, path }) => {
      const { text } = await reader({ spanProvider: providerFor() })(cwd, {
        path: "sample.ts",
        mode: "outline",
      });
      const [first] = hashesOf(text);
      const { editTool } = setupIntegrationTest(cwd);
      const edited = await editTool.execute("e", {
        path: "sample.ts",
        edits: [[first, first, 'const VERSION = "2.0";']],
      });
      expect(getText(edited)).toContain("Successfully edited");
      expect(readFileSync(path, "utf-8")).toContain('const VERSION = "2.0";');
    });
  });

  it("applies a point insertion beside a declaration row", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd, path }) => {
      const { text } = await reader({ spanProvider: providerFor() })(cwd, {
        path: "sample.ts",
        mode: "outline",
      });
      const [, second] = hashesOf(text);
      const { editTool } = setupIntegrationTest(cwd);
      const edited = await editTool.execute("e", {
        path: "sample.ts",
        edits: [{ anchor_from: second, anchor_to: second, text: "const ADDED = 1;", at: "after" }],
      });
      expect(getText(edited)).toContain("Successfully edited");
      expect(readFileSync(path, "utf-8")).toContain("const ADDED = 1;");
    });
  });

  it("disarms once the folded lines are served", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd, path }) => {
      const { text } = await reader({ spanProvider: providerFor() })(cwd, {
        path: "sample.ts",
        mode: "outline",
      });
      const hashes = hashesOf(text);
      const { editTool, readTool } = setupIntegrationTest(cwd);
      await readTool.execute("r", { path: "sample.ts", windows: [{ offset: 3, limit: 2 }] });

      const edited = await editTool.execute("e", {
        path: "sample.ts",
        edits: [[hashes[0]!, hashes[2]!, "A\nB\nC\nD\nE"]],
      });
      expect(getText(edited)).toContain("Successfully edited");
      expect(readFileSync(path, "utf-8")).toBe(
        "A\nB\nC\nD\nE\n  area(): number {\n    return 1;\n  }\n}\nexport function create(): number {\n  return 1;\n}\n",
      );
    });
  });

  it("keeps the gate inert for an unparsable fold record", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd, path }) => {
      const { text } = await reader({ spanProvider: providerFor() })(cwd, {
        path: "sample.ts",
        mode: "outline",
      });
      const hashes = hashesOf(text);
      await storeFolds(cwd, path, "not-a-fold-record");
      const { editTool } = setupIntegrationTest(cwd);
      const edited = await editTool.execute("e", {
        path: "sample.ts",
        edits: [[hashes[0]!, hashes[2]!, 'const VERSION = "2.0";']],
      });
      expect(getText(edited)).toContain("Successfully edited");
    });
  });

  it("fails closed for a stale, misaligned record instead of erasing", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd, path }) => {
      const before = readFileSync(path, "utf-8");
      const { text } = await reader({ spanProvider: providerFor() })(cwd, {
        path: "sample.ts",
        mode: "outline",
      });
      const hashes = hashesOf(text);
      await storeFolds(cwd, path, [
        { startLine: 2, endLine: 4 },
        { startLine: 7, endLine: 9 },
      ]);
      const { editTool } = setupIntegrationTest(cwd);
      const error = await rejection(
        editTool.execute("e", {
          path: "sample.ts",
          edits: [[hashes[0]!, hashes[2]!, 'const VERSION = "2.0";']],
        }),
      );
      expect(error.message).toContain("[E_STALE_RANGE]");
      expect(readFileSync(path, "utf-8")).toBe(before);
    });
  });
});

describe("outline folds: mirror disarm", () => {
  it("lets a served fold line disarm even when the record still names it", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd, path }) => {
      const { text } = await reader({ spanProvider: providerFor() })(cwd, {
        path: "sample.ts",
        mode: "outline",
      });
      const hashes = hashesOf(text);
      const { editTool, readTool } = setupIntegrationTest(cwd);
      await readTool.execute("r", { path: "sample.ts", windows: [{ offset: 3, limit: 2 }] });
      await storeFolds(cwd, path, [{ startLine: 3, endLine: 4 }]);

      const edited = await editTool.execute("e", {
        path: "sample.ts",
        edits: [[hashes[0]!, hashes[2]!, "A\nB\nC\nD\nE"]],
      });
      expect(getText(edited)).toContain("Successfully edited");
    });
  });
});
