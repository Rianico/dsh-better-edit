import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { buildReadPresentation, detachString } from "../../src/presentation-meta.js";

const ROOT = join(import.meta.dirname, "..", "..");
const CHILD = join(ROOT, "test", "support", "read-retention-child.ts");

let home: string | undefined;

afterEach(() => {
  if (home !== undefined) rmSync(home, { recursive: true, force: true });
  home = undefined;
});

describe("detachString", () => {
  it("preserves exact string contents, including lone surrogates", () => {
    const samples = [
      "",
      "plain row",
      "é😀 é",
      "a\uD83D\uDE00\uD83D x\uDE00é",
      "\uD83D",
      "\uDE00",
      "x".repeat(5000),
    ];
    for (const sample of samples) {
      expect(detachString(sample)).toBe(sample);
      expect(detachString(sample).length).toBe(sample.length);
    }
    const sliced = `prefix${samples[3]}suffix`.slice(6, 6 + samples[3]!.length);
    expect(detachString(sliced)).toBe(samples[3]);
  });
});

describe("buildReadPresentation retention seam", () => {
  it("copies row objects and text instead of aliasing caller rows", () => {
    const input = [
      { number: 7, text: "Alpha." },
      { number: 9, text: "Beta \uD83D\uDE00" },
    ];
    const presentation = buildReadPresentation({
      label: "demo.log",
      lines: input,
      totalLines: 9,
    });
    expect(presentation.lines).toEqual(input);
    expect(presentation.lines[0]).not.toBe(input[0]);
    expect(presentation.lines[1]).not.toBe(input[1]);
    expect(presentation.lines.map((line) => line.number)).toEqual([7, 9]);
  });
});

describe("read presentation retention", () => {
  it("retaining pages in every mode does not pin a full source per page", () => {
    home = mkdtempSync(join(tmpdir(), "read-retention-"));
    const result = spawnSync(process.execPath, ["--expose-gc", "--import", "tsx", CHILD], {
      cwd: ROOT,
      encoding: "utf-8",
      timeout: 180_000,
      env: { ...process.env, READ_RETENTION_HOME: home },
    });
    if (result.status !== 0) {
      throw new Error(
        `retention child failed: ${result.stderr || result.stdout || result.error?.message}`,
      );
    }
    const lines = result.stdout
      .trim()
      .split("\n")
      .filter((line) => line.length > 0);
    const parsed = JSON.parse(lines.at(-1)!) as {
      ok: boolean;
      sourceBytes: number;
      growths: Record<string, number>;
    };
    expect(parsed.ok).toBe(true);
    expect(Object.keys(parsed.growths).sort()).toEqual(["outline", "served", "verbatim"]);
    for (const [mode, growth] of Object.entries(parsed.growths)) {
      expect(growth, `${mode} retained growth`).toBeLessThan(parsed.sourceBytes * 1.5);
    }
  }, 240_000);
});
