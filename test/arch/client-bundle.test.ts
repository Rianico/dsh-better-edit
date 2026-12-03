/**
 * Client-bundle contract pin (#247, #248, #250, #280). The web half is only correct if the loader can
 * execute it, so this cell runs the real build script into a throwaway directory and reads what
 * shipped: the `window.__ModuleLoader__` wrapper, BOTH toolview registrations (`edit`, `read`) at
 * one shadowing rank, a dependency-free graph, `require(...)` calls for React and the UI primitives
 * instead of inlined copies, and the `data-dsh-better-edit-view` marker hoisted to one const and
 * referenced once per card branch (diff, read, generic), so the live checklist can tell a row that
 * mounted without a card from a view that never mounted.
 *
 * Live-DOM screenshot against a restored 0.2.1-rc.2 web profile is deferred to an operator-run
 * follow-up recorded in T4 (#245); this test asserts the bundle contract instead.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..");

describe("client bundle shape (#247, #248)", () => {
  it("emits a loader-wrapped edit+read registration with external React and primitives", () => {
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
      expect(bundle).toContain('"read"');
      expect(bundle).toContain("data-dsh-better-edit-view");
      expect(
        bundle.match(/data-dsh-better-edit-view/g)?.length,
        "one hoisted const declares the attribute name, so the literal appears once",
      ).toBe(1);
      expect(
        bundle.match(/\[TOOLVIEW_VIEW_ATTRIBUTE\]:/g)?.length,
        "the computed key is written once per card branch: diff, read, generic",
      ).toBe(3);
      expect(bundle).toMatch(/\[TOOLVIEW_VIEW_ATTRIBUTE\]:\s*TOOLVIEW_VIEW_MARKERS\.diff\b/);
      expect(bundle).toMatch(/\[TOOLVIEW_VIEW_ATTRIBUTE\]:\s*TOOLVIEW_VIEW_MARKERS\.read\b/);
      expect(bundle).toMatch(/\[TOOLVIEW_VIEW_ATTRIBUTE\]:\s*TOOLVIEW_VIEW_MARKERS\.generic\b/);
      expect(
        bundle.match(/priority:\s*-1/g)?.length,
        "one shadowing rank per row, both rows in the one bundle",
      ).toBe(2);
      expect(bundle).toContain('require("react")');
      expect(bundle).toContain('require("@deepseek-ai/dsh-client-ui-primitives")');
      expect(bundle, "the edit card composes the host's own row atom").toContain("DisclosureRow");
      expect(bundle, "the summary renders the path through the host chip").toContain("PathLabel");
      expect(
        bundle,
        "the edit card renders the server's rows, so it no longer hands them to DiffBlock",
      ).not.toContain("DiffBlock");
      expect(bundle).not.toContain("maxEditLength");
      expect(bundle, "no Node Buffer reaches the browser graph").not.toContain("Buffer");
      expect(bundle, "no domain error class reaches the browser graph").not.toContain(
        "DomainError",
      );
      expect(() => readFileSync(join(outDir, "client-body.js"), "utf8")).toThrow();
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 60000);
});
