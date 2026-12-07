/**
 * Boundary alias fold: rewrites the documented root-target spellings before the
 * host's argument gate, so the canonical key can be `required` without breaking
 * legacy callers. Folds copy (args may be frozen) and pass non-records through;
 * they run inside `execute` only, so projections receive raw args. Order is
 * attach -> fold -> host validate -> body.
 * @module dsh-better-edit/root-alias-fold
 * Ref: docs/adr/0063-wire-root-requiredness-with-boundary-alias-fold.md
 */

import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import { selectFileSpelling } from "./contract.js";
import { isRec, normalizeFilePath } from "./utils.js";

/** Raw tool arguments at the execution boundary: a record, or whatever malformed value the model sent. */
export type RawToolArgs =
  | Record<string, unknown>
  | readonly unknown[]
  | string
  | number
  | boolean
  | null
  | undefined;

export type RootAliasFold = (args: RawToolArgs) => RawToolArgs;

interface AliasFoldableTool {
  execute: (args: never, exec: ToolRunContext) => Promise<unknown>;
}

export function foldEditRootAliases(input: RawToolArgs): RawToolArgs {
  if (!isRec(input)) return input;
  const selected = selectFileSpelling(input);
  if (!selected.named) return input;
  const folded: Record<string, unknown> = { ...input, file: selected.value };
  delete folded.path;
  delete folded.file_path;
  return folded;
}

export function foldReadRootAliases(input: RawToolArgs): RawToolArgs {
  if (!isRec(input)) return input;
  const folded: Record<string, unknown> = { ...input };
  normalizeFilePath(folded);
  return folded;
}

/**
 * Wraps a tool definition's `execute` in place, so the object identity the self-heal
 * watcher compares against stays the one registered. The fold runs before the
 * `defineTool` argument gate that calls the original body.
 */
export function wrapToolWithRootAliasFold<T extends AliasFoldableTool>(
  def: T,
  fold: RootAliasFold,
): T {
  const original = def.execute.bind(def);
  def.execute = ((args: never, exec: ToolRunContext) =>
    original(fold(args) as never, exec)) as T["execute"];
  return def;
}
