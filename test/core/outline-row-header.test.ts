import { describe, expect, it } from "vitest";
import type { OutlineSymbol } from "../../src/selection-note/ast-provider.js";
import {
  formatOutlineRowDescription,
  formatOutlineRowHeader,
} from "../../src/selection-note/outline-row-header.js";

describe("outline row header grammar", () => {
  const level = (
    name: string,
    kind: OutlineSymbol["kind"],
    startLine: number,
    endLine: number,
    exported = false,
  ) => ({ name, kind, startLine, endLine, exported });
  const row = (
    parts: Partial<OutlineSymbol> &
      Pick<OutlineSymbol, "name" | "kind" | "line" | "startLine" | "endLine" | "chain">,
  ): OutlineSymbol => ({
    exported: false,
    ...parts,
  });

  it("renders a top-level multi-line symbol with its span", () => {
    expect(
      formatOutlineRowHeader(
        row({
          name: "isRecord",
          kind: "function",
          line: 52,
          startLine: 52,
          endLine: 54,
          chain: [level("isRecord", "function", 52, 54)],
        }),
      ),
    ).toBe("[L52 · function isRecord (52-54)]");
  });

  it("omits the span for a one-line symbol and renders type aliases as type", () => {
    expect(
      formatOutlineRowHeader(
        row({
          name: "RangeBox",
          kind: "typeAlias",
          line: 48,
          startLine: 48,
          endLine: 48,
          exported: true,
          chain: [level("RangeBox", "typeAlias", 48, 48, true)],
        }),
      ),
    ).toBe("[L48 · export type RangeBox]");
  });

  it("renders visibility and an enclosing chain outermost to innermost", () => {
    const build = level("buildToolDef", "function", 160, 217, true);
    expect(
      formatOutlineRowHeader(
        row({
          name: "execute",
          kind: "method",
          line: 196,
          startLine: 196,
          endLine: 215,
          chain: [build, level("execute", "method", 196, 215)],
        }),
      ),
    ).toBe("[L196 · export function buildToolDef > method execute (196-215)]");
  });

  it("annotates a multi-line re-export with its span and name count", () => {
    const reexport = row({
      name: "",
      kind: "re-export",
      line: 38,
      startLine: 38,
      endLine: 45,
      exported: true,
      nameCount: 6,
      chain: [level("", "re-export", 38, 45, true)],
    });
    expect(formatOutlineRowDescription(reexport)).toBe("export re-export (38-45; 6 names)");
    expect(formatOutlineRowHeader(reexport)).toBe("[L38 · export re-export (38-45; 6 names)]");
    expect(
      formatOutlineRowHeader(
        row({
          name: "",
          kind: "re-export",
          line: 46,
          startLine: 46,
          endLine: 46,
          exported: true,
          nameCount: 2,
          chain: [level("", "re-export", 46, 46, true)],
        }),
      ),
    ).toBe("[L46 · export re-export]");
  });

  it("sanitizes hostile symbol names and caps chain levels", () => {
    const hostileName = `evil]\n[L1 · export function x\u0001\u061C\u200B\u202E${"a".repeat(200)}`;
    const hostile = row({
      name: hostileName,
      kind: "function",
      line: 10,
      startLine: 10,
      endLine: 11,
      exported: true,
      chain: [level(hostileName, "function", 10, 11, true)],
    });
    const header = formatOutlineRowHeader(hostile);
    const sanitized = `evil L1 · export function x${"a".repeat(33)}`;
    expect(header).toBe(`[L10 · export function ${sanitized} (10-11)]`);
    expect(header).not.toContain("\n");
    expect(header).not.toContain("\u202E");
    expect(header).not.toContain("\u061C");
    expect(header).not.toContain("\u200B");
    expect(header.indexOf("[", 1)).toBe(-1);
    const astral = formatOutlineRowHeader(
      row({
        name: "😀".repeat(70),
        kind: "function",
        line: 1,
        startLine: 1,
        endLine: 1,
        chain: [level("😀".repeat(70), "function", 1, 1)],
      }),
    );
    expect(astral).toBe(`[L1 · function ${"😀".repeat(60)}]`);
    expect(Array.from(astral).length).toBe(astral.length - 60);

    const deepChain = ["a", "b", "c", "d", "e"].map((name, index) =>
      level(name, "function", index + 1, index + 1),
    );
    expect(
      formatOutlineRowHeader(
        row({
          name: "e",
          kind: "function",
          line: 5,
          startLine: 5,
          endLine: 5,
          chain: deepChain,
        }),
      ),
    ).toBe("[L5 · function c > function d > function e]");
  });

  it("omits the name count when a re-export has no meaningful count", () => {
    expect(
      formatOutlineRowHeader(
        row({
          name: "",
          kind: "re-export",
          line: 5,
          startLine: 5,
          endLine: 7,
          exported: true,
          chain: [level("", "re-export", 5, 7, true)],
        }),
      ),
    ).toBe("[L5 · export re-export (5-7)]");
    expect(
      formatOutlineRowHeader(
        row({
          name: "lonely",
          kind: "function",
          line: 3,
          startLine: 3,
          endLine: 3,
          chain: [],
        }),
      ),
    ).toBe("[L3 · function]");
  });
});
