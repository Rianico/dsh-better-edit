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
import { MAX_READ_WINDOWS, READ_MODES } from "./file-view.js";
import { ANCHOR_LEN } from "./hashline/geometry.js";
import { MAX_READ_LINE_BYTES } from "./constants.js";
import { buildReadPresentation, capReadLine, langForPath } from "./presentation-meta.js";

import type { FileIO } from "./fs-bridge.js";
import { renderTextWarning } from "./render-text-warning.js";
import { execCwd, execSessionKey } from "./workspace-context.js";
import { withWorkspace } from "./workspace-context.js";
import { loadConfig } from "./store-config.js";
import { createReadSpanProvider } from "./selection-note/read-provider.js";
import type { SpanProvider } from "./selection-note/provider-contract.js";
import { emitPluginNotice } from "./notice-channel.js";
import type { SelectionNoteOptions } from "./selection-note/selection-range-note.js";

/** What a session injects once: the note provider, and where its faults are reported. */
export interface ReadToolOptions {
  spanProvider?: SpanProvider;
  onProviderFault?: (message: string) => void;
}

/**
 * Register the hash-anchored `read` tool on the calling agent's scope.
 * @param _rootCtx - host context.
 * @param agentCtx - the agent's scoped context (own scope layer).
 * @param io - the filesystem bridge.
 * @param options - the session's note provider and fault sink (absent = prose providers, the notice channel).
 * @returns the exact disposer that unregisters the tool.
 */
export function buildReadTool(io: FileIO, options: ReadToolOptions = {}) {
  const provider = options.spanProvider ?? createReadSpanProvider();
  const reportFault = options.onProviderFault ?? emitPluginNotice;
  let faultLogged = false;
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
        description: `Optional array of up to ${MAX_READ_WINDOWS} windows to read in a single turn; a window is a line range { offset, limit? } (limit defaults to 50) or an anchor-centred range { around_anchor, radius? } (radius defaults to 10) around an anchor this session served for this file; overlapping windows merge into the union of their line ranges (one section per merged run), while disjoint windows keep a section each`,
        items: {
          oneOf: [
            {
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
                  description: "Maximum number of lines to read (defaults to 50)",
                },
              },
            },
            {
              type: "object",
              additionalProperties: false,
              properties: {
                around_anchor: {
                  type: "string",
                  required: true,
                  description: `Bare ${ANCHOR_LEN}-char anchor this session served for this file`,
                },
                radius: {
                  type: "number",
                  description: "Lines before and after the anchor's current line (defaults to 10)",
                },
              },
            },
          ],
        },
      },
      encoding: {
        type: "string",
        description:
          "Text encoding for Reopen with Encoding (e.g. gbk, shift_jis, windows-1251). Case-insensitive.",
      },
      mode: {
        type: "string",
        enum: [...READ_MODES],
        description:
          'Render mode: "served" (default) shows anchored HASH│ rows and records them as served; "verbatim" shows plain text, allocates no anchors and records nothing; "outline" serves one anchored row per symbol declaration line and ignores caller windows',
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
              note: { type: "string" },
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

        const note: SelectionNoteOptions = {
          provider,
          enabled: loadConfig().selectionRange,
        };
        const {
          text,
          absolutePath,
          warning,
          shown,
          totalLines,
          note: cardNote,
          noteFailure,
        } = await readAndServe(io, rawPath, cwd, {
          sessionKey,
          signal,
          offset: canonical.offset,
          limit: canonical.limit,
          windows: canonical.windows,
          mode: canonical.mode,
          encoding: encoding as string | undefined,
          note,
        });
        if (noteFailure !== undefined && !faultLogged) {
          faultLogged = true;
          reportFault(
            `dsh-better-edit: selection-range note provider failed (${noteFailure.source}: ${noteFailure.reason}) for ${rawPath}`,
          );
        }
        await io.emitObserved(absolutePath, exec, signal);

        const lines = shown.map((row) => ({
          number: row.position + 1,
          text: structuredClone(capReadLine(row.text, MAX_READ_LINE_BYTES)),
        }));
        const lang = langForPath(rawPath);
        const presentation = buildReadPresentation({
          label: rawPath,
          lines,
          totalLines,
          ...(lang === undefined ? {} : { lang }),
          ...(cardNote === undefined ? {} : { note: cardNote }),
        });

        return warning ? { text, warning, presentation } : { text, presentation };
      });
    },
  });
  return wrapToolWithRootAliasFold(def, foldReadRootAliases);
}
