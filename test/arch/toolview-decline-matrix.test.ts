/**
 * #249: the decline-safety matrix for the inline `edit`/`read` cards. Persisted metadata is
 * untrusted on cold replay — it may come from an older or newer build — so every seam (both
 * narrowers, both card models) must decline the same inputs and none of them may throw. The
 * matrix crosses the five decline families (unknown version, foreign kind, non-record, throwing
 * getter, empty payload) with the two wire variants, and pins the result-phase gate the browser
 * rows run before they narrow anything.
 */
import { describe, expect, it } from "vitest";
import {
  PRESENTATION_META_VERSION,
  narrowEditPresentation,
  narrowReadPresentation,
} from "../../src/presentation-meta.js";
import type { DiffHunk } from "../../src/presentation-meta.js";
import {
  declinesEditCard,
  declinesReadCard,
  editCardModel,
  readCardModel,
  resultBlock,
} from "../../src/client/toolview.js";

const EDIT_HUNK: DiffHunk = {
  path: "src/a.ts",
  absolutePath: "/repo/src/a.ts",
  oldText: "a\n",
  newText: "b\n",
  rows: [
    { marker: "-", anchor: "Kd4m", text: "a" },
    { marker: "+", anchor: "Rq7x", text: "b" },
  ],
  added: 1,
  removed: 1,
};
const READ_ROW = { number: 1, text: "a" };

function editMeta(
  diffs: unknown[],
  version: unknown = PRESENTATION_META_VERSION,
  kind: unknown = "diff",
): unknown {
  return {
    diffs,
    presentationMeta: { version, kind, dryRun: false, warnings: { count: 0, codes: [] } },
  };
}

function readMeta(
  content: Record<string, unknown>,
  version: unknown = PRESENTATION_META_VERSION,
  kind: unknown = "read",
): unknown {
  return { ...content, presentationMeta: { version, kind } };
}

const READ_CONTENT = { label: "a", lines: [READ_ROW], totalLines: 1 };

const throwingEdit = {
  get diffs() {
    throw new Error("boom");
  },
  presentationMeta: { version: PRESENTATION_META_VERSION, kind: "diff" },
};

const throwingRead = {
  label: "a",
  get lines() {
    throw new Error("boom");
  },
  totalLines: 1,
  presentationMeta: { version: PRESENTATION_META_VERSION, kind: "read" },
};

const NON_RECORDS: unknown[] = [null, undefined, 42, "card", [], true];

const seams = (input: unknown) => ({
  editNarrower: narrowEditPresentation(input),
  readNarrower: narrowReadPresentation(input),
  editCard: editCardModel(input),
  readCard: readCardModel(input),
  editDeclined: declinesEditCard(input),
  readDeclined: declinesReadCard(input),
});

function expectAllDeclined(input: unknown, label: string): void {
  expect(() => seams(input), `threw on ${label}`).not.toThrow();
  const seen = seams(input);
  expect(seen.editNarrower, `edit narrower: ${label}`).toBeUndefined();
  expect(seen.readNarrower, `read narrower: ${label}`).toBeUndefined();
  expect(seen.editCard, `edit card: ${label}`).toBeUndefined();
  expect(seen.readCard, `read card: ${label}`).toBeUndefined();
  expect(seen.editDeclined, `edit declines: ${label}`).toBe(true);
  expect(seen.readDeclined, `read declines: ${label}`).toBe(true);
}

describe("toolview decline-safety matrix (#249)", () => {
  it("accepts the two known shapes", () => {
    expect(narrowEditPresentation(editMeta([EDIT_HUNK]))).toBeDefined();
    expect(narrowReadPresentation(readMeta(READ_CONTENT))).toBeDefined();
    expect(editCardModel(editMeta([EDIT_HUNK]))).toBeDefined();
    expect(readCardModel(readMeta(READ_CONTENT))).toBeDefined();
    expect(declinesEditCard(editMeta([EDIT_HUNK]))).toBe(false);
    expect(declinesReadCard(readMeta(READ_CONTENT))).toBe(false);
  });

  it("declines an unknown or future version on every seam", () => {
    for (const version of [0, 1, 3, 99, "2", null]) {
      const editInput = editMeta([EDIT_HUNK], version);
      expect(narrowEditPresentation(editInput), `edit narrower ${String(version)}`).toBeUndefined();
      expect(editCardModel(editInput), `edit card ${String(version)}`).toBeUndefined();
      expect(declinesEditCard(editInput), `edit declines ${String(version)}`).toBe(true);
      const readInput = readMeta(READ_CONTENT, version);
      expect(narrowReadPresentation(readInput), `read narrower ${String(version)}`).toBeUndefined();
      expect(readCardModel(readInput), `read card ${String(version)}`).toBeUndefined();
      expect(declinesReadCard(readInput), `read declines ${String(version)}`).toBe(true);
      expect(() => editCardModel(editInput), `edit card threw ${String(version)}`).not.toThrow();
      expect(() => readCardModel(readInput), `read card threw ${String(version)}`).not.toThrow();
    }
  });

  it("declines a foreign kind on every seam", () => {
    expectAllDeclined(
      editMeta([EDIT_HUNK], PRESENTATION_META_VERSION, "read"),
      "edit meta tagged read",
    );
    expectAllDeclined(
      readMeta(READ_CONTENT, PRESENTATION_META_VERSION, "diff"),
      "read meta tagged diff",
    );
  });

  it("declines non-records on every seam", () => {
    for (const input of NON_RECORDS) {
      expectAllDeclined(input, `non-record ${String(input)}`);
    }
  });

  it("declines a throwing getter without throwing", () => {
    expectAllDeclined(throwingEdit, "throwing edit diffs getter");
    expectAllDeclined(throwingRead, "throwing read lines getter");
  });

  it("declines empty diffs and empty lines to the generic row", () => {
    const emptyEdit = editMeta([]);
    expect(
      narrowEditPresentation(emptyEdit),
      "an empty diff list is still a valid payload",
    ).toEqual({
      diffs: [],
      presentationMeta: {
        version: PRESENTATION_META_VERSION,
        kind: "diff",
        dryRun: false,
        warnings: { count: 0, codes: [] },
      },
    });
    expect(
      editCardModel(emptyEdit),
      "nothing to draw, so the generic row keeps the message",
    ).toBeUndefined();
    expect(declinesEditCard(emptyEdit)).toBe(true);
    const emptyRead = readMeta({ label: "a", lines: [], totalLines: 0 });
    expect(
      narrowReadPresentation(emptyRead),
      "an empty line list is still a valid payload",
    ).toEqual({
      label: "a",
      lines: [],
      totalLines: 0,
      presentationMeta: { version: PRESENTATION_META_VERSION, kind: "read" },
    });
    expect(
      readCardModel(emptyRead),
      "nothing to draw, so the generic row keeps the message",
    ).toBeUndefined();
    expect(declinesReadCard(emptyRead)).toBe(true);
  });

  it("declines every non-result or errored block to the generic row", () => {
    const settled = { meta: editMeta([EDIT_HUNK]) };
    expect(resultBlock("preparing", settled)).toBeUndefined();
    expect(resultBlock("start", settled)).toBeUndefined();
    expect(resultBlock("result", { isError: true, meta: settled.meta })).toBeUndefined();
    for (const block of NON_RECORDS) {
      expect(resultBlock("result", block), `non-record block ${String(block)}`).toBeUndefined();
    }
    expect(resultBlock("result", settled)).toBe(settled);
  });
});
