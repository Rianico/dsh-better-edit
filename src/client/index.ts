/**
 * Browser half of dsh-better-edit: registers the `edit` toolview so T1's persisted metadata
 * renders the host DiffBlock on live and cold-replay paths. The host supplies React and the
 * UI primitives; this bundle externalizes both.
 */
import { createElement, type ReactElement } from "react";
import { DiffBlock, diffTotals } from "@deepseek-ai/dsh-client-ui-primitives";
import { EDIT_DIFF_LABELS, EDIT_TOOLVIEW_REGISTRATION, editCardModel } from "./toolview.js";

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

function genericRow(props: ToolviewProps): ReactElement {
  const text = contentText(props.block);
  return createElement(
    "div",
    { className: "dsh-better-edit-toolview" },
    text === "" ? createElement("span", null, "edit") : createElement("pre", null, text),
  );
}

function EditToolview(props: ToolviewProps): ReactElement {
  if (props.phase === "result" && isRecord(props.block) && props.block.isError !== true) {
    const model = editCardModel(props.block.meta);
    if (model !== undefined) {
      const totals = diffTotals(model.diffs);
      return createElement(
        "div",
        { className: "dsh-better-edit-diff" },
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
  return genericRow(props);
}

export function apply(ctx: ToolviewContext): () => void {
  const dispose = ctx.slots.inject(EDIT_TOOLVIEW_REGISTRATION.name, () =>
    ctx.slots.register(EDIT_TOOLVIEW_REGISTRATION, EditToolview),
  );
  return () => dispose();
}
