/**
 * #247/#280: the host-testable half of the browser slot view. `T1` persists the card source on the
 * canonical value; this module owns every decision that can be pinned without a DOM — the
 * registration key and its shadowing rank, the two row caps, the render-site labels, the
 * metadata-to-card mapping (single-file summary vs multi-file sections, never re-aggregated) and
 * the client line clamp with its fold notice, never orphaning a `sub` row from its own row (#358). The
 * React half is excluded from the host configs on
 * purpose, so nothing here imports `react` or the UI primitives.
 */
import { describe, expect, it } from "vitest";
import {
  CHAT_DIFF_MAX_LINES,
  DETAILS_DIFF_MAX_LINES,
  EDIT_CARD_DEFAULT_OPEN,
  EDIT_TOOLVIEW_KEY,
  EDIT_TOOLVIEW_PRIORITY,
  EDIT_TOOLVIEW_REGISTRATION,
  declinesEditCard,
  editCardModel,
  editCardSlice,
} from "../../src/client/toolview.js";
import { PRESENTATION_META_VERSION } from "../../src/presentation-meta.js";
import type { EditRow, DiffHunk } from "../../src/presentation-meta.js";

const META_MARKER = {
  version: PRESENTATION_META_VERSION,
  kind: "diff",
  dryRun: false,
  warnings: { count: 0, codes: [] },
};

function editMeta(
  diffs: unknown[],
  kind: unknown = "diff",
  version: unknown = PRESENTATION_META_VERSION,
): unknown {
  return { diffs, presentationMeta: { ...META_MARKER, version, kind } };
}

function rowsOf(marker: EditRow["marker"], count: number): EditRow[] {
  return Array.from({ length: count }, (_, index) => ({
    marker,
    anchor: "Kd4m",
    text: `line ${index + 1}`,
  }));
}

const ONE_HUNK: DiffHunk[] = [
  {
    path: "src/a.ts",
    absolutePath: "/repo/src/a.ts",
    oldText: "old\n",
    newText: "new\n",
    rows: [
      { marker: "-", anchor: "Kd4m", text: "old" },
      { marker: "+", anchor: "Rq7x", text: "new" },
    ],
    added: 1,
    removed: 1,
  },
];

const TWO_HUNKS: DiffHunk[] = [
  {
    path: "src/a.ts",
    absolutePath: "/repo/src/a.ts",
    oldText: "a\nb\n",
    newText: "a\nc\n",
    rows: [
      { marker: " ", anchor: "Kd4m", text: "a" },
      { marker: "-", anchor: "Qz9t", text: "b" },
      { marker: "+", anchor: "Rq7x", text: "c" },
    ],
    added: 1,
    removed: 1,
  },
  {
    path: "src/b.ts",
    absolutePath: "/repo/src/b.ts",
    oldText: null,
    newText: "created\n",
    rows: [{ marker: "+", anchor: "Vt2n", text: "created" }],
    added: 1,
    removed: 0,
  },
];

describe("edit toolview card model (#247, #280)", () => {
  it("registers the wire tool name with a lower shadowing priority", () => {
    expect(EDIT_TOOLVIEW_KEY).toBe("edit");
    expect(EDIT_TOOLVIEW_PRIORITY).toBe(-1);
    expect(EDIT_TOOLVIEW_REGISTRATION).toEqual({
      name: "tool.call.toolview",
      key: "edit",
      priority: -1,
    });
  });

  it("keeps chat at 9 rows and the details panel at the primitive default 16", () => {
    expect(CHAT_DIFF_MAX_LINES).toBe(9);
    expect(DETAILS_DIFF_MAX_LINES).toBe(16);
    const meta = editMeta(ONE_HUNK);
    expect(editCardModel(meta)?.maxLines).toBe(9);
    expect(editCardModel(meta, "chat")?.maxLines).toBe(9);
    expect(editCardModel(meta, "details")?.maxLines).toBe(16);
  });

  it("starts the composed row collapsed", () => {
    expect(EDIT_CARD_DEFAULT_OPEN).toBe(false);
  });

  it("draws one unhidden section and a path summary for a single-file edit", () => {
    const model = editCardModel(editMeta(ONE_HUNK));
    expect(model?.summary).toEqual({
      path: "src/a.ts",
      displayPath: "src/a.ts",
      fileCount: 1,
      added: 1,
      removed: 1,
    });
    expect(model?.sections).toHaveLength(1);
    expect(model?.sections[0]?.showHeader, "one file: the row title already names it").toBe(false);
    expect(model?.sections[0]?.path).toBe("src/a.ts");
    expect(model?.sections[0]?.absolutePath).toBe("/repo/src/a.ts");
    expect(model?.sections[0]?.rows).toEqual(ONE_HUNK[0]?.rows);
  });

  it("draws a file-count summary and a headed section per file for a multi-file edit", () => {
    const model = editCardModel(editMeta(TWO_HUNKS));
    expect(model?.summary).toEqual({ fileCount: 2 });
    expect(model?.summary).not.toHaveProperty("added");
    expect(model?.summary).not.toHaveProperty("removed");
    expect(model?.summary).not.toHaveProperty("path");
    expect(model?.sections).toHaveLength(2);
    for (const section of model?.sections ?? []) {
      expect(section.showHeader).toBe(true);
    }
    expect(model?.sections.map((section) => section.path)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(model?.sections.map((section) => [section.added, section.removed])).toEqual([
      [1, 1],
      [1, 0],
    ]);
    expect(model?.sections[1]?.rows).toEqual(TWO_HUNKS[1]?.rows);
  });

  it("passes a server fold row through the model unchanged", () => {
    const hunks: DiffHunk[] = [
      {
        path: "src/big.ts",
        absolutePath: "/repo/src/big.ts",
        oldText: "a\nb\nc\n",
        newText: "a\nc\n",
        rows: [
          { marker: " ", anchor: "Kd4m", text: "a" },
          { marker: "fold", text: " - ... [12 lines deleted] ..." },
          { marker: " ", anchor: "Vt2n", text: "c" },
        ],
        added: 0,
        removed: 1,
      },
    ];
    expect(editCardModel(editMeta(hunks))?.sections[0]?.rows).toEqual(hunks[0]?.rows);
  });

  it("passes an over-budget hunk through untouched so the server's fold rows own it", () => {
    const oldText = Array.from({ length: 300 }, (_, i) => `line ${i}`).join("\n");
    const newText = Array.from({ length: 300 }, (_, i) => `LINE ${i}`).join("\n");
    const diffs: DiffHunk[] = [
      {
        path: "src/big.ts",
        absolutePath: "/repo/src/big.ts",
        oldText,
        newText,
        rows: [{ marker: "fold", text: " ..." }],
        added: 300,
        removed: 300,
      },
    ];
    const model = editCardModel(editMeta(diffs));
    expect(model?.sections[0]?.rows, "the card never re-diffs or re-tunes maxEditLength").toEqual(
      diffs[0]?.rows,
    );
    expect(model?.summary.added).toBe(300);
  });

  it("accepts the null-oldText create arm", () => {
    const diffs: DiffHunk[] = [
      {
        path: "src/new.ts",
        absolutePath: "/repo/src/new.ts",
        oldText: null,
        newText: "hello\n",
        rows: [{ marker: "+", anchor: "Vt2n", text: "hello" }],
        added: 1,
        removed: 0,
      },
    ];
    const model = editCardModel(editMeta(diffs));
    expect(model?.sections[0]?.rows).toEqual(diffs[0]?.rows);
    expect(model?.summary).toEqual({
      path: "src/new.ts",
      displayPath: "src/new.ts",
      fileCount: 1,
      added: 1,
      removed: 0,
    });
    expect(declinesEditCard(editMeta(diffs))).toBe(false);
  });

  it("declines an all-noop empty diff list so the generic row keeps the message", () => {
    const meta = editMeta([]);
    expect(editCardModel(meta)).toBeUndefined();
    expect(declinesEditCard(meta)).toBe(true);
  });

  it("declines unknown/future versions and malformed metadata without throwing", () => {
    const inputs: unknown[] = [
      editMeta(ONE_HUNK, "diff", 1),
      editMeta(ONE_HUNK, "diff", 3),
      editMeta(ONE_HUNK, "read"),
      {},
      null,
      undefined,
      42,
      "diff",
      { diffs: ONE_HUNK },
      { presentationMeta: META_MARKER },
      { diffs: [{ ...ONE_HUNK[0], path: 1 }], presentationMeta: META_MARKER },
      { diffs: [{ ...ONE_HUNK[0], oldText: 5 }], presentationMeta: META_MARKER },
      { diffs: [{ ...ONE_HUNK[0], rows: "no" }], presentationMeta: META_MARKER },
      { diffs: [ONE_HUNK[0]], presentationMeta: { ...META_MARKER, dryRun: "no" } },
    ];
    for (const input of inputs) {
      expect(() => editCardModel(input)).not.toThrow();
      expect(editCardModel(input), `declined: ${JSON.stringify(input) ?? "undefined"}`).toBe(
        undefined,
      );
    }
    expect(declinesEditCard(42)).toBe(true);
  });
});

describe("edit toolview line clamp (#280)", () => {
  it("folds the middle of an over-cap file and keeps both ends", () => {
    const rows = rowsOf(" ", 21);
    const slice = editCardSlice(rows, 9);
    expect(slice.head).toEqual(rows.slice(0, 5));
    expect(slice.tail).toEqual(rows.slice(17));
    expect(slice.head).toHaveLength(5);
    expect(slice.tail).toHaveLength(4);
    expect(slice.fold).toBe("Show 12 more diff lines (lines 6–17)");
  });

  it("returns every row and no fold at or under the cap", () => {
    for (const count of [1, 8, 9]) {
      const rows = rowsOf("+", count);
      const slice = editCardSlice(rows, 9);
      expect(slice.head).toEqual(rows);
      expect(slice.tail).toEqual([]);
      expect(slice.fold).toBeUndefined();
    }
  });

  it("returns every row when the cap cannot hold both ends", () => {
    const rows = rowsOf("-", 21);
    const slice = editCardSlice(rows, 1);
    expect(slice.head).toEqual(rows);
    expect(slice.tail).toEqual([]);
    expect(slice.fold).toBeUndefined();
  });
});

const SUB_ROW_TEXT = "     \u2502 \u25B2 [col 2: U+00A0 NO-BREAK SPACE removed]";

/** Content rows with a sub row appended after each indexed row: the pair the clamp keeps whole. */
function rowsWithSubs(subAfter: readonly number[], contentRows: number): EditRow[] {
  const rows: EditRow[] = [];
  for (let index = 0; index < contentRows; index++) {
    rows.push({ marker: " ", anchor: "Kd4m", text: `line ${index + 1}` });
    if (subAfter.includes(index)) rows.push({ marker: "sub", text: SUB_ROW_TEXT });
  }
  return rows;
}

describe("edit toolview line clamp sub-row pairing (#358)", () => {
  it("keeps a head-edge sub row with its row instead of orphaning it", () => {
    const rows = rowsWithSubs([4], 20);
    expect(rows).toHaveLength(21);
    expect(rows[5]?.marker, "the sub of the row at index 4 sits at the head boundary").toBe("sub");
    const slice = editCardSlice(rows, 9);
    expect(slice.head).toEqual(rows.slice(0, 6));
    expect(slice.head).toHaveLength(6);
    expect(slice.tail).toEqual(rows.slice(17));
    expect(slice.tail).toHaveLength(4);
    expect(slice.fold).toBe("Show 11 more diff lines (lines 7–17)");
  });

  it("keeps a tail-edge sub row with its row instead of orphaning it", () => {
    const rows = rowsWithSubs([16], 20);
    expect(rows).toHaveLength(21);
    expect(rows[17]?.marker, "the first tail row is the sub of the row at index 16").toBe("sub");
    const slice = editCardSlice(rows, 9);
    expect(slice.head).toEqual(rows.slice(0, 5));
    expect(slice.tail).toEqual(rows.slice(16));
    expect(slice.tail).toHaveLength(5);
    expect(slice.fold).toBe("Show 11 more diff lines (lines 6–16)");
  });

  it("returns a small paired file whole when the pairs consume the budget", () => {
    const rows = rowsWithSubs([0], 2);
    expect(rows.map((row) => row.marker)).toEqual([" ", "sub", " "]);
    const slice = editCardSlice(rows, 2);
    expect(slice.head).toEqual(rows);
    expect(slice.tail).toEqual([]);
    expect(slice.fold).toBeUndefined();
  });

  it("never orphans a sub row across the clamp for any cap from 2 to 10", () => {
    const rows = rowsWithSubs([2, 7, 15, 21], 24);
    expect(rows).toHaveLength(28);
    for (const cap of [2, 3, 4, 5, 6, 7, 8, 9, 10]) {
      const slice = editCardSlice(rows, cap);
      if (slice.fold === undefined) {
        expect(slice.head, `cap ${cap}: the pairs consumed the budget`).toEqual(rows);
        expect(slice.tail, `cap ${cap}`).toEqual([]);
        continue;
      }
      const match = /^Show (\d+) more diff lines \(lines (\d+)–(\d+)\)$/.exec(slice.fold);
      expect(match, `cap ${cap}: the fold names its hidden span`).not.toBeNull();
      const hidden = Number(match?.[1]);
      expect(rows[slice.head.length]?.marker, `cap ${cap}: no head ends on a hidden sub`).not.toBe(
        "sub",
      );
      expect(slice.tail[0]?.marker, `cap ${cap}: no tail starts on a sub`).not.toBe("sub");
      expect(slice.head.length + hidden + slice.tail.length, `cap ${cap}`).toBe(rows.length);
      expect(
        [Number(match?.[2]), Number(match?.[3])],
        `cap ${cap}: the fold's span is the truth`,
      ).toEqual([slice.head.length + 1, rows.length - slice.tail.length]);
    }
  });
});
