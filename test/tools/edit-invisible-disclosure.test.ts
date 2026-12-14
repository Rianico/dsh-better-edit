/**
 * #357 — the invisible-code-point sub-rows on the single diff projection, end to end. Every
 * non-ASCII byte below is written as a \u escape so the file stays ASCII-only and a pasted glyph
 * can never silently satisfy an assertion. The sub-row is row-intrinsic: it sits immediately after
 * its own minus/plus row, context rows and clean rows stay silent, hidden middle removals stay
 * folded, and both surfaces (the model's diff text and the persisted card rows) carry it.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { ANCHOR_LEN, HASH_SEP, initHasher } from "../../src/hashline/index.js";
import { genDiff } from "../../src/edit-diff.js";
import { buildEditTool } from "../../src/tool-edit.js";
import { buildReadTool } from "../../src/tool-read.js";
import { localIO } from "../../src/fs-bridge.js";
import { PRESENTATION_META_VERSION, narrowEditPresentation } from "../../src/presentation-meta.js";
import type { DiffHunk, EditRow } from "../../src/presentation-meta.js";
import {
  getText,
  makeExec,
  makeTestSandbox,
  setupIntegrationTest,
  withTempFile,
} from "../support/fixtures.js";

beforeAll(async () => {
  await initHasher();
});

const CARET = "\u25B2";
const GUTTER = " ".repeat(ANCHOR_LEN + 1) + HASH_SEP;
const BLANK_GUTTER = " ".repeat(ANCHOR_LEN);
const DISCLOSURE_RE = /the replaced line had|the written line adds/;

/** The model-facing sub-row bodies pinned byte-exact throughout this suite. */
const VT_REMOVED = `${GUTTER} ${CARET} [col 2: U+000B LINE TABULATION removed]`;
const NBSP_ADDED = `${GUTTER} ${CARET} [col 2: U+00A0 NO-BREAK SPACE added]`;
const NBSP_REMOVED = `${GUTTER} ${CARET} [col 2: U+00A0 NO-BREAK SPACE removed]`;

function rowsOf(text: string): string[] {
  return text.split("\n");
}

function subRowsOf(text: string): string[] {
  return rowsOf(text).filter((line) => line.startsWith(GUTTER));
}

/** The one anchor each served read row carries, keyed by the row's content. */
function anchorsIn(text: string): Map<string, string> {
  const anchors = new Map<string, string>();
  for (const line of text.split("\n")) {
    const sep = line.indexOf(HASH_SEP);
    if (sep === -1) continue;
    anchors.set(line.slice(sep + 1), line.slice(0, sep));
  }
  return anchors;
}

function anchorOf(anchors: Map<string, string>, content: string): string {
  const anchor = anchors.get(content);
  if (anchor === undefined) throw new Error(`no served row for ${JSON.stringify(content)}`);
  return anchor;
}

async function servedAnchors(
  harness: ReturnType<typeof setupIntegrationTest>,
  name: string,
): Promise<Map<string, string>> {
  return anchorsIn(getText(await harness.readTool.execute("read", { path: name })));
}

/**
 * `defineTool` hands back the erased `ToolDefinition` (`execute` returns `unknown`), so the canonical
 * value is read through this local view of the declared output contract.
 */
interface CardTool {
  execute(args: unknown, exec: unknown): Promise<Card>;
  output: {
    presentationMeta(args: unknown, value: Card): unknown;
  };
}

interface Card {
  text: string;
  presentation: unknown;
}

function cardTools(cwd: string): {
  read: CardTool;
  edit: CardTool;
  execFor: (args: unknown) => unknown;
} {
  const io = localIO();
  const read = buildReadTool(io) as unknown as CardTool;
  const edit = buildEditTool(io, makeTestSandbox()) as unknown as CardTool;
  const execFor = makeExec(cwd, "test-session");
  return { read, edit, execFor };
}

/** Render rows back to the diff text the model read: `fold` and `sub` rows are whole lines. */
function renderRows(rows: readonly EditRow[]): string {
  return rows
    .map((row) =>
      row.marker === "fold" || row.marker === "sub"
        ? row.text
        : `${row.marker}${row.anchor ?? BLANK_GUTTER}${HASH_SEP}${row.text}`,
    )
    .join("\n");
}

describe("edit invisible-code-point sub-rows (#357)", () => {
  it("places the removed sub-row between the minus and plus rows and warns nothing", async () => {
    await withTempFile("t.txt", "a\u000Bb\nccc\n", async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const anchors = await servedAnchors(harness, "t.txt");
      const anchor = anchorOf(anchors, "a\u000Bb");

      const out = await harness.editTool.execute("edit", {
        path: "t.txt",
        edits: [[anchor, anchor, "a b"]],
      });
      const text = getText(out);
      expect(text).toContain("Successfully edited");

      const lines = rowsOf(text);
      const minusIdx = lines.findIndex((row) => row.startsWith("-") && row.includes("a\u000Bb"));
      expect(minusIdx).toBeGreaterThanOrEqual(0);
      expect(lines[minusIdx + 1]).toBe(VT_REMOVED);
      const plus = lines[minusIdx + 2]!;
      expect(plus.startsWith("+")).toBe(true);
      expect(plus.slice(plus.indexOf(HASH_SEP) + 1)).toBe("a b");
      expect(lines[minusIdx + 3]?.startsWith(GUTTER) ?? false).toBe(false);
      expect(lines[minusIdx + 1]!.indexOf(CARET) - GUTTER.length).toBe(1);

      expect(await readFile(path, "utf-8")).toBe("a b\nccc\n");
      expect(text).not.toContain("[W_");
      expect(text).not.toMatch(DISCLOSURE_RE);
    });
  });

  it("caret arithmetic pins columns 1, 2 and 10 with exact padding", () => {
    const atCol1 = genDiff("b\n", "\u00A0b\n", 0, ["HHHH"], ["GGGG"]);
    expect(atCol1.diff).toBe(
      `-GGGG${HASH_SEP}b\n+HHHH${HASH_SEP}\u00A0b\n${GUTTER}${CARET} [col 1: U+00A0 NO-BREAK SPACE added]`,
    );
    const atCol2 = genDiff("a\n", "a\u00A0b\n", 0, ["HHHH"], ["GGGG"]);
    expect(atCol2.diff).toBe(
      `-GGGG${HASH_SEP}a\n+HHHH${HASH_SEP}a\u00A0b\n${GUTTER} ${CARET} [col 2: U+00A0 NO-BREAK SPACE added]`,
    );
    const atCol10 = genDiff("abcdefghi\n", "abcdefghi\u00A0j\n", 0, ["HHHH"], ["GGGG"]);
    expect(atCol10.diff).toBe(
      `-GGGG${HASH_SEP}abcdefghi\n+HHHH${HASH_SEP}abcdefghi\u00A0j\n${GUTTER}${" ".repeat(9)}${CARET} [col 10: U+00A0 NO-BREAK SPACE added]`,
    );
  });

  it("counts an astral-plane character as one column", () => {
    const res = genDiff("abc\n", "\u{1F600}ab\u00A0c\n", 0, ["HHHH"], ["GGGG"]);
    expect(res.diff).toBe(
      `-GGGG${HASH_SEP}abc\n+HHHH${HASH_SEP}\u{1F600}ab\u00A0c\n${GUTTER}   ${CARET} [col 4: U+00A0 NO-BREAK SPACE added]`,
    );
  });

  it("renders one ordered sub-row for a multi-codepoint row", () => {
    const res = genDiff("a\u000Bb\u00A0c\n", "abc\n", 0, ["HHHH"], ["GGGG"]);
    expect(res.diff).toBe(
      `-GGGG${HASH_SEP}a\u000Bb\u00A0c\n${GUTTER} ${CARET} [col 2: U+000B LINE TABULATION; col 4: U+00A0 NO-BREAK SPACE removed]\n+HHHH${HASH_SEP}abc`,
    );
    expect(subRowsOf(res.diff)).toHaveLength(1);
  });

  it("annotates an insertion's added side only", async () => {
    await withTempFile("t.txt", "aaa\nbbb\n", async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const anchors = await servedAnchors(harness, "t.txt");
      const anchor = anchorOf(anchors, "aaa");

      const out = await harness.editTool.execute("edit", {
        path: "t.txt",
        edits: [{ anchor_from: anchor, anchor_to: anchor, text: "x\u00A0y", at: "after" }],
      });
      const text = getText(out);
      const subs = subRowsOf(text);
      expect(subs).toEqual([NBSP_ADDED]);
      expect(text).not.toContain("removed]");
      expect(await readFile(path, "utf-8")).toBe("aaa\nx\u00A0y\nbbb\n");
    });
  });

  it("projects both member sections of a foreign cut with each side's own sub-rows", async () => {
    await withTempFile("cut-target.txt", "a\nb\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "cut-source.txt");
      await writeFile(sourcePath, "x\u00A0y\nz\n", "utf-8");
      const harness = setupIntegrationTest(cwd);
      const target = [...(await servedAnchors(harness, "cut-target.txt")).values()];
      const foreign = [...(await servedAnchors(harness, "cut-source.txt")).values()];

      const out = await harness.editTool.execute("cut", {
        file: "cut-target.txt",
        edits: [
          {
            anchor_from: target[1]!,
            anchor_to: target[1]!,
            text_ref: {
              anchor_from: foreign[0]!,
              anchor_to: foreign[0]!,
              file: "cut-source.txt",
              mode: "cut",
            },
          },
        ],
      });
      const text = getText(out);
      const lines = rowsOf(text);
      const targetHeader = lines.findIndex((line) => line === "--- cut-target.txt ---");
      const sourceHeader = lines.findIndex((line) => line === "--- cut-source.txt ---");
      expect(targetHeader).toBeGreaterThanOrEqual(0);
      expect(sourceHeader).toBeGreaterThan(targetHeader);
      expect(subRowsOf(lines.slice(targetHeader, sourceHeader).join("\n"))).toEqual([NBSP_ADDED]);
      expect(subRowsOf(lines.slice(sourceHeader).join("\n"))).toEqual([NBSP_REMOVED]);
      expect(await readFile(path, "utf-8")).toBe("a\nx\u00A0y\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("z\n");
    });
  });

  it("previews the same sub-rows on a dry run with no anchored row", async () => {
    await withTempFile("t.txt", "a\u00A0b\nccc\n", async ({ cwd, path }) => {
      const { read, edit, execFor } = cardTools(cwd);
      const before = await read.execute({ path: "t.txt" }, execFor({ path: "t.txt" }));
      const anchor = anchorOf(anchorsIn(before.text), "a\u00A0b");
      const args = {
        file: "t.txt",
        dry_run: true,
        edits: [{ anchor_from: anchor, anchor_to: anchor, text: "a b" }],
      };

      const value = await edit.execute(args, execFor(args));
      expect(value.text).toContain(NBSP_REMOVED);
      expect(await readFile(path, "utf-8")).toBe("a\u00A0b\nccc\n");

      const narrowed = narrowEditPresentation(edit.output.presentationMeta(args, value));
      expect(narrowed).toBeDefined();
      expect(narrowed!.presentationMeta.dryRun).toBe(true);
      const [hunk] = narrowed!.diffs;
      expect(
        hunk!.rows.every((row) => row.anchor === undefined),
        "a preview serves nothing, so no row may claim an anchor",
      ).toBe(true);
      const subIdx = hunk!.rows.findIndex((row) => row.marker === "sub");
      expect(subIdx).toBeGreaterThan(0);
      expect(hunk!.rows[subIdx]).toEqual({ marker: "sub", text: NBSP_REMOVED });
      expect(hunk!.rows[subIdx - 1]!.marker).toBe("-");
    });
  });

  it("renders the same sub-row shape on the undo revert's added rows", async () => {
    await withTempFile("t.txt", "a\u00A0b\nccc\n", async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const anchors = await servedAnchors(harness, "t.txt");
      const anchor = anchorOf(anchors, "a\u00A0b");

      await harness.editTool.execute("edit", {
        path: "t.txt",
        edits: [[anchor, anchor, "a b"]],
      });
      const undone = await harness.undoTool.execute("undo", { path: "t.txt" });
      const text = getText(undone);
      expect(text).toContain("Undone last edit");
      expect(text).toContain(NBSP_ADDED);
      expect(text).not.toMatch(DISCLOSURE_RE);
      expect(await readFile(path, "utf-8")).toBe("a\u00A0b\nccc\n");
    });
  });

  it("renders a clean edit's response byte-identical to the pre-change golden", async () => {
    await withTempFile("t.txt", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const { read, edit, execFor } = cardTools(cwd);
      const before = await read.execute({ path: "t.txt" }, execFor({ path: "t.txt" }));
      const anchors = anchorsIn(before.text);
      const bbb = anchorOf(anchors, "bbb");
      const args = {
        file: "t.txt",
        edits: [{ anchor_from: bbb, anchor_to: bbb, text: "BBB" }],
      };

      const value = await edit.execute(args, execFor(args));
      const after = await read.execute({ path: "t.txt" }, execFor({ path: "t.txt" }));
      const golden =
        `Successfully edited 1 file(s) \u2014 1 of 1 edit(s) applied. ` +
        `Added 1 line(s), removed 1 line(s).\n\n` +
        "```diff\n" +
        `--- t.txt ---\n` +
        ` ${anchorOf(anchors, "aaa")}${HASH_SEP}aaa\n` +
        `-${bbb}${HASH_SEP}bbb\n` +
        `+${anchorOf(anchorsIn(after.text), "BBB")}${HASH_SEP}BBB\n` +
        ` ${anchorOf(anchors, "ccc")}${HASH_SEP}ccc\n` +
        "```";
      expect(value.text, "a clean edit's response is byte-identical to the pre-change golden").toBe(
        golden,
      );
      expect(await readFile(path, "utf-8")).toBe("aaa\nBBB\nccc\n");

      const [hunk] = narrowEditPresentation(edit.output.presentationMeta(args, value))!.diffs;
      expect(hunk!.rows.some((row) => row.marker === "sub")).toBe(false);
    });
  });

  it("stays silent for a context row whose only point sits mid-line unedited", async () => {
    await withTempFile("t.txt", "x\u00A0y\naaa\nbbb\n", async ({ cwd }) => {
      const harness = setupIntegrationTest(cwd);
      const anchors = await servedAnchors(harness, "t.txt");
      const anchor = anchorOf(anchors, "aaa");

      const out = await harness.editTool.execute("edit", {
        path: "t.txt",
        edits: [[anchor, anchor, "AAA"]],
      });
      const text = getText(out);
      const lines = rowsOf(text);
      const ctxIdx = lines.findIndex((row) => row.startsWith(" ") && row.includes("x\u00A0y"));
      expect(ctxIdx, "the unedited line renders as a context row").toBeGreaterThanOrEqual(0);
      expect(lines[ctxIdx + 1]?.startsWith(GUTTER) ?? false).toBe(false);
      expect(subRowsOf(text)).toHaveLength(0);
    });
  });

  it("discloses only the displayed edge rows of a run over the removed fold cap", async () => {
    const run = [
      "e\u00A01",
      "m2",
      "xx\u00A03",
      "xx\u00A04",
      "xx\u00A05",
      "xx\u00A06",
      "xx\u00A07",
      "xx\u00A08",
      "m9",
      "e\u00A010",
    ];
    const oldContent = ["top", ...run, "bottom"].join("\n") + "\n";
    await withTempFile("t.txt", oldContent, async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const anchors = await servedAnchors(harness, "t.txt");
      const out = await harness.editTool.execute("edit", {
        path: "t.txt",
        edits: [[anchorOf(anchors, "e\u00A01"), anchorOf(anchors, "e\u00A010"), "END"]],
      });
      const text = getText(out);
      expect(text).toContain(" - ... [6 lines deleted] ...");
      const subs = subRowsOf(text);
      expect(subs).toHaveLength(2);
      expect(subs.every((sub) => sub.endsWith("removed]"))).toBe(true);
      expect(subs[0]).toBe(`${GUTTER} ${CARET} [col 2: U+00A0 NO-BREAK SPACE removed]`);
      expect(subs[1]).toBe(`${GUTTER} ${CARET} [col 2: U+00A0 NO-BREAK SPACE removed]`);
      expect(text, "the hidden middle rows stay folded and silent").not.toContain("[col 3:");
      expect(await readFile(path, "utf-8")).toBe("top\nEND\nbottom\n");
    });
  });

  it("drops the caret past the byte cap but keeps the column and name", () => {
    const padded = `${"x".repeat(189)}\u00A0`;
    const res = genDiff("z\n", `${padded}\n`, 0, ["HHHH"], ["GGGG"]);
    const subs = subRowsOf(res.diff);
    expect(subs).toHaveLength(1);
    expect(subs[0]).toBe(`${GUTTER} [col 190: U+00A0 NO-BREAK SPACE added]`);
    expect(subs[0]).not.toContain(CARET);
  });

  it("carries the sub-row on both surfaces and rebuilds the diff from the rows", async () => {
    await withTempFile("t.txt", "a\u000Bb\nccc\n", async ({ cwd }) => {
      const { read, edit, execFor } = cardTools(cwd);
      const before = await read.execute({ path: "t.txt" }, execFor({ path: "t.txt" }));
      const anchor = anchorOf(anchorsIn(before.text), "a\u000Bb");
      const args = {
        file: "t.txt",
        edits: [{ anchor_from: anchor, anchor_to: anchor, text: "a b" }],
      };
      const value = await edit.execute(args, execFor(args));
      const after = await read.execute({ path: "t.txt" }, execFor({ path: "t.txt" }));

      const oldHashes = ["a\u000Bb", "ccc"].map((line) => anchorOf(anchorsIn(before.text), line));
      const newHashes = ["a b", "ccc"].map((line) => anchorOf(anchorsIn(after.text), line));
      const expected = genDiff("a\u000Bb\nccc\n", "a b\nccc\n", 1, newHashes, oldHashes);

      const [hunk] = narrowEditPresentation(edit.output.presentationMeta(args, value))!.diffs;
      const subIdx = hunk!.rows.findIndex((row) => row.marker === "sub");
      expect(subIdx).toBeGreaterThan(0);
      expect(hunk!.rows[subIdx]).toEqual({ marker: "sub", text: VT_REMOVED });
      expect(hunk!.rows[subIdx - 1]!.marker).toBe("-");
      expect(hunk!.rows[subIdx]!.anchor).toBeUndefined();
      expect(renderRows(hunk!.rows)).toBe(expected.diff);
      expect(value.text).toContain(`--- t.txt ---\n${expected.diff}`);
    });
  });

  it("accepts a card whose hunk carries a sub row and declines an anchored one", () => {
    const subText = VT_REMOVED;
    const hunk: DiffHunk = {
      path: "t.txt",
      absolutePath: "/tmp/t.txt",
      oldText: "a\u000Bb\n",
      newText: "a b\n",
      rows: [
        { marker: "-", anchor: "6Yqm", text: "a\u000Bb" },
        { marker: "sub", text: subText },
        { marker: "+", anchor: "Zq3v", text: "a b" },
      ],
      added: 1,
      removed: 1,
    };
    const presentationMeta = {
      version: PRESENTATION_META_VERSION,
      kind: "diff" as const,
      dryRun: false,
      warnings: { count: 0, codes: [] as string[] },
    };
    const card = { diffs: [hunk], presentationMeta };
    expect(narrowEditPresentation(card)).toEqual(card);

    const anchored = {
      diffs: [
        {
          ...hunk,
          rows: [
            { marker: "-", anchor: "6Yqm", text: "a\u000Bb" },
            { marker: "sub", anchor: "6Yqm", text: subText },
            { marker: "+", anchor: "Zq3v", text: "a b" },
          ],
        },
      ],
      presentationMeta,
    };
    expect(
      narrowEditPresentation(anchored),
      "a sub row names no line, so an anchor on one is malformed",
    ).toBeUndefined();
  });
});
