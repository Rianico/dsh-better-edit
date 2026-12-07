/**
 * The dsh `read` tool: hash-anchored reads (`HASH│content` rows) that shadow
 * the built-in `read` on the agent's own scope layer. Every shown row is
 * recorded as served, so a later `edit` can verify the model was actually
 * shown the lines it targets.
 * @module dsh-better-edit/tool-read
 */

import { defineTool } from "@deepseek-ai/dsh-tools";
import { normalizeRequest as normReq, assertReadRequest, pathSchema } from "./contract.js";
import { foldReadRootAliases, wrapToolWithRootAliasFold } from "./root-alias-fold.js";

import { readAndServe } from "./read-and-serve.js";
import { READ_DESCRIPTION } from "./prompts.js";
import { normalizeEncoding, SUPPORTED_ENCODINGS_LABEL } from "./encoding.js";
import { DomainError } from "./domain-errors.js";
import { MAX_READ_WINDOWS } from "./file-view.js";
import { MAX_READ_LINE_BYTES } from "./constants.js";
import { buildReadPresentation, capReadLine, langForPath } from "./presentation-meta.js";
import { visLines } from "./utils.js";

import type { FileIO } from "./fs-bridge.js";
import { renderTextWarning } from "./render-text-warning.js";
import { execCwd, execSessionKey } from "./workspace-context.js";
import { withWorkspace } from "./workspace-context.js";

/**
 * Register the hash-anchored `read` tool on the calling agent's scope.
 * @param _rootCtx - host context.
 * @param agentCtx - the agent's scoped context (own scope layer).
 * @param io - the filesystem bridge.
 * @returns the exact disposer that unregisters the tool.
 */
export function buildReadTool(io: FileIO) {
  const def = defineTool({
    name: "read",
    description: READ_DESCRIPTION,
    parameters: {
      path: { ...pathSchema, required: true },
      offset: {
        type: "number",
        description: "Line number to start reading from (1-indexed)",
      },
      limit: {
        type: "number",
        description: "Maximum number of lines to read",
      },
      windows: {
        type: "array",
        description: `Optional array of up to ${MAX_READ_WINDOWS} line windows to read in a single turn; every window's rows are served, so anchors from all of them are usable in one edit; overlapping windows merge into the union of their line ranges (one section per merged run), while disjoint windows keep a section each`,
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            offset: {
              type: "number",
              required: true,
              description: "Line number to start reading from (1-indexed)",
            },
            limit: {
              type: "number",
              required: true,
              description: "Maximum number of lines to read",
            },
          },
        },
      },
      encoding: {
        type: "string",
        description:
          "Text encoding for Reopen with Encoding (e.g. gbk, shift_jis, windows-1251). Case-insensitive.",
      },
    },
    output: {
      schema: {
        type: "object",
        properties: {
          text: { type: "string", required: true },
          warning: { type: "string" },
          presentation: {
            type: "object",
            required: true,
            additionalProperties: false,
            properties: {
              label: { type: "string", required: true },
              totalLines: { type: "integer", required: true },
              lang: { type: "string" },
              lines: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    number: { type: "integer", required: true },
                    text: { type: "string", required: true },
                  },
                },
              },
              presentationMeta: {
                type: "object",
                required: true,
                additionalProperties: false,
                properties: {
                  version: { type: "integer", required: true },
                  kind: { type: "string", required: true },
                },
              },
            },
          },
        },
        additionalProperties: false,
      },
      render: (_args, value) => renderTextWarning(value),
      presentationMeta: (_args, value) => value.presentation,
    },
    async execute(args, exec) {
      return withWorkspace(execCwd(exec), async () => {
        const cwd = execCwd(exec);
        const sessionKey = execSessionKey(exec);
        const signal = exec.signal;

        const encoding = (args as Record<string, unknown>).encoding as string | undefined;
        if (encoding !== undefined) {
          const norm = normalizeEncoding(String(encoding));
          if (!norm)
            throw new DomainError("E_BAD_PAYLOAD", {
              message: `Unknown encoding: ${String(encoding)}. Supported: ${SUPPORTED_ENCODINGS_LABEL}`,
            });
        }
        const canonical = normReq(args);
        assertReadRequest(canonical);
        const rawPath = canonical.path;

        const { text, absolutePath, warning, served, normalized, totalLines } = await readAndServe(
          io,
          rawPath,
          cwd,
          {
            sessionKey,
            signal,
            offset: canonical.offset,
            limit: canonical.limit,
            windows: canonical.windows,
            encoding: encoding as string | undefined,
          },
        );
        await io.emitObserved(absolutePath, exec, signal);

        const fileLines = visLines(normalized);
        const lines = [...served]
          .sort((a, b) => a.position - b.position)
          .filter((row) => row.position < totalLines)
          .map((row) => ({
            number: row.position + 1,
            text: capReadLine(fileLines[row.position] ?? "", MAX_READ_LINE_BYTES),
          }));
        const lang = langForPath(rawPath);
        const presentation = buildReadPresentation({
          label: rawPath,
          lines,
          totalLines,
          ...(lang === undefined ? {} : { lang }),
        });

        return warning ? { text, warning, presentation } : { text, presentation };
      });
    },
  });
  return wrapToolWithRootAliasFold(def, foldReadRootAliases);
}
