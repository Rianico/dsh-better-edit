/**
 * #348 card surface: the DOM-free style module is the one place the browser half's geometry can be
 * pinned without a DOM. These tests read the constants the renderer spreads onto its elements, so
 * a paint-only regression (the tint that stopped at the container edge) fails here as a string
 * change: the body is the host `DiffBlock` scroll grid and every line owns its padding.
 */
import { describe, expect, it } from "vitest";
import {
  DIFF_BODY_STYLE,
  DIFF_LINE_STYLE,
  DIFF_NOTICE_STYLE,
  DIFF_SECTION_STYLE,
  DIFF_STATS_STYLE,
  GENERIC_ROW_STYLE,
  HEADER_DOT_STYLE,
  HEADER_PATH_CHIP_STYLE,
  PATH_CHIP_STYLE,
  PATH_CHIP_DIRECTORY_STYLE,
  PATH_CHIP_FILENAME_STYLE,
  READ_NOTE_STYLE,
  REFUSAL_TEXT_STYLE,
  SECTION_PATH_CHIP_STYLE,
  WARNING_LINE_STYLE,
} from "../../src/client/card-style.js";

describe("card body geometry (#348)", () => {
  it("is the host DiffBlock body: one max-content scroll port with the host font", () => {
    expect(DIFF_BODY_STYLE).toMatchObject({
      display: "grid",
      gridTemplateColumns: "minmax(max-content, 1fr)",
      overflowX: "auto",
      padding: "6px 0 20px",
      font: "var(--dsw-font-markdown-code-block)",
      width: "100%",
      minWidth: 0,
    });
  });

  it("lets each line carry the tint across its own full width", () => {
    expect(DIFF_LINE_STYLE).toMatchObject({
      boxSizing: "border-box",
      minHeight: "1lh",
      padding: "0 22px",
      whiteSpace: "pre",
    });
    expect(DIFF_NOTICE_STYLE).toMatchObject({
      boxSizing: "border-box",
      minHeight: "1lh",
      padding: "0 22px",
      whiteSpace: "pre",
    });
  });

  it("keeps every wrapper between the content slot and the grid shrinkable", () => {
    expect(DIFF_BODY_STYLE.width).toBe("100%");
    expect(DIFF_BODY_STYLE.minWidth).toBe(0);
    expect(DIFF_SECTION_STYLE.width).toBe("100%");
    expect(DIFF_SECTION_STYLE.minWidth).toBe(0);
  });
});

describe("card header scale (#348)", () => {
  it("draws the host dot between the title and the chip", () => {
    expect(HEADER_DOT_STYLE).toMatchObject({
      flex: "none",
      width: "2px",
      height: "2px",
      borderRadius: "1px",
      margin: "0 8px",
      background: "var(--dsw-alias-label-caption)",
    });
  });

  it("lets the header chip fill and the section chip shrink to its content", () => {
    expect(HEADER_PATH_CHIP_STYLE.flex).toBe("1 1 auto");
    expect(HEADER_PATH_CHIP_STYLE.minWidth).toBe(0);
    expect(SECTION_PATH_CHIP_STYLE.flex).toBe("0 1 auto");
    expect(SECTION_PATH_CHIP_STYLE.minWidth).toBe(0);
  });

  it("ellipsizes the directory and never shrinks the filename", () => {
    expect(PATH_CHIP_DIRECTORY_STYLE).toMatchObject({
      flex: "0 1 auto",
      minWidth: 0,
      overflow: "hidden",
      textOverflow: "ellipsis",
      color: "var(--dsw-alias-label-tertiary)",
    });
    expect(PATH_CHIP_FILENAME_STYLE).toMatchObject({
      flex: "none",
      color: "var(--dsw-alias-label-primary)",
    });
  });

  it("puts the path chip on the host secondary type scale", () => {
    expect(PATH_CHIP_STYLE.fontSize).toBe("var(--dsh-content-font-size-secondary, 13px)");
  });

  it("states the totals in the host stat rule, with the var() calc the browser accepts", () => {
    expect(DIFF_STATS_STYLE).toMatchObject({
      marginLeft: "10px",
      fontFamily: "var(--ds-font-family-code)",
      fontSize: "calc(var(--dsh-content-font-size-secondary, 13px) - 2px)",
    });
    expect(String(DIFF_STATS_STYLE.fontSize)).toContain("var(--dsh-content-font-size-secondary");
    expect(String(DIFF_STATS_STYLE.fontSize)).toContain("calc(");
  });
});

describe("hand-rolled text surfaces (#348)", () => {
  it("wraps the refusal text, warning lines and read note in a host font token", () => {
    for (const style of [REFUSAL_TEXT_STYLE, WARNING_LINE_STYLE, READ_NOTE_STYLE]) {
      expect(style.font).toBe("var(--dsw-font-markdown-code-block)");
      expect(style.whiteSpace).toBe("pre-wrap");
      expect(style.overflowWrap).toBe("anywhere");
      expect(style.minWidth).toBe(0);
    }
  });

  it("takes the generic row off the UA font and lets it wrap", () => {
    expect(GENERIC_ROW_STYLE.font).toBe("var(--dsw-font-markdown-code-block)");
    expect(GENERIC_ROW_STYLE.whiteSpace).toBe("pre-wrap");
    expect(GENERIC_ROW_STYLE.overflowWrap).toBe("anywhere");
    expect(GENERIC_ROW_STYLE.minWidth).toBe(0);
  });
});
