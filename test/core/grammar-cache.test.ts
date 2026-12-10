import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  discardCachedGrammar,
  primeGrammarForTests,
  requestGrammar,
} from "../../src/selection-note/grammar-cache.js";
import {
  GRAMMAR_MANIFEST,
  grammarLanguageForFile,
} from "../../src/selection-note/grammar-manifest.js";
import { createAstSpanProvider } from "../../src/selection-note/ast-provider.js";
import { withTempDir } from "../support/fixtures.js";

const GRAMMAR_DIR = join("test", "fixtures", "grammars");

function fixtureBytes(language: string): Uint8Array {
  return gunzipSync(readFileSync(join(GRAMMAR_DIR, `tree-sitter-${language}.wasm.gz`)));
}

function responseFor(bytes: Uint8Array): Response {
  return new Response(bytes, { status: 200 });
}

describe("grammar manifest — the committed pin", () => {
  it("pins five languages with versioned URLs and 64-hex digests", () => {
    expect(Object.keys(GRAMMAR_MANIFEST).sort()).toEqual([
      "go",
      "python",
      "rust",
      "tsx",
      "typescript",
    ]);
    for (const entry of Object.values(GRAMMAR_MANIFEST)) {
      expect(entry.url).toContain(`/v${entry.version}/`);
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("maps the five extensions and leaves data paths alone", () => {
    expect(grammarLanguageForFile("a.ts")).toBe("typescript");
    expect(grammarLanguageForFile("a.mts")).toBe("typescript");
    expect(grammarLanguageForFile("a.tsx")).toBe("tsx");
    expect(grammarLanguageForFile("a.py")).toBe("python");
    expect(grammarLanguageForFile("a.go")).toBe("go");
    expect(grammarLanguageForFile("a.rs")).toBe("rust");
    expect(grammarLanguageForFile("a.csv")).toBeUndefined();
    expect(grammarLanguageForFile("Makefile")).toBeUndefined();
  });
});

describe("grammar cache — verified bytes only", () => {
  it("names the cache file with version and digest prefix and reads it back", async () => {
    await withTempDir("grammar-cache-", async (dir) => {
      const path = primeGrammarForTests("typescript", fixtureBytes("typescript"), {
        cacheRoot: dir,
      });
      expect(path.endsWith(`typescript-0.23.2-778025db5a8be0e7.wasm`)).toBe(true);
      const result = await requestGrammar("typescript", { cacheRoot: dir });
      expect(result.status).toBe("ready");
      if (result.status === "ready") expect(result.artifact.bytes.length).toBeGreaterThan(0);
    });
  });

  it("deletes a cache entry whose digest no longer matches and refetches verified bytes", async () => {
    await withTempDir("grammar-cache-", async (dir) => {
      const path = primeGrammarForTests("typescript", new Uint8Array([1, 2, 3]), {
        cacheRoot: dir,
      });
      const fetched: string[] = [];
      const result = await requestGrammar("typescript", {
        cacheRoot: dir,
        fetchImpl: async (url) => {
          fetched.push(String(url));
          return responseFor(fixtureBytes("typescript"));
        },
      });
      expect(result.status).toBe("ready");
      expect(fetched).toHaveLength(1);
      expect(readFileSync(path).equals(Buffer.from(fixtureBytes("typescript")))).toBe(true);
    });
  });

  it("rejects fetched bytes that miss the committed digest and caches nothing", async () => {
    await withTempDir("grammar-cache-", async (dir) => {
      const result = await requestGrammar("go", {
        cacheRoot: dir,
        fetchImpl: async () => responseFor(new Uint8Array([9, 9, 9])),
      });
      expect(result).toEqual({ status: "unavailable", language: "go" });
      expect(existsSync(join(dir, "go-0.25.0-9504573f352b20be.wasm"))).toBe(false);
    });
  });

  it("treats a failed fetch, a non-OK response and a missing fetch as unavailable", async () => {
    await withTempDir("grammar-cache-", async (dir) => {
      expect(
        await requestGrammar("rust", {
          cacheRoot: dir,
          fetchImpl: async () => {
            throw new Error("offline");
          },
        }),
      ).toEqual({ status: "unavailable", language: "rust" });
      expect(
        await requestGrammar("rust", {
          cacheRoot: dir,
          fetchImpl: async () => new Response("nope", { status: 500 }),
        }),
      ).toEqual({ status: "unavailable", language: "rust" });
      vi.stubGlobal("fetch", undefined);
      try {
        expect(
          await requestGrammar("rust", {
            cacheRoot: dir,
            manifest: { rust: GRAMMAR_MANIFEST.rust },
          }),
        ).toMatchObject({ status: "unavailable" });
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  it("reports cold inside the read budget while a slow fetch keeps running", async () => {
    await withTempDir("grammar-cache-", async (dir) => {
      const bytes = fixtureBytes("python");
      const first = await requestGrammar("python", {
        cacheRoot: dir,
        timeoutMs: 5,
        fetchImpl: async () => {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return responseFor(bytes);
        },
      });
      expect(first).toEqual({ status: "cold", language: "python" });

      await new Promise((resolve) => setTimeout(resolve, 80));
      const second = await requestGrammar("python", { cacheRoot: dir });
      expect(second.status).toBe("ready");
    });
  });

  it("reports an unsupported language as unavailable", async () => {
    expect(await requestGrammar("cobol")).toEqual({ status: "unavailable", language: "cobol" });
  });

  it("discards a corrupt cache entry without throwing", async () => {
    await withTempDir("grammar-cache-", async (dir) => {
      const path = join(dir, "keep.wasm");
      writeFileSync(path, "x");
      expect(() => discardCachedGrammar(path)).not.toThrow();
      expect(existsSync(path)).toBe(false);
      expect(() => discardCachedGrammar(path)).not.toThrow();
    });
  });
});

describe("grammar prefetch — warm only the languages in the working directory", () => {
  it("fetches the languages present and skips the rest", async () => {
    await withTempDir("grammar-prefetch-", async (dir) => {
      writeFileSync(join(dir, "app.ts"), "export const a = 1;\n");
      writeFileSync(join(dir, "main.go"), "package main\n");
      const urls: string[] = [];
      const provider = createAstSpanProvider({
        cacheRoot: join(dir, "cache"),
        runtimeAvailable: async () => true,
        fetchImpl: async (url) => {
          urls.push(String(url));
          const language = String(url).includes("typescript")
            ? "typescript"
            : String(url).includes("/go/")
              ? "go"
              : undefined;
          return language === undefined
            ? new Response("nope", { status: 404 })
            : responseFor(fixtureBytes(language));
        },
      });
      await provider.prefetch?.(dir);
      expect(urls.some((url) => url.includes("tree-sitter-typescript"))).toBe(true);
      expect(urls.some((url) => url.includes("tree-sitter-go"))).toBe(true);
      expect(urls.some((url) => url.includes("tree-sitter-python"))).toBe(false);
    });
  });

  it("does nothing when the runtime is absent", async () => {
    await withTempDir("grammar-prefetch-", async (dir) => {
      writeFileSync(join(dir, "app.ts"), "export const a = 1;\n");
      let calls = 0;
      const provider = createAstSpanProvider({
        cacheRoot: join(dir, "cache"),
        runtimeAvailable: async () => false,
        fetchImpl: async () => {
          calls += 1;
          return new Response("nope", { status: 500 });
        },
      });
      await provider.prefetch?.(dir);
      expect(calls).toBe(0);
      expect(provider.runtimeAbsent).toBe(true);
    });
  });
});
