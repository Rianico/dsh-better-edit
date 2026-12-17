import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ERROR_REGISTRY, formatError } from "../../src/domain-errors.js";

/**
 * #124 pin — the README error tables mirror the live vocabulary.
 *
 * Both READMEs list the codes a model can see. They drifted twice: `README.md` was
 * missing 16 of the 29 model-facing codes (including `E_ENCODING_UNWRITABLE`), and
 * `README.zh.md` still listed 14 pre-rename names that `src/` no longer produces.
 *
 * This test is the refutable half of the fix: the docs name every `audience: "MODEL"`
 * code and no other `E_*` token. Adding a code without documenting it, or leaving a
 * retired name in the docs, fails here.
 */

const ROOT = join(import.meta.dirname, "..", "..");
const DOCS = ["README.md", "README.zh.md"] as const;

const MODEL_CODES = Object.entries(ERROR_REGISTRY)
  .filter(([, spec]) => spec.audience === "MODEL")
  .map(([code]) => code)
  .sort();

async function codesNamedIn(file: string): Promise<string[]> {
  const text = await readFile(join(ROOT, file), "utf8");
  return [...new Set(text.match(/\bE_[A-Z][A-Z0-9_]*\b/g) ?? [])].sort();
}

describe("README error vocabulary mirrors ERROR_REGISTRY", () => {
  for (const file of DOCS) {
    it(`${file} names every model-facing code`, async () => {
      const named = await codesNamedIn(file);
      expect(MODEL_CODES.filter((code) => !named.includes(code))).toEqual([]);
    });

    it(`${file} names no retired code`, async () => {
      const named = await codesNamedIn(file);
      expect(named.filter((code) => !MODEL_CODES.includes(code))).toEqual([]);
    });
  }
});
describe("E_LARGE_FILE README rows keep per-arm remedies", () => {
  for (const file of DOCS) {
    it(`${file} names read/edit arms without a generic split remedy`, async () => {
      const text = await readFile(join(ROOT, file), "utf8");
      const row = text.split("\n").find((line) => line.startsWith("| `[E_LARGE_FILE]`"));
      expect(row, `${file} is missing the E_LARGE_FILE table row`).toBeDefined();
      expect(row).toContain("`read`");
      expect(row).toContain("`edit`");
      expect(row).not.toContain("split the file");
      expect(row).not.toContain("拆分文件");
    });
  }

  it("registers E_LARGE_FILE without a declaration-only remedy", () => {
    expect(ERROR_REGISTRY.E_LARGE_FILE).not.toHaveProperty("remedy");
  });
});

describe("E_STORE_NEWER_VERSION remedy pointers", () => {
  it("names the store path, storeDir, env override, and config path without corruption words", () => {
    const rendered = formatError("E_STORE_NEWER_VERSION", {
      path: "/store/dir/hash-store-v11.sqlite",
      storedVersion: 12,
      supportedVersion: 11,
      storeDir: "/store/dir",
      configPath: "/home/.dsh/plugins/dsh-better-edit/config.yaml",
    });
    expect(rendered).toContain("/store/dir/hash-store-v11.sqlite");
    expect(rendered).toContain("/store/dir");
    expect(rendered).toContain("DSH_BETTER_EDIT_STORE_DIR");
    expect(rendered).toContain("/home/.dsh/plugins/dsh-better-edit/config.yaml");
    expect(rendered).not.toMatch(/corrupt|not a database|malformed|database disk image/i);
  });
});
