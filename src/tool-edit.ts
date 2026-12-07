/**
 * The dsh `edit` tool: hash-anchored literal range edits that shadow the
 * built-in `edit` on the agent's own scope layer. Now the sole mutation tool
 * (batch_edit removed, ADR-0007): payload is { file: string, edits: [{anchor_from,anchor_to,text[,at]},...] }
 * single-file atomic batch; the file is named explicitly, never inferred (#117).
 * @module dsh-better-edit/tool-edit
 */

import { defineTool } from "@deepseek-ai/dsh-tools";
import {
  normalizeRequest as normReq,
  anchorFromSchema,
  anchorToSchema,
  assertEditRequest,
  dryRunSchema,
  textSchema,
  textRefDescription,
  textRefFileDescription,
  textRefModeSchema,
  editAtSchema,
} from "./contract.js";
import { foldEditRootAliases, wrapToolWithRootAliasFold } from "./root-alias-fold.js";
import type { EditPlacement } from "./contract.js";
import { abortIf } from "./utils.js";
import { execute } from "./mutation.js";
import { EDIT_DESCRIPTION } from "./prompts.js";
import { DomainError } from "./domain-errors.js";
import type { FileIO } from "./fs-bridge.js";
import { execCwd, execSessionKey } from "./workspace-context.js";
import type { FsSandboxController, FsEscalationArgs } from "./sandbox.js";
import { withWorkspace } from "./workspace-context.js";
import type { PreparedItem } from "./mutation/engine.js";

/**
 * E_UNKNOWN producer: the edit tool boundary is where raw unexpected errors
 * surface. DomainError members and aborts pass through untouched; anything else
 * becomes a typed E_UNKNOWN with its name + first line.
 */
function wrapUnexpected(error: unknown, signal: AbortSignal | undefined): never {
  if (error instanceof DomainError) throw error;
  if (signal?.aborted) throw error;
  if (error instanceof Error && error.message === "Operation aborted") throw error;
  const errorName = error instanceof Error ? error.name : typeof error;
  const message = error instanceof Error ? error.message : String(error);
  throw new DomainError("E_UNKNOWN", { errorName, message });
}

export function buildEditTool(io: FileIO, sandbox: FsSandboxController) {
  const def = defineTool({
    name: "edit",
    description: EDIT_DESCRIPTION,
    parameters: {
      file: {
        oneOf: [
          { type: "string", description: "Text file to edit (a file, never a directory)" },
          { type: "null" },
        ],
        required: true,
      },
      edits: {
        type: "array",
        required: true,
        description:
          "Ordered list of edit items — one edit per item, single-file atomic; each item is a named object { anchor_from, anchor_to, text | text_ref, at? } with exactly one payload, legacy tuples still fold pre-validation",
        items: {
          oneOf: [
            {
              type: "object",
              additionalProperties: false,
              properties: {
                anchor_from: { type: "string", required: true },
                anchor_to: { type: "string", required: true },
                text: { ...textSchema },
                text_ref: {
                  type: "object",
                  additionalProperties: false,
                  description: textRefDescription,
                  properties: {
                    anchor_from: { ...anchorFromSchema, required: true },
                    anchor_to: { ...anchorToSchema, required: true },
                    file: { type: "string", description: textRefFileDescription },
                    mode: { ...textRefModeSchema, required: true },
                  },
                },
                at: editAtSchema,
              },
            },
            { type: "array", items: { type: "string" } },
          ],
        },
      },
      mode: {
        type: "string",
        enum: ["general", "literal"],
        description:
          'How to treat bytes reproducing served rows: "general" refuses them, "literal" declares them as intended file content',
      },
      dry_run: dryRunSchema,
      allow_encoding_migration: {
        type: "string",
        enum: ["refuse", "utf8", "utf8bom"],
        description:
          'Per-call encoding-migration consent: "refuse" never converts this file, "utf8" / "utf8bom" convert it to UTF-8 without / with a BOM on this write (omit it to let the config decide)',
      },
      ...(sandbox.escalationModes.length > 0 ? sandbox.schemaFields() : {}),
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          text: { type: "string", required: true },
          presentation: {
            type: "object",
            required: true,
            additionalProperties: false,
            properties: {
              diffs: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    path: { type: "string", required: true },
                    absolutePath: { type: "string", required: true },
                    oldText: {
                      oneOf: [{ type: "string" }, { type: "null" }],
                      required: true,
                    },
                    newText: { type: "string", required: true },
                    rows: {
                      type: "array",
                      required: true,
                      items: {
                        type: "object",
                        additionalProperties: false,
                        properties: {
                          marker: { type: "string", required: true },
                          anchor: { type: "string" },
                          text: { type: "string", required: true },
                        },
                      },
                    },
                    added: { type: "integer", required: true },
                    removed: { type: "integer", required: true },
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
                  dryRun: { type: "boolean", required: true },
                  warnings: {
                    type: "object",
                    required: true,
                    additionalProperties: false,
                    properties: {
                      count: { type: "integer", required: true },
                      codes: {
                        type: "array",
                        required: true,
                        items: { type: "string" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: "text", text: value.text }],
      presentationMeta: (_args, value) => value.presentation,
    },
    async execute(args, exec) {
      return withWorkspace(execCwd(exec), async () => {
        try {
          const cwd = execCwd(exec);
          const sessionKey = execSessionKey(exec);
          const signal = exec.signal;

          const canonical = normReq(args);
          assertEditRequest(canonical);
          const req = canonical;
          const resolvedFile = req.file;
          const dryRun = req.dry_run === true;
          const sandboxPolicy = dryRun
            ? undefined
            : await sandbox.resolvePolicy(
                "edit",
                // SAFETY: `resolvePolicy` reads only sandbox_permissions/justification;
                { file: resolvedFile, edits: req.edits } as unknown as FsEscalationArgs,
                exec,
              );

          abortIf(signal);
          const items: (PreparedItem & { at?: EditPlacement })[] = [];
          for (let index = 0; index < req.edits.length; index++) {
            const e = req.edits[index]!;
            if (e.text_ref !== undefined) {
              const ref = e.text_ref;
              items.push({
                index,
                file: resolvedFile,
                absolutePath: await io.resolve(resolvedFile, cwd, signal),
                anchor_from: e.anchor_from,
                anchor_to: e.anchor_to,
                replace_with: "",
                textRef: {
                  anchor_from: ref.anchor_from,
                  anchor_to: ref.anchor_to,
                  mode: ref.mode,
                  ...(ref.file === undefined ? {} : { file: ref.file }),
                },
                ...(ref.file === undefined
                  ? {}
                  : { textRefAbsolutePath: await io.resolve(ref.file, cwd, signal) }),
                ...(e.at !== undefined ? { at: e.at } : {}),
                ...(req.mode !== undefined ? { mode: req.mode } : {}),
              });
            } else {
              items.push({
                index,
                file: resolvedFile,
                absolutePath: await io.resolve(resolvedFile, cwd, signal),
                anchor_from: e.anchor_from,
                anchor_to: e.anchor_to,
                replace_with: e.text ?? "",
                ...(e.at !== undefined ? { at: e.at } : {}),
                ...(req.mode !== undefined ? { mode: req.mode } : {}),
              });
            }
          }

          return execute({
            io,
            items,
            sessionKey,
            signal,
            exec,
            sandbox,
            sandboxPolicy,
            dryRun,
            ...(req.allow_encoding_migration === undefined
              ? {}
              : { allowEncodingMigration: req.allow_encoding_migration }),
          });
        } catch (error: unknown) {
          throw wrapUnexpected(error, exec.signal);
        }
      });
    },
  });
  return wrapToolWithRootAliasFold(def, foldEditRootAliases);
}
