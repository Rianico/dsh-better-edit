import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { READ_GUIDANCE } from "../../src/prompts.js";

const ROOT = join(import.meta.dirname, "..", "..");

function read(relative: string): string {
  return readFileSync(join(ROOT, relative), "utf8");
}

describe("ledger links — the outline/note port is recorded", () => {
  it("ADR-0064 points at ADR-0065 and no longer refuses outline", () => {
    const adr = read("docs/adr/0064-read-payload-mode-and-anchor-windows.md");
    expect(adr).toContain(
      "0065-read-chrome-leading-annotations-leased-outline-rows-and-the-fold-gate.md",
    );
    expect(adr).not.toContain("`outline` is not advertised and is refused on both paths");
    expect(
      read(
        "docs/adr/0065-read-chrome-leading-annotations-leased-outline-rows-and-the-fold-gate.md",
      ),
    ).toContain("Outline rows are leased point windows");
  });

  it("absorption plan names the pinned upstream and the port", () => {
    const plan = read("docs/absorption-plan.md");
    expect(plan).toContain("13b8496");
    expect(plan).toContain("ast-outline");
    expect(plan).toContain("ADR-0016 outline point anchors");
  });

  it("divergence register moves D-18 and D-23 to adapted, keeps the bash half upstream", () => {
    const register = read("docs/divergence-from-upstream.md");
    const row = (id: string): string =>
      register.split("\n").find((line) => line.startsWith(`| ${id} `)) ?? "";
    expect(row("D-18")).toContain("`ADAPTED-PORT`");
    expect(row("D-18")).toContain("bash-view half stays upstream-only (D-19)");
    expect(row("D-19")).toContain("`UPSTREAM-ONLY`");
    expect(row("D-23")).toContain("`ADAPTED-PORT`");
    expect(row("D-36")).toContain("`ADAPTED-PORT`");
    expect(row("D-17")).toContain("v12");
  });

  it("the register, glossary and design docs carry the shipped read contract", () => {
    const register = read("docs/divergence-from-upstream.md");
    const line = (needle: string): string =>
      register.split("\n").find((entry) => entry.includes(needle)) ?? "";
    expect(register).toContain("`HASH_STORE_VERSION = 12`");
    expect(register).not.toContain("`HASH_STORE_VERSION = 11`");
    expect(line("| Modes ")).toContain("outline");
    expect(line("| Modes ")).toContain("`ADAPTED-PORT`");
    expect(line("| Read expansion |")).toContain("selectionRange: true");
    expect(line("| Read expansion |")).toContain("DSH_BETTER_EDIT_SELECTION_RANGE");
    expect(register).not.toContain("| Read expansion / outline");
    expect(register).not.toContain("| Selection-range note           |");

    const glossary = read("GLOSSARY.md");
    expect(glossary).toContain("one leased single-line row per symbol declaration line");
    expect(glossary).toContain("ADR-0065");

    const design = read("docs/dsh-unique-design.md");
    expect(design).toContain("`served | verbatim | outline`");
    expect(design).not.toContain("`outline` is not advertised");
    expect(design).not.toContain("Read expansion providers | Would require an AST/symbol service");
    expect(design).toContain("| Read-expansion bash view / LSP source |");
    expect(design).not.toContain("| Read expansion providers |");
    expect(design).toContain("The provider seam is adopted (ADR-0065 decisions");
    expect(design).toContain("What stays out: bash-view interception and an LSP source.");

    const metaAdr = read("docs/adr/0055-served-session-meta-owns-live-state.md");
    expect(metaAdr).toContain("Amended by [ADR-0065]");
    expect(metaAdr).toContain("outline_folds` now exists");

    const chromeAdr = read(
      "docs/adr/0065-read-chrome-leading-annotations-leased-outline-rows-and-the-fold-gate.md",
    );
    expect(chromeAdr).toContain("innermost level is the only fault");
    expect(chromeAdr).toContain("non-outline served read that serves rows clears the record");
    expect(chromeAdr).toContain("zero-row page");
  });

  it("READMEs advertise outline and drop the unsupported claim", () => {
    for (const file of ["README.md", "README.zh.md"]) {
      const text = read(file);
      expect(text, file).toContain('"outline"');
      expect(text, file).not.toContain("`outline` is not supported");
      expect(text, file).not.toContain('不支持 `mode: "outline"`');
    }
  });

  it("CHANGELOG carries one unattributed Unreleased bullet for the port", () => {
    const changelog = read("CHANGELOG.md");
    const unreleased = changelog.slice(
      changelog.indexOf("## [Unreleased]"),
      changelog.indexOf("## [1.6.0]"),
    );
    const bullets = unreleased.split("\n").filter((line) => line.startsWith("* "));
    expect(bullets).toHaveLength(1);
    expect(bullets[0]).toContain("* **read:**");
    expect(bullets[0]).toContain("ADR-0065");
  });

  it("the seeded read guidance states outline instead of denying it", () => {
    const body = READ_GUIDANCE.lines.join("\n");
    expect(body).toContain('`mode: "outline"`');
    expect(body).not.toContain("`outline` is not supported");
  });

  it("ships the v1.9.0 read seed fixture", () => {
    const tags = readdirSync(join(ROOT, "test", "fixtures", "guidance-seeds"));
    expect(tags).toContain("v1.9.0");
    expect(read("test/fixtures/guidance-seeds/v1.9.0/read.md")).toContain('`mode: "outline"`');
  });
});
