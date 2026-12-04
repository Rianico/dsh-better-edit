/**
 * #281 state chips: the dry-run frame, the warning count and the typed refusal row. Every one of
 * them is projected from what the tool already emitted — `presentationMeta` for the dry run and the
 * warning summary, the raw result text for the `[W_*]` lines and the `[E_*]` code — so these tests
 * pin that the view reports those states and never composes one of its own. The React half is
 * excluded from the host configs on purpose, so nothing here imports `react` or the primitives.
 */
import { describe, expect, it } from "vitest";
import { PRESENTATION_META_VERSION } from "../../src/presentation-meta.js";
import type { DiffHunk, PresentationWarnings } from "../../src/presentation-meta.js";
import {
  EDIT_CARD_DEFAULT_OPEN,
  REFUSAL_DEFAULT_OPEN,
  editCardModel,
  refusalModel,
  totalsLabel,
  warningLines,
} from "../../src/client/toolview.js";

const NO_WARNINGS: PresentationWarnings = { count: 0, codes: [] };

function editMeta(
  diffs: unknown[],
  state: { dryRun?: boolean; warnings?: PresentationWarnings } = {},
): unknown {
  return {
    diffs,
    presentationMeta: {
      version: PRESENTATION_META_VERSION,
      kind: "diff",
      dryRun: state.dryRun ?? false,
      warnings: state.warnings ?? NO_WARNINGS,
    },
  };
}

/** A landed hunk: the tool served an anchor for every row it reported. */
const LANDED_HUNK: DiffHunk = {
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

/** The same hunk under `dry_run: true`: nothing was written, so the tool served no anchors. */
const DRY_HUNK: DiffHunk = {
  path: "src/a.ts",
  absolutePath: "/repo/src/a.ts",
  oldText: "a\n",
  newText: "b\n",
  rows: [
    { marker: "-", text: "a" },
    { marker: "+", text: "b" },
  ],
  added: 1,
  removed: 1,
};

const SUMMARY_LINE = "[EDIT] src/a.ts";
const DIFF_LINE = "-Kd4m│a";
const W_NOOP_LINE =
  "[MODEL] [W_NOOP] The edit produced no change: the requested range already holds it.";
const W_UNSERVED_LINE =
  "[MODEL] [W_UNSERVED_INTERIOR] 1 removed line was never served to the model.";
const UNCODED_NOTICE_LINE = "- ... [12 lines deleted] ...";

const WARNING_TEXT = [
  SUMMARY_LINE,
  DIFF_LINE,
  UNCODED_NOTICE_LINE,
  "",
  W_NOOP_LINE,
  W_UNSERVED_LINE,
].join("\n");

function errorBlock(text: string): unknown {
  return { isError: true, content: [{ type: "text", text }] };
}

const SUSPICIOUS_TEXT =
  "[TO MODEL] [E_SUSPICIOUS_TEXT] replace_with reproduces the served line verbatim. " +
  "Nothing was written. Send the changed text instead.";
const STALE_TEXT =
  "[TO MODEL] [E_STALE_ANCHOR] The anchor Kd4m no longer matches the file. " +
  "Nothing was written. Call view again, then retry.";
const BAD_PAYLOAD_TEXT =
  '[TO MODEL] [E_BAD_PAYLOAD] "replace_with" must be a string with \\n line separators, not an array.';

describe("edit card state defaults (#281)", () => {
  it("opens a refusal but keeps a composed edit row collapsed", () => {
    expect(REFUSAL_DEFAULT_OPEN).toBe(true);
    expect(EDIT_CARD_DEFAULT_OPEN).toBe(false);
  });
});

describe("edit card dry-run state (#281)", () => {
  it("projects the dry-run flag the metadata carries", () => {
    const dry = editCardModel(editMeta([DRY_HUNK], { dryRun: true }));
    expect(dry?.dryRun).toBe(true);
    expect(dry?.sections[0]?.rows).toEqual(DRY_HUNK.rows);
    expect(editCardModel(editMeta([LANDED_HUNK]))?.dryRun).toBe(false);
  });

  it("states a landed edit's totals in the past and a dry run's in the conditional", () => {
    expect(totalsLabel(2, 1, false)).toBe("+2 −1");
    expect(totalsLabel(2, 1, true)).toBe("would be +2 −1");
  });
});

describe("edit card warning summary (#281)", () => {
  it("projects the count and the distinct codes the metadata carries", () => {
    const warnings: PresentationWarnings = {
      count: 2,
      codes: ["W_NOOP", "W_UNSERVED_INTERIOR"],
    };
    const model = editCardModel(editMeta([LANDED_HUNK], { warnings }));
    expect(model?.warnings).toEqual({ count: 2, codes: ["W_NOOP", "W_UNSERVED_INTERIOR"] });
  });

  it("projects a clean run as no warnings at all", () => {
    expect(editCardModel(editMeta([LANDED_HUNK]))?.warnings).toEqual({ count: 0, codes: [] });
  });

  it("extracts the coded warning lines verbatim and in order", () => {
    expect(warningLines(WARNING_TEXT)).toEqual([W_NOOP_LINE, W_UNSERVED_LINE]);
  });

  it("extracts nothing from a result that carries no coded warning", () => {
    expect(warningLines([SUMMARY_LINE, DIFF_LINE, UNCODED_NOTICE_LINE].join("\n"))).toEqual([]);
    expect(warningLines("")).toEqual([]);
  });
});

describe("edit card typed refusal (#281)", () => {
  it("reports the code the tool emitted, not one the view knows", () => {
    const cases: Array<[string, string]> = [
      ["E_SUSPICIOUS_TEXT", SUSPICIOUS_TEXT],
      ["E_STALE_ANCHOR", STALE_TEXT],
      ["E_BAD_PAYLOAD", BAD_PAYLOAD_TEXT],
      [
        "E_BATCH_ABORT",
        "[TO MODEL] [E_BATCH_ABORT] Batch rejected: 1 of 2 edits failed; nothing was written.",
      ],
    ];
    for (const [code, text] of cases) {
      expect(refusalModel(errorBlock(text))?.code, `code for ${code}`).toBe(code);
    }
  });

  it("reads nothing-written off the tool's own phrase instead of assuming it", () => {
    expect(refusalModel(errorBlock(SUSPICIOUS_TEXT))?.nothingWritten).toBe(true);
    expect(refusalModel(errorBlock(STALE_TEXT))?.nothingWritten).toBe(true);
    expect(refusalModel(errorBlock(BAD_PAYLOAD_TEXT))?.nothingWritten).toBe(false);
  });

  it("returns the refusal text verbatim", () => {
    const text = `${STALE_TEXT}\n\n${STALE_TEXT}`;
    expect(refusalModel(errorBlock(text))?.text).toBe(text);
  });

  it("declines every block that is not a coded error result", () => {
    const blocks: unknown[] = [
      { isError: false, content: [{ type: "text", text: SUSPICIOUS_TEXT }] },
      { content: [{ type: "text", text: SUSPICIOUS_TEXT }] },
      errorBlock("The edit failed for a reason this build does not code."),
      errorBlock(""),
      { isError: true, content: [] },
      { isError: true, content: [{ type: "image", data: "…" }] },
      { isError: true },
      { isError: true, content: "plain string" },
      {},
      null,
      undefined,
      42,
      "E_STALE_ANCHOR",
      [],
    ];
    for (const block of blocks) {
      expect(
        refusalModel(block),
        `declined: ${JSON.stringify(block) ?? "undefined"}`,
      ).toBeUndefined();
    }
  });
});

/** Freeze every level, so a projection that writes to its input throws instead of passing silently. */
function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

describe("edit card projections are presentation only (#281)", () => {
  it("neither mutates the metadata it projects nor the block it reads", () => {
    const meta = deepFreeze(editMeta([LANDED_HUNK], { warnings: { count: 1, codes: ["W_NOOP"] } }));
    const block = deepFreeze(errorBlock(WARNING_TEXT + "\n" + STALE_TEXT));
    const metaBefore = JSON.stringify(meta);
    const blockBefore = JSON.stringify(block);

    expect(editCardModel(meta)?.warnings).toEqual({ count: 1, codes: ["W_NOOP"] });
    expect(refusalModel(block)?.text).toBe(WARNING_TEXT + "\n" + STALE_TEXT);

    expect(JSON.stringify(meta)).toBe(metaBefore);
    expect(JSON.stringify(block)).toBe(blockBefore);
  });
});
