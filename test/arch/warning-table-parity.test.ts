import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WARNING_REGISTRY, type DomainWarningCode } from "../../src/domain-errors.js";
import { unionMembers } from "../support/arch-scan.js";

/**
 * #277 pin — both READMEs list every warning code exactly once, with the
 * audience the registries declare.
 *
 * The tables drifted: `README.md` and `README.zh.md` documented four of the
 * eleven codes. The applied set derives from `WARNING_REGISTRY` and the read
 * set from the `ReadWarningCode` union (its registry is private by contract),
 * so a new code cannot land undocumented and a stale row cannot survive.
 */

const ROOT = join(import.meta.dirname, "..", "..");
const REGISTRY_SOURCE = readFileSync(join(ROOT, "src", "domain-errors.ts"), "utf8");

const APPLIED = Object.keys(WARNING_REGISTRY) as DomainWarningCode[];
const READ_ONLY = unionMembers(REGISTRY_SOURCE, "ReadWarningCode");
const ALL = [...APPLIED, ...READ_ONLY];
const AUDIENCE: Record<string, string> = Object.fromEntries([
  ...APPLIED.map((code) => [code, WARNING_REGISTRY[code].audience] as const),
  ...READ_ONLY.map((code) => [code, "—"] as const),
]);

const DOCS = [
  { file: "README.md", heading: "### Warning codes", audienceHeader: "Audience" },
  { file: "README.zh.md", heading: "### 警告码", audienceHeader: "受众" },
] as const;

const SEPARATOR_RE = /^\|[\s:|-]+\|$/;

function warningSectionRows(text: string, heading: string): string[][] {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.trim() === heading);
  expect(start, `${heading} is present`).toBeGreaterThanOrEqual(0);
  const block: string[] = [];
  let started = false;
  for (const line of lines.slice(start + 1)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("|")) {
      started = true;
      block.push(trimmed);
      continue;
    }
    if (started) break;
  }
  return block
    .filter((line) => !SEPARATOR_RE.test(line))
    .map((line) =>
      line
        .slice(1, -1)
        .split("|")
        .map((cell) => cell.trim()),
    );
}

function codeIn(cell: string | undefined): string | undefined {
  return /\[(W_[A-Z0-9_]+)\]/.exec(cell ?? "")?.[1];
}

describe("README warning tables mirror the warning registries", () => {
  it("composes the expected eleven codes", () => {
    expect(APPLIED).toHaveLength(10);
    expect(READ_ONLY).toEqual(["W_MIXED_EOL"]);
    expect(new Set(ALL).size).toBe(11);
  });

  for (const { file, heading, audienceHeader } of DOCS) {
    describe(file, () => {
      const rows = warningSectionRows(readFileSync(join(ROOT, file), "utf8"), heading);
      const header = rows[0]!;
      const data = rows.slice(1);

      it("has a four-column header ending in the audience", () => {
        expect(header).toHaveLength(4);
        expect(header[3]).toBe(audienceHeader);
      });

      it("has exactly one row per code and no unknown W_* row", () => {
        const codes = data.map((cells) => codeIn(cells[0]));
        expect(codes.filter((code) => code === undefined)).toEqual([]);
        const seen = codes as string[];
        expect(seen).toHaveLength(ALL.length);
        expect([...new Set(seen)].sort()).toEqual([...ALL].sort());
        expect(seen.filter((code) => !ALL.includes(code))).toEqual([]);
      });
      it("gives every row four cells with a meaning and an action", () => {
        for (const cells of data) {
          expect(cells, JSON.stringify(cells)).toHaveLength(4);
          expect((cells[1] ?? "").length, `meaning for ${cells[0]}`).toBeGreaterThan(0);
          expect((cells[2] ?? "").length, `action for ${cells[0]}`).toBeGreaterThan(0);
        }
      });

      it("renders the registry audience in the fourth cell", () => {
        const wrong = data
          .map((cells) => [codeIn(cells[0]), cells[3]] as const)
          .filter(([code, audience]) => code === undefined || audience !== AUDIENCE[code]);
        expect(wrong).toEqual([]);
      });
    });
  }
});
