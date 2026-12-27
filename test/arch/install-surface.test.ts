import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Install-surface manifest pin — the applicable slice of pi-better-edit@b0a3e30 (#101).
 *
 * Upstream ships an esbuild bundle as the extension entry because its host transpiles TypeScript
 * on every session start; that whole pipeline (build script, freshness/mutation guards, esbuild
 * dependency, import-ratio gate, CI matrix) is DECLINED here, because a dsh plugin's entry is the
 * tsc-built `lib/` and the bundle patch rides `cordis.patch.yml`.
 */

const ROOT = join(import.meta.dirname, "..", "..");

type Manifest = {
  main?: string;
  exports?: Record<string, { default?: string; types?: string } | string>;
  files?: string[];
  scripts?: Record<string, string>;
  dsh?: { bundle?: { patch?: string } };
};

const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as Manifest;

function exportEntry(): string | undefined {
  const root = pkg.exports?.["."];
  return typeof root === "string" ? root : root?.default;
}

/** Both fields spell the same file; `exports` conventionally carries the `./` prefix. */
function sameEntry(a: string | undefined, b: string | undefined): boolean {
  const norm = (value: string | undefined): string | undefined => value?.replace(/^\.\//, "");
  return norm(a) === norm(b);
}

/**
 * A script body with every `pnpm run <name>` / `npm run <name>` / `npm <name>`
 * reference expanded in place, depth-capped so a self-referencing script cannot
 * spin. The cell below pins an INVARIANT — the build runs and its exit is never
 * swallowed — not a spelling: `prepare` routes through the `build` script (which
 * is `clean && tsc`), so the check must follow the reference. Text-pinning
 * `prepare` instead would force the build body to be duplicated inline and would
 * leave `|| true` hidden one level down unguarded.
 */
function expandScript(body: string, depth = 3): string {
  const expanded = body.replace(/\b(?:pnpm|npm)(?:\s+run)?\s+([\w:-]+)/g, (match, name: string) => {
    const nested = pkg.scripts?.[name];
    return nested === undefined ? match : `${nested} `;
  });
  return expanded === body || depth === 0 ? body : expandScript(expanded, depth - 1);
}

describe("install surface (manifest)", () => {
  it("names the same single built entry through main and exports", () => {
    const entry = exportEntry();
    expect(entry).toBeDefined();
    expect(sameEntry(pkg.main, entry), "main and exports must name one entry").toBe(true);
    expect(pkg.main?.endsWith(".ts"), "main must point at built JS, not source").toBe(false);
    expect(pkg.main?.startsWith("lib/"), "main must live under the built lib/ tree").toBe(true);
  });

  it("ships the entry and the declared bundle patch in the tarball", () => {
    const patch = pkg.dsh?.bundle?.patch;
    expect(patch).toBeDefined();
    const shipped = pkg.files ?? [];
    expect(shipped).toContain("lib");
    expect(shipped).toContain(patch?.replace(/^\.\//, ""));
    expect(existsSync(join(ROOT, patch!))).toBe(true);
  });

  it("cannot swallow a failed build in prepare or prepublishOnly", () => {
    const prepare = pkg.scripts?.prepare ?? "";
    const prepublish = pkg.scripts?.prepublishOnly ?? "";
    const prepareChain = expandScript(prepare);
    const prepublishChain = expandScript(prepublish);
    expect(prepareChain, "prepare must reach tsc, directly or via a script it runs").toContain(
      "tsc",
    );
    expect(
      prepareChain,
      "neither prepare nor the scripts it runs may swallow a failure",
    ).not.toContain("|| true");
    expect(prepublish).toContain("npm run typecheck");
    expect(prepublish).toContain("npm test");
    expect(
      prepublishChain,
      "neither prepublishOnly nor the scripts it runs may swallow a failure",
    ).not.toContain("|| true");
  });

  it("ships the health subpath as its own built row", () => {
    const entry = pkg.exports?.["./health"];
    const built = typeof entry === "string" ? entry : entry?.default;
    const types = typeof entry === "string" ? undefined : entry?.types;
    expect(built).toBe("./lib/health.js");
    expect(types).toBe("./lib/types/health.d.ts");
    expect(existsSync(join(ROOT, "src", "health.ts"))).toBe(true);
  });

  it("mounts the health row after the main row in the bundle patch", () => {
    const patch = pkg.dsh?.bundle?.patch;
    expect(patch).toBeDefined();
    const text = readFileSync(join(ROOT, patch!), "utf8");
    const main = text.indexOf("name: dsh-better-edit\n");
    const healthRow = text.indexOf("name: dsh-better-edit/health");
    expect(main, "the main row is present").toBeGreaterThanOrEqual(0);
    expect(healthRow, "the health row follows the main row").toBeGreaterThan(main);
  });

  it("keeps the health row free of tool, fs, and guidance imports", () => {
    const source = readFileSync(join(ROOT, "src", "health.ts"), "utf8");
    const local = [...source.matchAll(/from\s+"(\.\/[^"]+)"/g)].map((match) => match[1]);
    // HACK: the deep-check re-export is a store leaf (node:sqlite types only) — no fs/tool/guidance surface
    expect(local.sort()).toEqual([
      "./install-diagnostics.js",
      "./notice-channel.js",
      "./required-services.js",
      "./store/deep-check.js",
    ]);
  });
});
