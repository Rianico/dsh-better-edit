/**
 * Browser half of dsh-better-edit: registers the `edit` and `read` toolviews so T1's persisted
 * metadata renders the host DiffBlock/ReadBlock on live and cold-replay paths. The host supplies
 * React and the UI primitives; this bundle externalizes both.
 */
import { createElement, type ReactElement } from "react";
import { DiffBlock, ReadBlock, diffTotals } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  EDIT_DIFF_LABELS,
  EDIT_TOOLVIEW_REGISTRATION,
  READ_BLOCK_LABELS,
  READ_TOOLVIEW_REGISTRATION,
  TOOLVIEW_VIEW_ATTRIBUTE,
  TOOLVIEW_VIEW_MARKERS,
  editCardModel,
  readCardModel,
  resultBlock,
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

function EditToolview(props: ToolviewProps): ReactElement {
  const block = resultBlock(props.phase, props.block);
  if (block !== undefined) {
    const model = editCardModel(block.meta);
    if (model !== undefined) {
      const totals = diffTotals(model.diffs);
      return createElement(
        "div",
        {
          className: "dsh-better-edit-diff",
          [TOOLVIEW_VIEW_ATTRIBUTE]: TOOLVIEW_VIEW_MARKERS.diff,
        },
        createElement(
          "div",
          { className: "dsh-better-edit-diff-totals" },
          `+${totals.added} -${totals.removed}`,
        ),
        createElement(DiffBlock, {
          diffs: model.diffs,
          labels: EDIT_DIFF_LABELS,
          maxLines: model.maxLines,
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
