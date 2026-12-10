/**
 * #248: the read half of the browser slot view. The same seam as the edit card: the registration
 * key and its shadowing rank, the two row caps, the render-site labels, and the block-to-`ReadBlock`
 * mapping with its decline-to-generic rule. The React half is excluded from the host configs on
 * purpose, so nothing here imports `react` or the UI primitives.
 */
import { describe, expect, it } from "vitest";
import {
  CHAT_READ_MAX_LINES,
  DETAILS_READ_MAX_LINES,
  READ_BLOCK_LABELS,
  READ_TOOLVIEW_KEY,
  READ_TOOLVIEW_PRIORITY,
  READ_TOOLVIEW_REGISTRATION,
  declinesReadCard,
  readCardModel,
} from "../../src/client/toolview.js";
import { PRESENTATION_META_VERSION, langForPath } from "../../src/presentation-meta.js";

function readMeta(
  content: Record<string, unknown>,
  kind: unknown = "read",
  version: unknown = PRESENTATION_META_VERSION,
): unknown {
  return { ...content, presentationMeta: { version, kind } };
}

const ONE_ROW = {
  label: "src/a.ts",
  lines: [{ number: 1, text: "const a = 1;" }],
  totalLines: 1,
};

describe("read toolview card model (#248)", () => {
  it("registers the read wire tool name with a lower shadowing priority", () => {
    expect(READ_TOOLVIEW_KEY).toBe("read");
    expect(READ_TOOLVIEW_PRIORITY).toBe(-1);
    expect(READ_TOOLVIEW_REGISTRATION).toEqual({
      name: "tool.call.toolview",
      key: "read",
      priority: -1,
    });
  });

  it("keeps chat at 8 rows and the details panel at the primitive default 16", () => {
    expect(CHAT_READ_MAX_LINES).toBe(8);
    expect(DETAILS_READ_MAX_LINES).toBe(16);
    const meta = readMeta(ONE_ROW);
    expect(readCardModel(meta)?.maxLines).toBe(8);
    expect(readCardModel(meta, "chat")?.maxLines).toBe(8);
    expect(readCardModel(meta, "details")?.maxLines).toBe(16);
  });

  it("maps label, numbered lines, total lines and language through unchanged", () => {
    const meta = readMeta({
      label: "src/a.ts",
      lines: [{ number: 3, text: "x" }],
      totalLines: 10,
      lang: "ts",
    });
    expect(readCardModel(meta)).toEqual({
      label: "src/a.ts",
      lines: [{ number: 3, text: "x" }],
      totalLines: 10,
      lang: "ts",
      maxLines: 8,
    });
    expect(readCardModel(readMeta(ONE_ROW)), "an absent lang stays absent").toEqual({
      label: "src/a.ts",
      lines: [{ number: 1, text: "const a = 1;" }],
      totalLines: 1,
      maxLines: 8,
    });
  });

  it("carries the note as chrome without adding a numbered row", () => {
    const meta = readMeta({
      label: "src/a.ts",
      lines: [{ number: 7, text: "  return a;" }],
      totalLines: 20,
      note: "◤ in class A > method run · span 5-9",
    });
    expect(readCardModel(meta)).toEqual({
      label: "src/a.ts",
      lines: [{ number: 7, text: "  return a;" }],
      totalLines: 20,
      note: "◤ in class A > method run · span 5-9",
      maxLines: 8,
    });
    const model = readCardModel(readMeta(ONE_ROW));
    expect(model === undefined ? "declined" : "note" in model).toBe(false);
  });

  it("declines an empty line list so the generic row keeps the message", () => {
    const meta = readMeta({ label: "empty.txt", lines: [], totalLines: 0 });
    expect(readCardModel(meta)).toBeUndefined();
    expect(declinesReadCard(meta)).toBe(true);
    expect(declinesReadCard(readMeta(ONE_ROW))).toBe(false);
  });

  it("declines unknown/future versions and malformed metadata without throwing", () => {
    const inputs: unknown[] = [
      readMeta(ONE_ROW, "read", 1),
      readMeta(ONE_ROW, "read", 3),
      readMeta(ONE_ROW, "diff"),
      {},
      null,
      undefined,
      42,
      "read",
      { label: "a", lines: [{ number: 1, text: "x" }] },
      { presentationMeta: { version: PRESENTATION_META_VERSION, kind: "read" } },
      readMeta({ lines: [{ number: 1, text: "x" }], totalLines: 1 }),
      readMeta({ label: "a", totalLines: 1 }),
      readMeta({ label: "a", lines: [{ number: 1, text: "x" }] }),
      readMeta({ label: "a", lines: [{ number: "1", text: "x" }], totalLines: 1 }),
      readMeta({ label: "a", lines: [{ number: 1, text: 2 }], totalLines: 1 }),
      readMeta({ label: "a", lines: [{ number: 0, text: "x" }], totalLines: 1 }),
      readMeta({ label: "a", lines: ONE_ROW.lines, totalLines: 1, lang: 5 }),
      readMeta({ label: "a", lines: ONE_ROW.lines, totalLines: 1, note: 5 }),
    ];
    for (const input of inputs) {
      expect(
        () => readCardModel(input),
        `threw on ${JSON.stringify(input) ?? "undefined"}`,
      ).not.toThrow();
      expect(readCardModel(input), `declined: ${JSON.stringify(input) ?? "undefined"}`).toBe(
        undefined,
      );
    }
    expect(declinesReadCard(42)).toBe(true);
  });

  it("ships complete render-site labels", () => {
    const required = [
      READ_BLOCK_LABELS.codeLabel,
      READ_BLOCK_LABELS.wrapLabel,
      READ_BLOCK_LABELS.unwrapLabel,
      READ_BLOCK_LABELS.window(2, 10),
      READ_BLOCK_LABELS.copy,
      READ_BLOCK_LABELS.copied,
      READ_BLOCK_LABELS.collapseAria,
      READ_BLOCK_LABELS.expandAria(3),
      READ_BLOCK_LABELS.collapse,
      READ_BLOCK_LABELS.expand(3),
    ];
    for (const label of required) expect(label.length).toBeGreaterThan(0);
    expect(READ_BLOCK_LABELS.window(2, 10)).toContain("2");
    expect(READ_BLOCK_LABELS.window(2, 10)).toContain("10");
    expect(READ_BLOCK_LABELS.expand(3)).toContain("3");
    expect(READ_BLOCK_LABELS.expandAria(3)).toContain("3");
  });

  it("maps yaml and yml extensions to the yaml language", () => {
    expect(langForPath("a.yaml")).toBe("yaml");
    expect(langForPath("a.yml")).toBe("yaml");
    expect(langForPath("config.YAML"), "the extension match is case-insensitive").toBe("yaml");
  });
});
