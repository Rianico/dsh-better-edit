import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createAstSpanProvider } from "../../src/selection-note/ast-provider.js";
import { primeGrammarForTests } from "../../src/selection-note/grammar-cache.js";
import { withTempFile } from "../support/fixtures.js";

function fixtureBytes(language: string): Uint8Array {
  return gunzipSync(
    readFileSync(join("test", "fixtures", "grammars", `tree-sitter-${language}.wasm.gz`)),
  );
}

function providerFor(source: string, language: string) {
  primeGrammarForTests(language, fixtureBytes(language));
  return createAstSpanProvider({ readTextFile: async () => source });
}

function outlineSummary(rows: readonly { name: string; kind: string; line: number }[]) {
  return rows.map(({ name, kind, line }) => ({ name, kind, line }));
}

describe("declaration lines: decorations never move a row", () => {
  it("keeps a TypeScript decorated method on its own line", async () => {
    const source = `class A {
  @sealed
  method() {}
}
`;
    await withTempFile("decorated.ts", source, async ({ path }) => {
      expect(outlineSummary(await providerFor(source, "typescript").outline(path))).toEqual([
        { name: "A", kind: "class", line: 1 },
        { name: "method", kind: "method", line: 3 },
      ]);
    });
  });

  it("keeps a TypeScript documented export on its own line", async () => {
    const source = `/** Doc. */
export class C {}
`;
    await withTempFile("doc.ts", source, async ({ path }) => {
      expect(outlineSummary(await providerFor(source, "typescript").outline(path))).toEqual([
        { name: "C", kind: "class", line: 2 },
      ]);
    });
  });

  it("keeps Python decorated definitions on their own lines", async () => {
    const source = `class C:
    @property
    def value(self):
        return 1

@wrapped
def top():
    pass
`;
    await withTempFile("decorated.py", source, async ({ path }) => {
      expect(outlineSummary(await providerFor(source, "python").outline(path))).toEqual([
        { name: "C", kind: "class", line: 1 },
        { name: "value", kind: "method", line: 3 },
        { name: "top", kind: "function", line: 7 },
      ]);
    });
  });

  it("keeps a Go documented function on its own line", async () => {
    const source = `package main

// Doc for Foo.
func Foo() {}
`;
    await withTempFile("doc.go", source, async ({ path }) => {
      expect(outlineSummary(await providerFor(source, "go").outline(path))).toEqual([
        { name: "Foo", kind: "function", line: 4 },
      ]);
    });
  });

  it("keeps a Rust documented and attributed item on its own line", async () => {
    const source = `/// Doc for Point.
#[derive(Debug)]
pub struct Point {
    x: i32,
}

#[inline]
pub fn run() {}
`;
    await withTempFile("decorated.rs", source, async ({ path }) => {
      expect(outlineSummary(await providerFor(source, "rust").outline(path))).toEqual([
        { name: "Point", kind: "struct", line: 3 },
        { name: "run", kind: "function", line: 8 },
      ]);
    });
  });

  it("emits no duplicate symbol rows", async () => {
    const source = `export interface Box<T> {
  open(): T;
}

export const VERSION = "1";
export function create() {}
`;
    await withTempFile("symbols.ts", source, async ({ path }) => {
      const rows = await providerFor(source, "typescript").outline(path);
      const keys = rows.map((row) => `${row.name}:${row.kind}:${row.line}`);
      expect(new Set(keys).size).toBe(keys.length);
      expect(rows.map(({ name, kind, line }) => ({ name, kind, line }))).toEqual([
        { name: "Box", kind: "interface", line: 1 },
        { name: "T", kind: "typeParameter", line: 1 },
        { name: "open", kind: "method", line: 2 },
        { name: "VERSION", kind: "constant", line: 5 },
        { name: "create", kind: "function", line: 6 },
      ]);
    });
  });
});
