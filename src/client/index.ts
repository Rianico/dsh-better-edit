/**
 * Browser half of dsh-better-edit: registers the `edit` and `read` toolviews so T1's persisted
 * metadata renders the composed edit row (`DisclosureRow` + the server's anchored rows) and the
 * host `ReadBlock` on live and cold-replay paths. The host supplies React and the UI primitives;
 * this bundle externalizes both. The edit card re-renders the rows the server sent and never
 * diffs anything, so its line clamp is a slice, not a diff computation. A `[E_*]` refusal draws
 * the same row with the tool's own code and text; only a codeless error takes the generic row.
 */
import { Fragment, createElement, useState, type CSSProperties, type ReactElement } from "react";
import {
  DisclosureRow,
  IconEditOutlineRegular,
  PathLabel,
  ReadBlock,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { EditRow } from "../presentation-meta.js";
import {
  EDIT_CARD_DEFAULT_OPEN,
  EDIT_TOOLVIEW_REGISTRATION,
  REFUSAL_DEFAULT_OPEN,
  READ_BLOCK_LABELS,
  READ_TOOLVIEW_REGISTRATION,
  TOOLVIEW_VIEW_ATTRIBUTE,
  TOOLVIEW_VIEW_MARKERS,
  contentText,
  editCardModel,
  editCardSlice,
  readCardModel,
  refusalModel,
  resultBlock,
  totalsLabel,
  warningLines,
  type EditCardModel,
  type EditCardSection,
  type RefusalModel,
} from "./toolview.js";

export const inject = ["slots"];

interface ToolviewContext {
  slots: {
    inject(name: string, factory: () => unknown): () => void;
    register(
      options: { name: string; key: string; priority?: number },
      component: unknown,
    ): () => void;
  };
}

interface ToolviewProps {
  phase: "preparing" | "start" | "result";
  block: unknown;
}

const GUTTER_SEPARATOR = "│";
const BLANK_ANCHOR = "    ";
const MONO_FONT = "var(--dsw-font-markdown-code-block)";
const TERTIARY_LABEL = "var(--dsw-alias-label-tertiary)";
const ADDED_COLOR = "var(--dsw-alias-state-success-primary)";
const REMOVED_COLOR = "var(--dsw-alias-state-error-primary)";
const ADDED_BACKGROUND = "var(--dsw-alias-code-diff-added)";
const REMOVED_BACKGROUND = "var(--dsw-alias-code-diff-deleted)";
const ROW_STYLE: CSSProperties = { font: MONO_FONT, whiteSpace: "pre" };
const NOTICE_STYLE: CSSProperties = {
  font: MONO_FONT,
  whiteSpace: "pre",
  fontStyle: "italic",
  color: TERTIARY_LABEL,
};
const READ_NOTE_STYLE: CSSProperties = {
  font: MONO_FONT,
  whiteSpace: "pre",
  color: TERTIARY_LABEL,
  paddingBottom: "4px",
};
const SECTION_HEADER_STYLE: CSSProperties = {
  display: "flex",
  gap: "8px",
  alignItems: "baseline",
  paddingTop: "6px",
};
const SECTION_HEADER_DIVIDER_STYLE: CSSProperties = {
  borderTop: `1px solid ${TERTIARY_LABEL}`,
  marginTop: "6px",
};
const CHIP_STYLE: CSSProperties = {
  border: "1px solid var(--dsw-alias-border-l2)",
  borderRadius: "4px",
  padding: "0 4px",
};
const WARN_CHIP_STYLE: CSSProperties = {
  ...CHIP_STYLE,
  color: "var(--dsw-alias-state-warn-primary)",
};
const ERROR_CHIP_STYLE: CSSProperties = {
  ...CHIP_STYLE,
  color: "var(--dsw-alias-state-error-primary)",
};
const SUMMARY_CHIP_STYLE: CSSProperties = { ...WARN_CHIP_STYLE, marginLeft: "6px" };
const HEAD_STRIP_STYLE: CSSProperties = { display: "flex", gap: "6px", alignItems: "baseline" };
const DRY_RUN_FRAME_STYLE: CSSProperties = {
  border: "1px dashed var(--dsw-alias-border-l2)",
  borderRadius: "6px",
  padding: "6px 8px",
};
const WARNING_LINE_STYLE: CSSProperties = {
  font: MONO_FONT,
  whiteSpace: "pre-wrap",
  color: TERTIARY_LABEL,
};
const REFUSAL_TEXT_STYLE: CSSProperties = {
  font: MONO_FONT,
  whiteSpace: "pre-wrap",
  margin: 0,
};
const TRAILING_TEXT_STYLE: CSSProperties = { marginLeft: "6px" };

/**
 * The generic row, drawn both for a non-result phase (`preparing`/`start`) and for a settled result
 * the card model declines (error, empty payload, unknown version), so the `generic` view marker
 * cannot tell those apart: it proves only that the row mounted without a card.
 */
function genericRow(props: ToolviewProps, emptyLabel: "edit" | "read"): ReactElement {
  const text = contentText(props.block);
  return createElement(
    "div",
    {
      className: "dsh-better-edit-toolview",
      [TOOLVIEW_VIEW_ATTRIBUTE]: TOOLVIEW_VIEW_MARKERS.generic,
    },
    text === "" ? createElement("span", null, emptyLabel) : createElement("pre", null, text),
  );
}

function warningChipLabel(count: number): string {
  return count === 1 ? "1 warning" : `${count} warnings`;
}

function stateChip(label: string, key: string, style: CSSProperties, title?: string): ReactElement {
  return createElement(
    "span",
    {
      key,
      className: "dsh-better-edit-state-chip",
      style,
      ...(title === undefined ? {} : { title }),
    },
    label,
  );
}

/**
 * The collapsed header: the path (or file count), the dry-run chip, the totals in the tense the
 * run earned, and the warning count whose codes live in the tooltip rather than in prose.
 */
function summaryContent(model: EditCardModel): ReactElement {
  const { summary, dryRun, warnings } = model;
  const parts: ReactElement[] = [];
  parts.push(
    summary.path === undefined
      ? createElement("span", { key: "files" }, `${summary.fileCount} files`)
      : createElement(PathLabel, { key: "path", path: summary.path }),
  );
  if (dryRun) parts.push(stateChip("dry run", "dry-run", SUMMARY_CHIP_STYLE));
  if (summary.added !== undefined && summary.removed !== undefined) {
    parts.push(
      createElement(
        "span",
        { key: "totals", className: "dsh-better-edit-diff-totals", style: ROW_STYLE },
        ` · ${totalsLabel(summary.added, summary.removed, dryRun)}`,
      ),
    );
  }
  if (warnings.count > 0) {
    parts.push(
      stateChip(
        warningChipLabel(warnings.count),
        "warnings",
        SUMMARY_CHIP_STYLE,
        warnings.codes.join(", "),
      ),
    );
  }
  return createElement(Fragment, null, parts);
}

/** The refusal header: the state, the code the tool emitted, and its own nothing-written phrase. */
function refusalContent(refusal: RefusalModel): ReactElement {
  const parts: ReactElement[] = [
    stateChip("refused", "refused", ERROR_CHIP_STYLE),
    createElement(
      "span",
      { key: "code", className: "dsh-better-edit-refusal-code", style: TRAILING_TEXT_STYLE },
      `[${refusal.code}]`,
    ),
  ];
  if (refusal.nothingWritten) {
    parts.push(
      createElement(
        "span",
        {
          key: "nothing-written",
          className: "dsh-better-edit-refusal-nothing-written",
          style: { ...NOTICE_STYLE, ...TRAILING_TEXT_STYLE },
        },
        "nothing written",
      ),
    );
  }
  return createElement(Fragment, null, parts);
}

function noticeLine(text: string, key: string): ReactElement {
  return createElement(
    "div",
    { key, className: "dsh-better-edit-diff-notice", style: NOTICE_STYLE },
    text,
  );
}

function rowLine(row: EditRow, key: string): ReactElement {
  if (row.marker === "fold") return noticeLine(row.text, key);
  const markerColor =
    row.marker === "+" ? ADDED_COLOR : row.marker === "-" ? REMOVED_COLOR : undefined;
  const background =
    row.marker === "+" ? ADDED_BACKGROUND : row.marker === "-" ? REMOVED_BACKGROUND : undefined;
  return createElement(
    "div",
    {
      key,
      className: "dsh-better-edit-diff-row",
      style: background === undefined ? ROW_STYLE : { ...ROW_STYLE, background },
    },
    createElement(
      "span",
      { style: markerColor === undefined ? undefined : { color: markerColor } },
      row.marker,
    ),
    createElement("span", null, row.anchor ?? BLANK_ANCHOR),
    createElement("span", null, GUTTER_SEPARATOR),
    createElement("span", null, row.text),
  );
}

function sectionHeader(
  section: EditCardSection,
  dryRun: boolean,
  divided: boolean,
  key: string,
): ReactElement {
  return createElement(
    "div",
    {
      key,
      className: "dsh-better-edit-diff-section-header",
      style: divided
        ? { ...SECTION_HEADER_STYLE, ...SECTION_HEADER_DIVIDER_STYLE }
        : SECTION_HEADER_STYLE,
    },
    createElement(PathLabel, { path: section.path }),
    createElement(
      "span",
      { className: "dsh-better-edit-diff-totals", style: ROW_STYLE },
      totalsLabel(section.added, section.removed, dryRun),
    ),
  );
}

function sectionRows(
  section: EditCardSection,
  maxLines: number,
  keyPrefix: string,
): ReactElement[] {
  const clamped = editCardSlice(section.rows, maxLines);
  const lines = clamped.head.map((row, index) => rowLine(row, `${keyPrefix}-head-${index}`));
  if (clamped.fold !== undefined) lines.push(noticeLine(clamped.fold, `${keyPrefix}-fold`));
  clamped.tail.forEach((row, index) => lines.push(rowLine(row, `${keyPrefix}-tail-${index}`)));
  return lines;
}

/**
 * The expanded body: the dry-run head strip and the `[W_*]` lines the tool emitted, then one block
 * per file. Only a dry run frames the body — a landed edit keeps the plain chrome.
 */
function editCardBody(model: EditCardModel, warnings: readonly string[]): ReactElement {
  const children: ReactElement[] = [];
  if (model.dryRun) {
    children.push(
      createElement(
        "div",
        { key: "dry-run", className: "dsh-better-edit-dry-run", style: HEAD_STRIP_STYLE },
        stateChip("dry run", "dry-run-chip", CHIP_STYLE),
      ),
    );
  }
  if (warnings.length > 0) {
    children.push(
      createElement(
        "div",
        { key: "warnings", className: "dsh-better-edit-warnings" },
        warnings.map((line, index) =>
          createElement("div", { key: `warning-${index}`, style: WARNING_LINE_STYLE }, line),
        ),
      ),
    );
  }
  for (const [index, section] of model.sections.entries()) {
    const keyPrefix = `section-${index}`;
    const sectionChildren: ReactElement[] = section.showHeader
      ? [sectionHeader(section, model.dryRun, index > 0, `${keyPrefix}-header`)]
      : [];
    sectionChildren.push(...sectionRows(section, model.maxLines, keyPrefix));
    children.push(
      createElement(
        "div",
        { key: keyPrefix, className: "dsh-better-edit-diff-section" },
        sectionChildren,
      ),
    );
  }
  return createElement(
    "div",
    {
      className: "dsh-better-edit-diff-body",
      style: model.dryRun ? DRY_RUN_FRAME_STYLE : undefined,
    },
    children,
  );
}

/** Both edit branches mount the same row atom, so the refusal row cannot drift from the card row. */
function editDisclosureRow(
  open: boolean,
  onToggle: () => void,
  collapsedContent: ReactElement,
  children: ReactElement,
): ReactElement {
  return createElement(DisclosureRow, {
    icon: createElement(IconEditOutlineRegular, { size: 14 }),
    title: "Edit",
    open,
    expandable: true,
    expandOnRowClick: true,
    keepContentWhenOpen: true,
    onToggle,
    collapsedContent,
    children,
  });
}

function diffRoot(className: string, child: ReactElement): ReactElement {
  return createElement(
    "div",
    { className, [TOOLVIEW_VIEW_ATTRIBUTE]: TOOLVIEW_VIEW_MARKERS.diff },
    child,
  );
}

function EditToolview(props: ToolviewProps): ReactElement {
  const refusal = props.phase === "result" ? refusalModel(props.block) : undefined;
  const [open, setOpen] = useState<boolean>(
    refusal === undefined ? EDIT_CARD_DEFAULT_OPEN : REFUSAL_DEFAULT_OPEN,
  );
  const toggle = () => setOpen((value) => !value);
  if (refusal !== undefined) {
    return diffRoot(
      "dsh-better-edit-refused",
      editDisclosureRow(
        open,
        toggle,
        refusalContent(refusal),
        createElement(
          "pre",
          { className: "dsh-better-edit-refusal-text", style: REFUSAL_TEXT_STYLE },
          refusal.text,
        ),
      ),
    );
  }
  const block = resultBlock(props.phase, props.block);
  if (block !== undefined) {
    const model = editCardModel(block.meta);
    if (model !== undefined) {
      return diffRoot(
        "dsh-better-edit-diff",
        editDisclosureRow(
          open,
          toggle,
          summaryContent(model),
          editCardBody(model, warningLines(contentText(props.block))),
        ),
      );
    }
  }
  return genericRow(props, "edit");
}

function ReadToolview(props: ToolviewProps): ReactElement {
  const block = resultBlock(props.phase, props.block);
  if (block !== undefined) {
    const model = readCardModel(block.meta);
    if (model !== undefined) {
      return createElement(
        "div",
        {
          className: "dsh-better-edit-read",
          [TOOLVIEW_VIEW_ATTRIBUTE]: TOOLVIEW_VIEW_MARKERS.read,
        },
        model.note === undefined
          ? null
          : createElement(
              "div",
              { className: "dsh-better-edit-read-note", style: READ_NOTE_STYLE },
              model.note,
            ),
        createElement(ReadBlock, {
          label: model.label,
          lines: model.lines,
          labels: READ_BLOCK_LABELS,
          totalLines: model.totalLines,
          ...(model.lang === undefined ? {} : { lang: model.lang }),
          maxLines: model.maxLines,
        }),
      );
    }
  }
  return genericRow(props, "read");
}

export function apply(ctx: ToolviewContext): () => void {
  const disposers = [
    ctx.slots.inject(EDIT_TOOLVIEW_REGISTRATION.name, () =>
      ctx.slots.register(EDIT_TOOLVIEW_REGISTRATION, EditToolview),
    ),
    ctx.slots.inject(READ_TOOLVIEW_REGISTRATION.name, () =>
      ctx.slots.register(READ_TOOLVIEW_REGISTRATION, ReadToolview),
    ),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}
