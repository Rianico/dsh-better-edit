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
    expect(line("| Schema version ")).toContain("`HASH_STORE_VERSION = 13`");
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

  it("CHANGELOG records the outline/note port in the Unreleased ledger", () => {
    const changelog = read("CHANGELOG.md");
    const unreleased = changelog.slice(
      changelog.indexOf("## [Unreleased]"),
      changelog.indexOf("## [1.6.0]"),
    );
    const port = unreleased.split("\n").find((line) => line.startsWith("* **read:**"));
    expect(port).toBeDefined();
    expect(port).toContain("ADR-0065");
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

describe("ledger links — the invisible-codepoint port is recorded", () => {
  const register = read("docs/divergence-from-upstream.md");
  const row = (id: string): string =>
    register.split("\n").find((line) => line.startsWith(`| ${id} `)) ?? "";

  it("ADR-0067 states membership, honest decline, the E2E walk and the stale-sentence correction", () => {
    const adr = read("docs/adr/0067-invisible-codepoint-disclosure-on-the-edit-path.md");
    expect(adr).toContain("never the disposition of a particular occurrence");
    expect(adr).toContain("PRESENTATION_META_VERSION stays 2");
    expect(adr).toContain("docs/e2e-live-verification.md");
    expect(adr).toContain("a newly inserted code point is uninspected");
    expect(adr).toContain("annotates added rows");
  });

  it("the register flips D-22 to an adapted port and drops the Absent claim", () => {
    expect(row("D-22")).toContain("`ADAPTED-PORT`");
    expect(row("D-22")).toContain("ADR-0067");
    expect(register).not.toContain("Edit diff annotates removed invisible code points");
    expect(register).toContain("Invisible-codepoint disclosure is **no longer** on this list");
    expect(register).toContain("under D-22 and ADR-0067");
    const stale = register
      .split("\n")
      .filter((line) => line.includes("Invisible-codepoint disclosure") && line.includes("Absent"));
    expect(stale).toEqual([]);
    expect(register).toContain("`docs/adr/0001..0069`");
    expect(register).not.toContain("`docs/adr/0001..0061`");
  });

  it("the absorption plan names the upstream basis and the lane", () => {
    const plan = read("docs/absorption-plan.md");
    expect(plan).toContain("abc732f5");
    expect(plan).toContain("lane `codepoints`");
  });

  it("the glossary carries the two classes and the caret sub-row against ADR-0067", () => {
    const glossary = read("GLOSSARY.md");
    const term = (name: string): string => {
      const start = glossary.indexOf(`**${name}**:`);
      return start === -1 ? "" : glossary.slice(start, glossary.indexOf("_Avoid_:", start));
    };
    expect(term("canon-stripped")).toContain("ADR-0067");
    expect(term("canon-stripped")).toContain("never the disposition of a particular occurrence");
    expect(term("canon-surviving")).toContain("ADR-0067");
    expect(term("canon-surviving")).toContain("never the disposition of a particular occurrence");
    expect(term("caret sub-row")).toContain("ADR-0067");
    expect(term("caret sub-row")).toContain("[col N: U+XXXX UNICODE NAME; … removed|added]");
  });

  it("CHANGELOG records the disclosure in the Unreleased ledger", () => {
    const changelog = read("CHANGELOG.md");
    const unreleased = changelog.slice(
      changelog.indexOf("## [Unreleased]"),
      changelog.indexOf("## [1.6.0]"),
    );
    const bullet = unreleased.split("\n").find((line) => line.startsWith("* **edit:**"));
    expect(bullet).toBeDefined();
    expect(bullet).toContain("invisible code points");
    expect(bullet).toContain("ADR-0067");
  });
});

describe("ledger links — the canonical-path memo is recorded", () => {
  const register = read("docs/divergence-from-upstream.md");
  const row = (id: string): string =>
    register.split("\n").find((line) => line.startsWith(`| ${id} `)) ?? "";

  it("the register records D-38 with the design class", () => {
    expect(row("D-38")).toContain("`DESIGN`");
    expect(row("D-38")).toContain("ADR-0069");
    expect(row("D-38")).toContain("D-09");
    expect(row("D-38")).toContain("D-10");
  });

  it("ADR-0069 is Accepted and names the landed implementation and suite", () => {
    const adr = read("docs/adr/0069-memoize-the-canonical-path-with-dev-ino-validation.md");
    expect(adr).toContain("Accepted");
    expect(adr).toContain("6e610305");
    expect(adr).toContain("e0ad7acd");
    expect(adr).toContain("test/core/canonical-path-retarget.test.ts");
  });

  it("CHANGELOG records the canonical-path memo in the Unreleased ledger", () => {
    const changelog = read("CHANGELOG.md");
    const unreleased = changelog.slice(
      changelog.indexOf("## [Unreleased]"),
      changelog.indexOf("## [1.7.1]"),
    );
    const bullet = unreleased.split("\n").find((line) => line.startsWith("* **canonical:**"));
    expect(bullet).toBeDefined();
    expect(bullet).toContain("ADR-0069");
  });
});
