/**
 * #247: the host-testable half of the browser slot view. `T1` persists the card source on the
 * canonical value; this module owns every decision that can be pinned without a DOM — the
 * registration key and its shadowing rank, the two row caps, the render-site labels, and the
 * block-to-`DiffBlock` mapping with its decline-to-generic rule. The React half is excluded from the
 * host configs on purpose, so nothing here imports `react` or the UI primitives.
 */
import { describe, expect, it } from "vitest";
import {
  CHAT_DIFF_MAX_LINES,
  DETAILS_DIFF_MAX_LINES,
  EDIT_DIFF_LABELS,
  EDIT_TOOLVIEW_KEY,
  EDIT_TOOLVIEW_PRIORITY,
  EDIT_TOOLVIEW_REGISTRATION,
  declinesEditCard,
  editCardModel,
} from "../../src/client/toolview.js";
import { PRESENTATION_META_VERSION } from "../../src/presentation-meta.js";
import type { DiffHunk } from "../../src/presentation-meta.js";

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

describe("edit toolview card model (#247)", () => {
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

  it("maps the persisted diffs through unchanged", () => {
    const diffs: DiffHunk[] = [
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
    expect(editCardModel(editMeta(diffs))?.diffs).toEqual(diffs);
  });

  it("passes an over-budget hunk through untouched so the host's Myers-256 fallback owns it", () => {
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
    expect(model?.diffs, "the card never re-diffs or re-tunes maxEditLength").toEqual(diffs);
    expect(model?.diffs[0]?.oldText).toBe(oldText);
    expect(model?.diffs[0]?.newText).toBe(newText);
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
    expect(editCardModel(editMeta(diffs))?.diffs).toEqual(diffs);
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

  it("ships complete render-site labels", () => {
    const required = [
      EDIT_DIFF_LABELS.codeLabel,
      EDIT_DIFF_LABELS.wrapLabel,
      EDIT_DIFF_LABELS.unwrapLabel,
      EDIT_DIFF_LABELS.copy,
      EDIT_DIFF_LABELS.copied,
      EDIT_DIFF_LABELS.collapseAria,
      EDIT_DIFF_LABELS.expandAria(3),
      EDIT_DIFF_LABELS.collapse,
      EDIT_DIFF_LABELS.expand(3),
    ];
    for (const label of required) expect(label.length).toBeGreaterThan(0);
    expect(EDIT_DIFF_LABELS.expand(3)).toContain("3");
    expect(EDIT_DIFF_LABELS.expandAria(3)).toContain("3");
  });
});
