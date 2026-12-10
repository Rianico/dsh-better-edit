import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { localIO } from "../../src/fs-bridge.js";
import { buildReadTool, type ReadToolOptions } from "../../src/tool-read.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import { createReadSpanProvider } from "../../src/selection-note/read-provider.js";
import { primeGrammarForTests } from "../../src/selection-note/grammar-cache.js";
import { GRAMMAR_MANIFEST } from "../../src/selection-note/grammar-manifest.js";
import { makeExec, withTempFile } from "../support/fixtures.js";

beforeAll(async () => {
  await initHasher();
});

const ANCHOR_ROW = /^[A-Za-z0-9]{4}│/;

function fixtureBytes(language: string): Uint8Array {
  return gunzipSync(
    readFileSync(join("test", "fixtures", "grammars", `tree-sitter-${language}.wasm.gz`)),
  );
}

function prime(language: string, cacheRoot: string): void {
  primeGrammarForTests(language, fixtureBytes(language), { cacheRoot });
}

function reader(options: ReadToolOptions) {
  const tool = buildReadTool(localIO(), options) as unknown as {
    execute(args: unknown, exec: unknown): Promise<{ text: string }>;
  };
  return (cwd: string, args: Record<string, unknown>) =>
    tool.execute(args, makeExec(cwd)(args) as never);
}

function noteOf(text: string): string | undefined {
  return text.split("\n").find((line) => line.startsWith("◤ "));
}

function rowsOf(text: string): string[] {
  return text
    .split("\n")
    .filter((line) => ANCHOR_ROW.test(line))
    .map((line) => line.slice(line.indexOf("│") + 1));
}

describe("code note: a window names its enclosing declaration", () => {
  it("names the TypeScript method and class", async () => {
    const source = `class Greeter {
  greet(name: string) {
    return name;
  }
}
`;
    await withTempFile("greeter.ts", source, async ({ cwd }) => {
      const cacheRoot = join(cwd, "grammars");
      prime("typescript", cacheRoot);
      const { text } = await reader({
        spanProvider: createReadSpanProvider({ cacheRoot }),
      })(cwd, { path: "greeter.ts", offset: 3, limit: 1 });
      expect(noteOf(text)).toBe("◤ in class Greeter > method greet · span 2-4");
      expect(rowsOf(text)).toEqual(["    return name;"]);
    });
  });

  it("names the TSX method and class", async () => {
    const source = `class Greeter {
  greet(name: string) {
    return name;
  }
}
`;
    await withTempFile("greeter.tsx", source, async ({ cwd }) => {
      const cacheRoot = join(cwd, "grammars");
      prime("tsx", cacheRoot);
      const { text } = await reader({
        spanProvider: createReadSpanProvider({ cacheRoot }),
      })(cwd, { path: "greeter.tsx", offset: 3, limit: 1 });
      expect(noteOf(text)).toBe("◤ in class Greeter > method greet · span 2-4");
    });
  });

  it("names the Python method and class", async () => {
    const source = `class Greeter:
    def greet(self, name):
        return name
`;
    await withTempFile("greeter.py", source, async ({ cwd }) => {
      const cacheRoot = join(cwd, "grammars");
      prime("python", cacheRoot);
      const { text } = await reader({
        spanProvider: createReadSpanProvider({ cacheRoot }),
      })(cwd, { path: "greeter.py", offset: 3, limit: 1 });
      expect(noteOf(text)).toBe("◤ in class Greeter > method greet · span 2-3");
      expect(rowsOf(text)).toEqual(["        return name"]);
    });
  });

  it("names the Go receiver method", async () => {
    const source = `package main

type Greeter struct{}

func (g Greeter) Greet(name string) string {
\treturn name
}
`;
    await withTempFile("greeter.go", source, async ({ cwd }) => {
      const cacheRoot = join(cwd, "grammars");
      prime("go", cacheRoot);
      const { text } = await reader({
        spanProvider: createReadSpanProvider({ cacheRoot }),
      })(cwd, { path: "greeter.go", offset: 6, limit: 1 });
      expect(noteOf(text)).toBe("◤ in method Greet · span 5-7");
      expect(rowsOf(text)).toEqual(["\treturn name"]);
    });
  });

  it("names the Rust impl method", async () => {
    const source = `struct Greeter {
    name: String,
}

impl Greeter {
    fn greet(&self) -> String {
        self.name.clone()
    }
}
`;
    await withTempFile("greeter.rs", source, async ({ cwd }) => {
      const cacheRoot = join(cwd, "grammars");
      prime("rust", cacheRoot);
      const { text } = await reader({
        spanProvider: createReadSpanProvider({ cacheRoot }),
      })(cwd, { path: "greeter.rs", offset: 7, limit: 1 });
      expect(noteOf(text)).toBe("◤ in impl Greeter > method greet · span 6-8");
      expect(rowsOf(text)).toEqual(["        self.name.clone()"]);
    });
  });
});

describe("code note: failure posture keeps the exact window", () => {
  it("serves the window with no note when the runtime is absent", async () => {
    const source = "export function greet() {\n  return 1;\n}\n";
    const onFault = vi.fn();
    await withTempFile("app.ts", source, async ({ cwd }) => {
      const { text } = await reader({
        spanProvider: createReadSpanProvider({
          cacheRoot: join(cwd, "grammars"),
          runtimeAvailable: async () => false,
        }),
        onProviderFault: onFault,
      })(cwd, { path: "app.ts", offset: 2, limit: 1 });
      expect(noteOf(text)).toBeUndefined();
      expect(rowsOf(text)).toEqual(["  return 1;"]);
      expect(onFault).toHaveBeenCalledTimes(1);
      expect(String(onFault.mock.calls[0]![0])).toContain("runtime_absent");
    });
  });

  it("serves the window with no note when the grammar fetch fails", async () => {
    const source = "export function greet() {\n  return 1;\n}\n";
    const onFault = vi.fn();
    await withTempFile("app.ts", source, async ({ cwd }) => {
      const { text } = await reader({
        spanProvider: createReadSpanProvider({
          cacheRoot: join(cwd, "grammars"),
          fetchImpl: async () => new Response("nope", { status: 500 }),
        }),
        onProviderFault: onFault,
      })(cwd, { path: "app.ts", offset: 2, limit: 1 });
      expect(noteOf(text)).toBeUndefined();
      expect(rowsOf(text)).toEqual(["  return 1;"]);
      expect(String(onFault.mock.calls[0]![0])).toContain("grammar_unavailable");
    });
  });

  it("degrades to cold inside the budget and leaves the read complete", async () => {
    const source = "export function greet() {\n  return 1;\n}\n";
    await withTempFile("app.ts", source, async ({ cwd }) => {
      const cacheRoot = join(cwd, "grammars");
      const slow = createReadSpanProvider({
        cacheRoot,
        timeoutMs: 5,
        fetchImpl: async () => {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return new Response(fixtureBytes("typescript"), { status: 200 });
        },
      });
      const { text } = await reader({ spanProvider: slow })(cwd, {
        path: "app.ts",
        offset: 2,
        limit: 1,
      });
      expect(noteOf(text)).toBeUndefined();
      expect(rowsOf(text)).toEqual(["  return 1;"]);
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
  });

  it("replaces a digest-mismatched cache entry before it is parsed", async () => {
    const source = "export function greet() {\n  return 1;\n}\n";
    await withTempFile("app.ts", source, async ({ cwd }) => {
      const cacheRoot = join(cwd, "grammars");
      const expected = GRAMMAR_MANIFEST.typescript!;
      mkdirSync(cacheRoot, { recursive: true });
      writeFileSync(
        join(cacheRoot, `typescript-${expected.version}-${expected.sha256.slice(0, 16)}.wasm`),
        "corrupt",
        { flag: "w" },
      );
      const provider = createReadSpanProvider({
        cacheRoot,
        fetchImpl: async () => new Response(fixtureBytes("typescript"), { status: 200 }),
      });
      const { text } = await reader({ spanProvider: provider })(cwd, {
        path: "app.ts",
        offset: 2,
        limit: 1,
      });
      expect(noteOf(text)).toBe("◤ in function greet · span 1-3");
      expect(rowsOf(text)).toEqual(["  return 1;"]);
    });
  });
});
