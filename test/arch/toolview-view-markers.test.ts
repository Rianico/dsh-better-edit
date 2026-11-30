/**
 * #250 view-marker vocabulary pin. The live checklist's selector is `[data-dsh-better-edit-view]`,
 * and its value is the three-way diagnosis: `generic` says the row mounted without a card (a pending
 * phase or a declined result), `diff` / `read` name which card mounted, and the attribute's absence
 * says the view never mounted at all. A mounted-without-card row is otherwise a plain div
 * indistinguishable from one that never mounted, so
 * the strings are what the operator reads off the DOM; if any of them drifts the checklist silently
 * misdiagnoses. The attribute name, the three marker values, and the map's arity are pinned here.
 */
import { describe, expect, it } from "vitest";
import { TOOLVIEW_VIEW_ATTRIBUTE, TOOLVIEW_VIEW_MARKERS } from "../../src/client/toolview.js";

describe("toolview view markers (#250)", () => {
  it("names the attribute exactly", () => {
    expect(TOOLVIEW_VIEW_ATTRIBUTE).toBe("data-dsh-better-edit-view");
  });

  it("pins each marker value to the word the checklist reads", () => {
    expect(TOOLVIEW_VIEW_MARKERS.diff).toBe("diff");
    expect(TOOLVIEW_VIEW_MARKERS.read).toBe("read");
    expect(TOOLVIEW_VIEW_MARKERS.generic).toBe("generic");
  });

  it("holds exactly the three mounted-branch markers", () => {
    expect(Object.keys(TOOLVIEW_VIEW_MARKERS).sort()).toEqual(["diff", "generic", "read"]);
    expect(Object.keys(TOOLVIEW_VIEW_MARKERS)).toHaveLength(3);
  });
});
