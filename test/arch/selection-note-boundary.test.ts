import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import { GRAMMAR_MANIFEST } from "../../src/selection-note/grammar-manifest.js";

const SRC = join(import.meta.dirname, "..", "..", "src", "selection-note");
const GRAMMARS = join(import.meta.dirname, "..", "fixtures", "grammars");

function sources(): Array<{ name: string; text: string }> {
  return readdirSync(SRC)
    .filter((name) => name.endsWith(".ts"))
    .map((name) => ({ name, text: readFileSync(join(SRC, name), "utf8") }));
}

describe("selection-note boundary: the wasm host stays optional", () => {
  it("has no static value import of web-tree-sitter", () => {
    const offenders = sources().filter(({ text }) =>
      /^\s*import\s+(?!type\s)[^;\n]*["']web-tree-sitter["']/m.test(text),
    );
    expect(offenders).toEqual([]);
  });

  it("names the runtime only in grammar-runtime.ts, through a dynamic import", () => {
    const named = sources().filter(({ text }) => text.includes(`"web-tree-sitter"`));
    expect(named.map(({ name }) => name).sort()).toEqual(["grammar-runtime.ts"]);
    expect(named[0]!.text).toContain('import("web-tree-sitter")');
  });

  it("declares the runtime as an optional dependency, never a required one", () => {
    const pkg = JSON.parse(
      readFileSync(join(import.meta.dirname, "..", "..", "package.json"), "utf8"),
    ) as {
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    expect(pkg.optionalDependencies?.["web-tree-sitter"]).toBe("0.27.1");
    expect(pkg.dependencies?.["web-tree-sitter"]).toBeUndefined();
  });
});

describe("selection-note boundary: fixture bytes match the committed pin", () => {
  it("every manifest digest is the configured fixture's uncompressed SHA-256", () => {
    for (const [language, entry] of Object.entries(GRAMMAR_MANIFEST)) {
      const compressed = readFileSync(join(GRAMMARS, `tree-sitter-${language}.wasm.gz`));
      const digest = createHash("sha256").update(gunzipSync(compressed)).digest("hex");
      expect(digest, language).toBe(entry.sha256);
    }
  });
});
