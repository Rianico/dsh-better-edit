/**
 * Client-bundle contract pin (#247). The web half is only correct if the loader can execute it, so
 * this cell runs the real build script into a throwaway directory and reads what shipped: the
 * `window.__ModuleLoader__` wrapper, the `edit` toolview registration at a shadowing rank, and
 * `require(...)` calls for React and the UI primitives instead of inlined copies.
 *
 * Live-DOM screenshot against a restored 0.2.1-rc.2 web profile is deferred to an operator-run
 * follow-up recorded in T4 (#245); this test asserts the bundle contract instead.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..");

describe("client bundle shape (#247)", () => {
  it("emits a loader-wrapped edit registration with external React and primitives", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const outDir = mkdtempSync(join(ROOT, "tmp", "client-bundle-"));
    try {
      execFileSync(process.execPath, [join(ROOT, "scripts", "build-client.mjs"), outDir], {
        cwd: ROOT,
        stdio: "pipe",
      });
      const bundle = readFileSync(join(outDir, "client.js"), "utf8");
      expect(bundle.startsWith("window.__ModuleLoader__.load(")).toBe(true);
      expect(bundle).toContain('id: "dsh-better-edit"');
      expect(bundle).toContain("factory: (require)");
      expect(bundle).toContain("return module.exports");
      expect(bundle).toContain('"tool.call.toolview"');
      expect(bundle).toContain('"edit"');
      expect(bundle).toMatch(/priority:\s*-1/);
      expect(bundle).toContain('require("react")');
      expect(bundle).toContain('require("@deepseek-ai/dsh-client-ui-primitives")');
      expect(bundle).not.toContain("maxEditLength");
      expect(() => readFileSync(join(outDir, "client-body.js"), "utf8")).toThrow();
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 60000);
});
