/**
 * The card's style constants, free of React and DOM imports so vitest can pin them: the host
 * `DiffBlock` body/line geometry, the host `ToolRow` header scale (dot, chip, stats) and the
 * hand-rolled text surfaces' wrap rule. The browser half only assembles elements from these
 * objects; `CSSProperties` is a type-only import, so the module carries no runtime dependency.
 * Every colour and font is a host token; literal pixel geometry mirrors the host modules.
 */
import type { CSSProperties } from "react";

export const MONO_FONT = "var(--dsw-font-markdown-code-block)";
export const CODE_FONT_FAMILY = "var(--ds-font-family-code)";
export const SECONDARY_FONT_SIZE = "var(--dsh-content-font-size-secondary, 13px)";
export const SECONDARY_LINE_HEIGHT = "calc(24px + var(--dsh-content-font-delta, 0px))";
export const DIFF_STAT_FONT_SIZE = "calc(var(--dsh-content-font-size-secondary, 13px) - 2px)";
export const TERTIARY_LABEL = "var(--dsw-alias-label-tertiary)";
export const PRIMARY_LABEL = "var(--dsw-alias-label-primary)";
export const CAPTION_LABEL = "var(--dsw-alias-label-caption)";
export const ADDED_COLOR = "var(--dsw-alias-state-success-primary)";
export const REMOVED_COLOR = "var(--dsw-alias-state-error-primary)";
export const WARN_COLOR = "var(--dsw-alias-state-warn-primary)";
export const ADDED_BACKGROUND = "var(--dsw-alias-code-diff-added)";
export const REMOVED_BACKGROUND = "var(--dsw-alias-code-diff-deleted)";
export const BORDER_L2 = "var(--dsw-alias-border-l2)";

/** The tooltip width cap for a long path; the host's half-viewport default would render a slab. */
export const PATH_TOOLTIP_MAX_WIDTH = 560;

/** The one horizontal scroll port: max-content columns keep a long line's tint on the line. */
export const DIFF_BODY_STYLE: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "minmax(max-content, 1fr)",
  overflowX: "auto",
  padding: "6px 0 20px",
  font: MONO_FONT,
  width: "100%",
  minWidth: 0,
};

/** Every wrapper between the disclosure content slot and the grid must not force an ancestor wide. */
export const BODY_WRAPPER_STYLE: CSSProperties = {
  boxSizing: "border-box",
  width: "100%",
  minWidth: 0,
};

export const DIFF_SECTION_STYLE: CSSProperties = {
  boxSizing: "border-box",
  width: "100%",
  minWidth: 0,
};

export const DIFF_LINE_STYLE: CSSProperties = {
  boxSizing: "border-box",
  minHeight: "1lh",
  padding: "0 22px",
  whiteSpace: "pre",
};

export const DIFF_NOTICE_STYLE: CSSProperties = {
  ...DIFF_LINE_STYLE,
  font: MONO_FONT,
  fontStyle: "italic",
  color: TERTIARY_LABEL,
};

export const WARNING_LINE_STYLE: CSSProperties = {
  minWidth: 0,
  padding: "0 22px",
  font: MONO_FONT,
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
  color: TERTIARY_LABEL,
};

export const REFUSAL_TEXT_STYLE: CSSProperties = {
  minWidth: 0,
  margin: 0,
  font: MONO_FONT,
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
};

export const READ_NOTE_STYLE: CSSProperties = {
  minWidth: 0,
  paddingBottom: "4px",
  font: MONO_FONT,
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
  color: TERTIARY_LABEL,
};

export const GENERIC_ROW_STYLE: CSSProperties = {
  minWidth: 0,
  margin: 0,
  font: MONO_FONT,
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
};

/** The host `ToolRow` dot: it separates the title from the chip, and nothing else. */
export const HEADER_DOT_STYLE: CSSProperties = {
  flex: "none",
  width: "2px",
  height: "2px",
  borderRadius: "1px",
  margin: "0 8px",
  background: CAPTION_LABEL,
};

export const PATH_CHIP_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "baseline",
  minWidth: 0,
  whiteSpace: "nowrap",
  overflow: "hidden",
  fontSize: SECONDARY_FONT_SIZE,
};

export const HEADER_PATH_CHIP_STYLE: CSSProperties = {
  ...PATH_CHIP_STYLE,
  flex: "1 1 auto",
};

export const SECTION_PATH_CHIP_STYLE: CSSProperties = {
  ...PATH_CHIP_STYLE,
  flex: "0 1 auto",
};

export const PATH_CHIP_DIRECTORY_STYLE: CSSProperties = {
  flex: "0 1 auto",
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  color: TERTIARY_LABEL,
};

export const PATH_CHIP_FILENAME_STYLE: CSSProperties = {
  flex: "none",
  color: PRIMARY_LABEL,
};

/** The host `ToolRow.diffStat` rule, shared by the collapsed header and each section header. */
export const DIFF_STATS_STYLE: CSSProperties = {
  flex: "none",
  marginLeft: "10px",
  fontFamily: CODE_FONT_FAMILY,
  fontSize: DIFF_STAT_FONT_SIZE,
  whiteSpace: "nowrap",
};

export const SECTION_HEADER_STYLE: CSSProperties = {
  boxSizing: "border-box",
  display: "flex",
  alignItems: "baseline",
  minWidth: 0,
  paddingTop: "6px",
};

export const SECTION_HEADER_DIVIDER_STYLE: CSSProperties = {
  borderTop: `1px solid ${TERTIARY_LABEL}`,
  marginTop: "6px",
};

export const CHIP_STYLE: CSSProperties = {
  flex: "none",
  border: `1px solid ${BORDER_L2}`,
  borderRadius: "4px",
  padding: "0 4px",
};

export const WARN_CHIP_STYLE: CSSProperties = {
  ...CHIP_STYLE,
  color: WARN_COLOR,
};

export const ERROR_CHIP_STYLE: CSSProperties = {
  ...CHIP_STYLE,
  color: REMOVED_COLOR,
};

export const SUMMARY_CHIP_STYLE: CSSProperties = { ...WARN_CHIP_STYLE, marginLeft: "6px" };

export const HEAD_STRIP_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "baseline",
  padding: "6px 22px 0",
};

export const DRY_RUN_FRAME_STYLE: CSSProperties = {
  border: `1px dashed ${BORDER_L2}`,
  borderRadius: "6px",
  padding: "6px 8px",
};

export const NOTICE_STYLE: CSSProperties = {
  font: MONO_FONT,
  whiteSpace: "pre",
  fontStyle: "italic",
  color: TERTIARY_LABEL,
};

export const TRAILING_TEXT_STYLE: CSSProperties = { marginLeft: "6px" };
