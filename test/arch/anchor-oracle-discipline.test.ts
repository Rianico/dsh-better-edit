import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * One oracle: `test/support/anchors.ts` derives a file's anchors from its canonical absolute
 * path, which is what `read` serves. A test that reaches the tool seam with content-only
 * anchors describes a file the store never saw, so its expectation can pass while the real
 * seam disagrees.
 *
 * The few legitimate content-only calls are the SUBJECT of a pure function (or a capacity
 * sample), and each one is declared with its reason below. A new undeclared file fails by
 * name, and a declaration that outlives its call site fails too.
 */

const TEST_ROOT = join(import.meta.dirname, "..", "..", "test");
const SELF = join(import.meta.dirname, "anchor-oracle-discipline.test.ts");

/** The anchors below are split so this scanner's own source never matches its needles. */
function needle(...parts: string[]): string {
  return parts.join("");
}

const SEAM_NEEDLES: readonly string[] = [
  needle("editTool", ".execute"),
  needle("readTool", ".execute"),
  needle("readAndServe", "("),
  needle("setupIntegration", "Test"),
  needle("runFileEdits", "("),
];
const PURE_NEEDLE = needle("lineHashes", "Pure(");
const SEEDED_NEEDLES: readonly string[] = [needle("seeded", "Hashes("), needle("seeded", "Seed(")];

/** Files that reach a seam AND call the content-only allocator for a pure-subject reason. */
const PURE_SUBJECT_TESTS: Readonly<Record<string, string>> = {
  "core/coverage-agent-c-mutation-engine.test.ts":
    "the allocator supplies applyOne's unit arguments over synthetic content, never a served file",
  "core/deleted-twin-anchor.test.ts":
    "the allocator supplies verifyServedRange directly; the tool cells derive anchors from reads",
  "core/edit-diff.duplicates.test.ts":
    "the allocator and the stable mapping are the subject genDiff pairs by anchor identity",
  "core/hashline-limit.test.ts":
    "the allocator is the 200k-line capacity sample; the read cells derive their own anchors",
  "tools/edit.unserved-warning.test.ts":
    "the allocator supplies BatchSection fixtures for the batch builder; seam cells read",
  "core/sparse-lease-grant.test.ts":
    "the allocator supplies BatchSection fixtures for the batch builder; seam cells read",
};

interface TestFacts {
  file: string;
  usesSeam: boolean;
  usesPure: boolean;
  usesSeededOracle: boolean;
}

type OracleUse = Omit<TestFacts, "file">;

function classifyText(text: string): OracleUse {
  return {
    usesSeam: SEAM_NEEDLES.some((item) => text.includes(item)),
    usesPure: text.includes(PURE_NEEDLE),
    usesSeededOracle: SEEDED_NEEDLES.some((item) => text.includes(item)),
  };
}

function listTestFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listTestFiles(full));
    else if (entry.endsWith(".test.ts")) out.push(full);
  }
  return out.sort();
}

function factsFor(file: string): TestFacts {
  return {
    file,
    ...classifyText(readFileSync(join(TEST_ROOT, file), "utf-8")),
  };
}

function needsPureSubject(file: string, facts: OracleUse): boolean {
  return (
    facts.usesSeam && facts.usesPure && !facts.usesSeededOracle && !(file in PURE_SUBJECT_TESTS)
  );
}

const rows: TestFacts[] = listTestFiles(TEST_ROOT)
  .map((full) => relative(TEST_ROOT, full).split(sep).join("/"))
  .filter((file) => file !== "anchor-oracle-discipline.test.ts")
  .filter((file) => !file.startsWith("support/"))
  .map(factsFor);

const selfText = readFileSync(SELF, "utf-8");

const PLANTED_UNDECLARED =
  `const read = await ${needle("readTool", ".execute")}("read", { path: "t.txt" });\n` +
  `const hashes = ${needle("lineHashes", "Pure")}("a\\nb");\n`;
const PLANTED_SEEDED =
  `await ${needle("setupIntegration", "Test")}(cwd);\n` +
  `const hashes = ${needle("seeded", "Hashes")}(content, path);\n` +
  `const pure = ${needle("lineHashes", "Pure")}(content);\n`;
const PLANTED_PURE_ONLY = `const hashes = ${needle("lineHashes", "Pure")}("a\\nb");\n`;

describe("anchor oracle discipline", () => {
  it("no test reaches the tool seam with a content-only anchor oracle", () => {
    expect(rows.length).toBeGreaterThan(200);
    const undeclared = rows.filter((row) => needsPureSubject(row.file, row)).map((row) => row.file);
    expect(undeclared).toEqual([]);
  });

  it("every declared exception still needs its declaration", () => {
    const calling = rows.filter((row) => row.usesSeam && row.usesPure && !row.usesSeededOracle);
    const live = new Set(calling.map((row) => row.file));
    expect(Object.keys(PURE_SUBJECT_TESTS).filter((file) => !live.has(file))).toEqual([]);
    for (const [file, reason] of Object.entries(PURE_SUBJECT_TESTS)) {
      expect(reason.length, file).toBeGreaterThan(0);
      expect(reason, file).not.toContain("\n");
    }
  });

  it("the audited seam files derive their anchors from the seeded oracle", () => {
    const audited = ["core/serve-leases.test.ts", "integration/undo-canon-epoch.test.ts"];
    for (const file of audited) {
      const row = rows.find((entry) => entry.file === file);
      expect(row, file).toBeDefined();
      expect(row!.usesSeededOracle, file).toBe(true);
      expect(row!.usesPure, file).toBe(false);
    }
  });

  it("the classifier is refutable on planted fixture text", () => {
    expect(classifyText(PLANTED_UNDECLARED)).toEqual({
      usesSeam: true,
      usesPure: true,
      usesSeededOracle: false,
    });
    const undeclared = { file: "planted/undeclared.test.ts", ...classifyText(PLANTED_UNDECLARED) };
    expect(needsPureSubject(undeclared.file, undeclared)).toBe(true);
    expect(needsPureSubject("core/hashline-limit.test.ts", undeclared)).toBe(false);

    const seeded = { file: "planted/seeded.test.ts", ...classifyText(PLANTED_SEEDED) };
    expect(seeded.usesSeededOracle).toBe(true);
    expect(needsPureSubject(seeded.file, seeded)).toBe(false);

    const pureOnly = { file: "planted/pure.test.ts", ...classifyText(PLANTED_PURE_ONLY) };
    expect(pureOnly.usesSeam).toBe(false);
    expect(needsPureSubject(pureOnly.file, pureOnly)).toBe(false);
  });

  it("the scanner cannot match itself", () => {
    expect(classifyText(selfText)).toEqual({
      usesSeam: false,
      usesPure: false,
      usesSeededOracle: false,
    });
  });
});
