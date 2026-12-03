/**
 * Browser half of dsh-better-edit: registers the `edit` and `read` toolviews so T1's persisted
 * metadata renders the composed edit row (`DisclosureRow` + the server's anchored rows) and the
 * host `ReadBlock` on live and cold-replay paths. The host supplies React and the UI primitives;
 * this bundle externalizes both. The edit card re-renders the rows the server sent and never
 * diffs anything, so its line clamp is a slice, not a diff computation.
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
  READ_BLOCK_LABELS,
  READ_TOOLVIEW_REGISTRATION,
  TOOLVIEW_VIEW_ATTRIBUTE,
  TOOLVIEW_VIEW_MARKERS,
  editCardModel,
  editCardSlice,
  readCardModel,
  resultBlock,
  type EditCardModel,
  type EditCardSection,
  type EditCardSummary,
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
const ADDED_COLOR = "green";
const REMOVED_COLOR = "red";
const ROW_STYLE: CSSProperties = { fontFamily: "monospace", whiteSpace: "pre" };
const NOTICE_STYLE: CSSProperties = {
  fontFamily: "monospace",
  whiteSpace: "pre",
  fontStyle: "italic",
  opacity: 0.6,
};
const SECTION_HEADER_STYLE: CSSProperties = {
  display: "flex",
  gap: "8px",
  alignItems: "baseline",
  paddingTop: "6px",
};
const SECTION_HEADER_DIVIDER_STYLE: CSSProperties = {
  borderTop: "1px solid rgba(127,127,127,0.4)",
  marginTop: "6px",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function contentText(block: unknown): string {
  if (!isRecord(block) || !Array.isArray(block.content)) return "";
  const parts: string[] = [];
  for (const part of block.content) {
    if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
      parts.push(part.text);
    }
  }
  return parts.join("\n");
}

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

function totalsText(added: number, removed: number): string {
  return `+${added} −${removed}`;
}

function summaryContent(summary: EditCardSummary): ReactElement {
  const head =
    summary.path === undefined
      ? createElement("span", null, `${summary.fileCount} files`)
      : createElement(PathLabel, { path: summary.path });
  if (summary.added === undefined || summary.removed === undefined) {
    return createElement(Fragment, null, head);
  }
  return createElement(
    Fragment,
    null,
    head,
    createElement(
      "span",
      { className: "dsh-better-edit-diff-totals", style: ROW_STYLE },
      ` · ${totalsText(summary.added, summary.removed)}`,
    ),
  );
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
  return createElement(
    "div",
    { key, className: "dsh-better-edit-diff-row", style: ROW_STYLE },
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

function sectionHeader(section: EditCardSection, divided: boolean, key: string): ReactElement {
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
      totalsText(section.added, section.removed),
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

function editCardBody(model: EditCardModel): ReactElement {
  const sections = model.sections.map((section, index) => {
    const keyPrefix = `section-${index}`;
    const children: ReactElement[] = section.showHeader
      ? [sectionHeader(section, index > 0, `${keyPrefix}-header`)]
      : [];
    children.push(...sectionRows(section, model.maxLines, keyPrefix));
    return createElement(
      "div",
      { key: keyPrefix, className: "dsh-better-edit-diff-section" },
      children,
    );
  });
  return createElement("div", { className: "dsh-better-edit-diff-body" }, sections);
}

function EditToolview(props: ToolviewProps): ReactElement {
  const [open, setOpen] = useState<boolean>(EDIT_CARD_DEFAULT_OPEN);
  const block = resultBlock(props.phase, props.block);
  if (block !== undefined) {
    const model = editCardModel(block.meta);
    if (model !== undefined) {
      return createElement(
        "div",
        {
          className: "dsh-better-edit-diff",
          [TOOLVIEW_VIEW_ATTRIBUTE]: TOOLVIEW_VIEW_MARKERS.diff,
        },
        createElement(DisclosureRow, {
          icon: createElement(IconEditOutlineRegular, { size: 14 }),
          title: "Edit",
          open,
          expandable: true,
          expandOnRowClick: true,
          keepContentWhenOpen: true,
          onToggle: () => setOpen((value) => !value),
          collapsedContent: summaryContent(model.summary),
          children: editCardBody(model),
        }),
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
