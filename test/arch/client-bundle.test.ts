/**
 * Client-bundle contract pin (#247, #248, #250, #280, #281). The web half is only correct if the
 * loader can execute it, so this cell builds it into a throwaway directory and reads what shipped:
 * the `window.__ModuleLoader__` wrapper, BOTH toolview registrations (`edit`, `read`) at one
 * shadowing rank, a dependency-free graph, `require(...)` calls for React and the UI primitives
 * instead of inlined copies, and the `data-dsh-better-edit-view` marker hoisted to one const and
 * referenced once per card branch (diff, read, generic), so a row that mounted without a card is
 * distinguishable from one whose view never mounted. #281 adds the chips: every colour is a host
 * token (no literal `green`/`red`/`rgba(`); the refusal row matches the tool's own `[E_*]`.
 *
 * Live-DOM screenshot against a restored 0.2.1-rc.2 web profile is deferred to T4 (#245).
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
      expect(bundle, "the path chip is anchored by the host tooltip atom").toContain("Tooltip");
      expect(
        bundle,
        "the card knows the sub row kind, so it renders it as notice chrome, not content",
      ).toContain('"sub"');
      for (const marker of [
        "dsh-better-edit-path-chip",
        "dsh-better-edit-path-dir",
        "dsh-better-edit-path-name",
      ]) {
        expect(bundle, `the chip carries its own marker: ${marker}`).toContain(marker);
      }
      expect(bundle, "the host path atom hard-wires title, so the chip replaces it").not.toContain(
        "PathLabel",
      );
      expect(bundle, "only the row title prop survives; no native tooltip competes").toMatch(
        /title:\s*"Edit"/,
      );
      expect(bundle.match(/title:/g)?.length, "no title attribute on any card surface").toBe(1);
      for (const geometry of [
        "minmax(max-content, 1fr)",
        "6px 0 20px",
        "0 22px",
        "1lh",
        "calc(var(--dsh-content-font-size-secondary, 13px) - 2px)",
        "var(--dsw-font-markdown-code-block)",
        "var(--ds-font-family-code)",
        "--dsw-alias-label-caption",
        "--dsw-alias-label-primary",
      ]) {
        expect(bundle, `the card geometry mirrors the host: ${geometry}`).toContain(geometry);
      }
      expect(
        bundle,
        "the edit card renders the server's rows, so it no longer hands them to DiffBlock",
      ).not.toContain("DiffBlock");
      expect(bundle).not.toContain("maxEditLength");
      expect(bundle, "no Node Buffer reaches the browser graph").not.toContain("Buffer");
      expect(bundle, "no domain error class reaches the browser graph").not.toContain(
        "DomainError",
      );
      for (const token of [
        "--dsw-alias-state-success-primary",
        "--dsw-alias-state-error-primary",
        "--dsw-alias-code-diff-added",
        "--dsw-alias-code-diff-deleted",
        "--dsw-alias-label-tertiary",
        "--dsh-content-font-size-secondary",
      ]) {
        expect(bundle, `the card paints through the host theme: ${token}`).toContain(token);
      }
      expect(bundle, "no literal colour survives the tokenization").not.toMatch(
        /["'](?:green|red)["']|rgba\(/,
      );
      expect(() => readFileSync(join(outDir, "client-body.js"), "utf8")).toThrow();
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 60000);

  it("ships the typed refusal row with the tool's own code and text (#281)", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const outDir = mkdtempSync(join(ROOT, "tmp", "client-bundle-"));
    try {
      execFileSync(process.execPath, [join(ROOT, "scripts", "build-client.mjs"), outDir], {
        cwd: ROOT,
        stdio: "pipe",
      });
      const bundle = readFileSync(join(outDir, "client.js"), "utf8");
      expect(bundle, "the refusal header names its state").toContain('"refused"');
      expect(
        bundle,
        "the nothing-written phrase is the tool's, and the view only repeats it",
      ).toContain('"nothing written"');
      expect(
        bundle,
        "the code is matched out of the result text, so the view cannot invent one",
      ).toContain("E_[A-Z0-9_]+");
      expect(bundle, "no code vocabulary is compiled into the browser half").not.toMatch(
        /E_(?:SUSPICIOUS_TEXT|STALE_ANCHOR|BAD_PAYLOAD)/,
      );
      expect(bundle, "the refusal body is the raw text, never a per-code message").toContain(
        "dsh-better-edit-refusal-text",
      );
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 60000);
});
