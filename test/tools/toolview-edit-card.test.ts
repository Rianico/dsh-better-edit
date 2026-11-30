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

const META_MARKER = { version: 1, kind: "diff" };

function editMeta(diffs: unknown[], kind: unknown = "diff", version: unknown = 1): unknown {
  return { diffs, presentationMeta: { version, kind } };
}

const ONE_HUNK = [{ path: "src/a.ts", oldText: "old\n", newText: "new\n" }];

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
    const diffs = [
      { path: "src/a.ts", oldText: "a\nb\n", newText: "a\nc\n" },
      { path: "src/b.ts", oldText: null, newText: "created\n" },
    ];
    expect(editCardModel(editMeta(diffs))?.diffs).toEqual(diffs);
  });

  it("passes an over-budget hunk through untouched so the host's Myers-256 fallback owns it", () => {
    const oldText = Array.from({ length: 300 }, (_, i) => `line ${i}`).join("\n");
    const newText = Array.from({ length: 300 }, (_, i) => `LINE ${i}`).join("\n");
    const diffs = [{ path: "src/big.ts", oldText, newText }];
    const model = editCardModel(editMeta(diffs));
    expect(model?.diffs, "the card never re-diffs or re-tunes maxEditLength").toEqual(diffs);
    expect(model?.diffs[0]?.oldText).toBe(oldText);
    expect(model?.diffs[0]?.newText).toBe(newText);
  });

  it("accepts the null-oldText create arm", () => {
    const diffs = [{ path: "src/new.ts", oldText: null, newText: "hello\n" }];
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
      editMeta(ONE_HUNK, "diff", 2),
      editMeta(ONE_HUNK, "read", 1),
      {},
      null,
      undefined,
      42,
      "diff",
      { diffs: ONE_HUNK },
      { presentationMeta: META_MARKER },
      { diffs: [{ path: 1, oldText: null, newText: "x" }], presentationMeta: META_MARKER },
      { diffs: [{ path: "a", oldText: 5, newText: "x" }], presentationMeta: META_MARKER },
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
