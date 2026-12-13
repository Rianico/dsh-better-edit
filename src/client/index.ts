/**
 * Browser half of dsh-better-edit: registers the `edit` and `read` toolviews so T1's persisted
 * metadata renders the composed edit row (`DisclosureRow` + the server's anchored rows) and the
 * host `ReadBlock` on live and cold-replay paths. The host supplies React and the UI primitives;
 * this bundle externalizes both. The edit card re-renders the rows the server sent and never
 * diffs anything, so its line clamp is a slice, not a diff computation. A `[E_*]` refusal draws
 * the same row with the tool's own code and text; only a codeless error takes the generic row.
 * Style objects live in the DOM-free `card-style.ts`; this module only assembles elements.
 */
import { Fragment, createElement, useState, type CSSProperties, type ReactElement } from "react";
import {
  DisclosureRow,
  IconEditOutlineRegular,
  ReadBlock,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { EditRow } from "../presentation-meta.js";
import {
  ADDED_BACKGROUND,
  ADDED_COLOR,
  BODY_WRAPPER_STYLE,
  CHIP_STYLE,
  DIFF_BODY_STYLE,
  DIFF_LINE_STYLE,
  DIFF_NOTICE_STYLE,
  DIFF_SECTION_STYLE,
  DIFF_STATS_STYLE,
  DRY_RUN_FRAME_STYLE,
  ERROR_CHIP_STYLE,
  GENERIC_ROW_STYLE,
  HEAD_STRIP_STYLE,
  HEADER_DOT_STYLE,
  HEADER_PATH_CHIP_STYLE,
  NOTICE_STYLE,
  PATH_CHIP_DIRECTORY_STYLE,
  PATH_CHIP_FILENAME_STYLE,
  PATH_TOOLTIP_MAX_WIDTH,
  READ_NOTE_STYLE,
  REFUSAL_TEXT_STYLE,
  REMOVED_BACKGROUND,
  REMOVED_COLOR,
  SECTION_HEADER_DIVIDER_STYLE,
  SECTION_HEADER_STYLE,
  SECTION_PATH_CHIP_STYLE,
  SUMMARY_CHIP_STYLE,
  TRAILING_TEXT_STYLE,
  WARNING_LINE_STYLE,
} from "./card-style.js";
import {
  chipPathParts,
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

const CHIP_TOOLTIP = {
  side: "top",
  portal: true,
  delayMs: 400,
  focusDelayMs: 0,
  maxWidth: PATH_TOOLTIP_MAX_WIDTH,
} as const;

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
    text === ""
      ? createElement("span", null, emptyLabel)
      : createElement("pre", { style: GENERIC_ROW_STYLE }, text),
  );
}

function warningChipLabel(count: number): string {
  return count === 1 ? "1 warning" : `${count} warnings`;
}

function stateChip(
  label: string,
  key: string,
  style: CSSProperties,
  tooltip?: string,
): ReactElement {
  const chip = createElement(
    "span",
    tooltip === undefined
      ? { key, className: "dsh-better-edit-state-chip", style }
      : { key, className: "dsh-better-edit-state-chip", style, tabIndex: 0 },
    label,
  );
  if (tooltip === undefined) return chip;
  return createElement(Tooltip, { key, ...CHIP_TOOLTIP, label: tooltip, children: chip });
}

/**
 * The path chip: a folded directory/name pair anchored by the host `Tooltip`, whose label is the
 * full persisted path. The host path atom is not used because it hard-wires the text it draws as
 * `title`, so folding the drawn text would fold the tooltip too. The chip is a tab stop, because
 * the tooltip's focus trigger needs a focusable anchor and `aria-describedby` is how the full path
 * reaches assistive technology.
 */
function pathChip(
  path: string,
  displayPath: string,
  style: CSSProperties,
  key: string,
): ReactElement {
  const parts = chipPathParts(displayPath);
  const chip = createElement(
    "span",
    { className: "dsh-better-edit-path-chip", style, tabIndex: 0 },
    parts.directory === ""
      ? null
      : createElement(
          "span",
          { className: "dsh-better-edit-path-dir", style: PATH_CHIP_DIRECTORY_STYLE },
          parts.directory,
        ),
    createElement(
      "span",
      { className: "dsh-better-edit-path-name", style: PATH_CHIP_FILENAME_STYLE },
      parts.filename,
    ),
  );
  return createElement(Tooltip, { key, ...CHIP_TOOLTIP, label: path, children: chip });
}

/**
 * The collapsed header: the path (or file count), the dry-run chip, the totals in the tense the
 * run earned, and the warning count whose codes are the chip's tooltip label. The dot separator
 * sits between the title and the chip only; the totals are the chip's trailing stat.
 */
function summaryContent(model: EditCardModel): ReactElement {
  const { summary, dryRun, warnings } = model;
  const parts: ReactElement[] = [];
  if (summary.path !== undefined && summary.displayPath !== undefined) {
    parts.push(createElement("span", { key: "dot", style: HEADER_DOT_STYLE }));
    parts.push(pathChip(summary.path, summary.displayPath, HEADER_PATH_CHIP_STYLE, "path"));
  } else {
    parts.push(createElement("span", { key: "files" }, `${summary.fileCount} files`));
  }
  if (dryRun) parts.push(stateChip("dry run", "dry-run", SUMMARY_CHIP_STYLE));
  if (summary.added !== undefined && summary.removed !== undefined) {
    parts.push(
      createElement(
        "span",
        { key: "totals", className: "dsh-better-edit-diff-totals", style: DIFF_STATS_STYLE },
        totalsLabel(summary.added, summary.removed, dryRun),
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
    { key, className: "dsh-better-edit-diff-notice", style: DIFF_NOTICE_STYLE },
    text,
  );
}

function rowLine(row: EditRow, key: string): ReactElement {
  if (row.marker === "fold" || row.marker === "sub") return noticeLine(row.text, key);
  const markerColor =
    row.marker === "+" ? ADDED_COLOR : row.marker === "-" ? REMOVED_COLOR : undefined;
  const background =
    row.marker === "+" ? ADDED_BACKGROUND : row.marker === "-" ? REMOVED_BACKGROUND : undefined;
  return createElement(
    "div",
    {
      key,
      className: "dsh-better-edit-diff-row",
      style: background === undefined ? DIFF_LINE_STYLE : { ...DIFF_LINE_STYLE, background },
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
    pathChip(section.path, section.displayPath, SECTION_PATH_CHIP_STYLE, "path"),
    createElement(
      "span",
      { className: "dsh-better-edit-diff-totals", style: DIFF_STATS_STYLE },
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
 * The expanded body: the dry-run head strip and the `[W_*]` lines the tool emitted, then one grid
 * item per file inside the card's one horizontal scroll port. Only a dry run frames the body.
 */
function editCardBody(model: EditCardModel, warnings: readonly string[]): ReactElement {
  const chrome: ReactElement[] = [];
  if (model.dryRun) {
    chrome.push(
      createElement(
        "div",
        { key: "dry-run", className: "dsh-better-edit-dry-run", style: HEAD_STRIP_STYLE },
        stateChip("dry run", "dry-run-chip", CHIP_STYLE),
      ),
    );
  }
  if (warnings.length > 0) {
    chrome.push(
      createElement(
        "div",
        { key: "warnings", className: "dsh-better-edit-warnings" },
        warnings.map((line, index) =>
          createElement("div", { key: `warning-${index}`, style: WARNING_LINE_STYLE }, line),
        ),
      ),
    );
  }
  const sections: ReactElement[] = [];
  for (const [index, section] of model.sections.entries()) {
    const keyPrefix = `section-${index}`;
    const sectionChildren: ReactElement[] = section.showHeader
      ? [sectionHeader(section, model.dryRun, index > 0, `${keyPrefix}-header`)]
      : [];
    sectionChildren.push(...sectionRows(section, model.maxLines, keyPrefix));
    sections.push(
      createElement(
        "div",
        { key: keyPrefix, className: "dsh-better-edit-diff-section", style: DIFF_SECTION_STYLE },
        sectionChildren,
      ),
    );
  }
  return createElement(
    "div",
    {
      className: "dsh-better-edit-body",
      style: model.dryRun ? { ...BODY_WRAPPER_STYLE, ...DRY_RUN_FRAME_STYLE } : BODY_WRAPPER_STYLE,
    },
    chrome,
    createElement(
      "div",
      { className: "dsh-better-edit-diff-body", style: DIFF_BODY_STYLE },
      sections,
    ),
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
