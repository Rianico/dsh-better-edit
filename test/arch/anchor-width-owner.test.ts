import { readFileSync } from "node:fs";
import { relative, join } from "node:path";
import { describe, expect, it } from "vitest";

import { listSources, stripComments } from "../support/arch-scan.js";
import { HASH_LEN } from "../../src/hashline/geometry.js";

/**
 * The live anchor width has ONE owner: `src/hashline/geometry.ts` declares `HASH_LEN` and
 * `ANCHOR_LEN`, and every shipped sentence interpolates them instead of typing the digit.
 *
 * A typed width is the failure this pins: `package.json`'s description is the one place a
 * literal may sit (it cannot run code), so a `3-char`/`4-char` literal anywhere else is
 * either a stale contract or a width that will not follow `HASH_LEN`. Both scanners below are
 * pure over text so the controls can plant the shapes rather than trust the tree.
 */

const ROOT = join(import.meta.dirname, "..", "..");
const SRC_ROOT = join(ROOT, "src");

/** Names declared as `const HASH_LEN… =` / `const ANCHOR_LEN… =` in one source text. */
function widthDeclarationNames(text: string): string[] {
  const pattern = /(?:export\s+)?const\s+(HASH_LEN|ANCHOR_LEN)\b[^=]*=/g;
  return [...stripComments(text).matchAll(pattern)].map((match) => match[1]!);
}

/** `3-char`-shaped literals in one shipped text — the width typed instead of interpolated. */
function shippedWidthLiterals(text: string): string[] {
  return [...stripComments(text).matchAll(/\b\d+-char/g)].map((match) => match[0]);
}

function relativeToRoot(file: string): string {
  return relative(ROOT, file);
}

const srcFiles = listSources(SRC_ROOT);

describe("anchor width owner", () => {
  it("the width is declared exactly once, in the geometry leaf", () => {
    expect(srcFiles.length).toBeGreaterThan(50);
    const owners = srcFiles
      .filter((file) => widthDeclarationNames(readFileSync(file, "utf-8")).length > 0)
      .map(relativeToRoot);
    expect(owners).toEqual(["src/hashline/geometry.ts"]);
    const declared = widthDeclarationNames(
      readFileSync(join(SRC_ROOT, "hashline", "geometry.ts"), "utf-8"),
    );
    expect(declared.sort()).toEqual(["ANCHOR_LEN", "HASH_LEN"]);
  });

  it("no shipped source text types the live width", () => {
    const typed = srcFiles.flatMap((file) =>
      shippedWidthLiterals(readFileSync(file, "utf-8")).map(
        (literal) => `${relativeToRoot(file)}: ${literal}`,
      ),
    );
    expect(typed).toEqual([]);
  });

  it("package.json states the live width and is the single whitelisted literal", () => {
    const manifestText = readFileSync(join(ROOT, "package.json"), "utf-8");
    const manifest = JSON.parse(manifestText) as { description?: string };
    const stated = /(\d+)-char/.exec(manifest.description ?? "");
    expect(stated?.[1]).toBe(String(HASH_LEN));

    const shipped = [
      ...srcFiles.flatMap((file) => shippedWidthLiterals(readFileSync(file, "utf-8"))),
      ...shippedWidthLiterals(manifestText),
      ...shippedWidthLiterals(readFileSync(join(ROOT, "cordis.patch.yml"), "utf-8")),
    ];
    expect(shipped).toEqual([`${HASH_LEN}-char`]);
  });

  it("the width-literal scanner flags a typed width and clears an interpolated one", () => {
    expect(shippedWidthLiterals('const hint = "Expected a 3-char anchor";')).toEqual(["3-char"]);
    expect(shippedWidthLiterals('const hint = "Expected a 4-char anchor";')).toEqual(["4-char"]);
    expect(shippedWidthLiterals("const hint = `Expected a ${HASH_LEN}-char anchor`;")).toEqual([]);
    expect(shippedWidthLiterals("// Expected a 3-char anchor\nconst clean = 1;")).toEqual([]);
  });

  it("the declaration scanner reaches a planted declaration and ignores prose", () => {
    expect(widthDeclarationNames("export const HASH_LEN = 3;\n")).toEqual(["HASH_LEN"]);
    expect(widthDeclarationNames("export const ANCHOR_LEN = HASH_LEN;\n")).toEqual(["ANCHOR_LEN"]);
    expect(widthDeclarationNames("const widths = { HASH_LEN: 4 };\n")).toEqual([]);
    expect(widthDeclarationNames("// const HASH_LEN = 7;\n")).toEqual([]);
  });
});
