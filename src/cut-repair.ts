/**
 * Cut repair — converge orphaned cut intents on the next live apply.
 *
 * A crash between the ordered commit's renames leaves the target at POST, the source at PRE,
 * and one `cut_intent` row open. Repair compares each member's disk bytes against the row's
 * canonical images (PRE is `bom` + `ending` + `content`; POST is `bom` + effective ending +
 * `resultContent`; there is no downstream `raw_pre`) and converges without losing bytes:
 * a landed target completes the cut, an unlanded target restores both members, an all-POST
 * transaction drops its stale intent, and anything unrecognised keeps the intent untouched.
 * @module dsh-better-edit/cut-repair
 */

import { format } from "node:util";
import type { ToolExecution } from "@deepseek-ai/dsh-tools";
import type { SandboxExecutionPolicy } from "@deepseek-ai/dsh-sandbox";
import type { FsSandboxController } from "./sandbox.js";
import { restoreEndings, stripBOM, type LineEnding } from "./edit-diff.js";
import type { FileIO } from "./fs-bridge.js";
import { loadHashStore, type CutTransactionMember } from "./hash-store.js";
import { emitPluginNotice } from "./notice-channel.js";

type MemberState = "pre" | "post" | "other";

/**
 * The live-apply inputs repair needs to converge orphaned intents: the same IO and sandbox
 * the commit path writes through, so a repaired member lands exactly as a committed one would.
 */
export interface CutRepairOptions {
  io: FileIO;
  exec: ToolExecution;
  sandbox: FsSandboxController;
  sandboxPolicy: SandboxExecutionPolicy | undefined;
  signal?: AbortSignal;
}

function isEnding(value: string): value is LineEnding {
  return value === "\n" || value === "\r\n" || value === "\r";
}

function preImage(row: CutTransactionMember): { text: string; ending: LineEnding } | undefined {
  if (!isEnding(row.ending)) return undefined;
  return { text: row.bom + restoreEndings(row.content, row.ending), ending: row.ending };
}
function postImage(row: CutTransactionMember): { text: string; ending: LineEnding } | undefined {
  const ending = row.effectiveEnding ?? row.ending;
  if (!isEnding(ending)) return undefined;
  return { text: row.bom + restoreEndings(row.resultContent, ending), ending };
}

async function stateOf(
  io: FileIO,
  row: CutTransactionMember,
  signal?: AbortSignal,
): Promise<MemberState> {
  let current: string;
  try {
    current = await io.readText(row.path, signal);
  } catch {
    signal?.throwIfAborted();
    return "other";
  }
  const post = postImage(row);
  if (post !== undefined && current === post.text) return "post";
  if (
    post !== undefined &&
    typeof row.migratedFrom === "string" &&
    typeof row.migratedFromBOM === "number" &&
    stripBOM(current).text === restoreEndings(row.resultContent, post.ending)
  )
    return "post";
  const pre = preImage(row);
  if (pre !== undefined && current === pre.text) return "pre";
  return "other";
}

async function writeMember(
  opts: CutRepairOptions,
  row: CutTransactionMember,
  text: string,
  ending: LineEnding,
): Promise<void> {
  await opts.io.writeText(row.path, text, opts.signal, opts.exec, opts.sandboxPolicy, undefined, {
    lineEnding: ending,
  });
}

async function repairOne(
  opts: CutRepairOptions,
  txnId: string,
  targetPath: string,
  direction: string | null,
): Promise<void> {
  if (direction !== null && direction !== "revert") return;
  const store = await loadHashStore();
  const rows = store.getUndoTransaction(txnId);
  if (rows.length === 0) {
    store.deleteCutIntent(txnId);
    return;
  }
  const states = new Map<string, MemberState>();
  for (const row of rows) states.set(row.path, await stateOf(opts.io, row, opts.signal));
  for (const state of states.values()) {
    if (state === "other") return;
  }
  if (direction === "revert") {
    const pending = rows.filter((row) => states.get(row.path) === "post");
    if (pending.length === 0) {
      store.deleteUndoTransactionRows(txnId);
      store.deleteCutIntent(txnId);
      return;
    }
    for (const row of pending) {
      if ((await stateOf(opts.io, row, opts.signal)) !== "post") return;
    }
    for (const row of pending) {
      const pre = preImage(row);
      if (pre === undefined) return;
      await writeMember(opts, row, pre.text, pre.ending);
    }
    store.deleteUndoTransactionRows(txnId);
    store.deleteCutIntent(txnId);
    return;
  }
  const target = rows.find((row) => row.path === targetPath);
  if (target === undefined) {
    store.deleteCutIntent(txnId);
    return;
  }
  if (states.get(target.path) === "post") {
    const pending = rows.filter((row) => states.get(row.path) === "pre");
    if (pending.length === 0) {
      store.deleteCutIntent(txnId);
      return;
    }
    for (const row of pending) {
      if ((await stateOf(opts.io, row, opts.signal)) !== "pre") return;
    }
    for (const row of pending) {
      const post = postImage(row);
      if (post === undefined) return;
      await writeMember(opts, row, post.text, post.ending);
    }
    store.deleteCutIntent(txnId);
    return;
  }
  const landed = rows.filter((row) => states.get(row.path) === "post");
  if (landed.length === 0) {
    store.deleteUndoTransactionRows(txnId);
    store.deleteCutIntent(txnId);
    return;
  }
  for (const row of landed) {
    if ((await stateOf(opts.io, row, opts.signal)) !== "post") return;
  }
  for (const row of landed) {
    const pre = preImage(row);
    if (pre === undefined) return;
    await writeMember(opts, row, pre.text, pre.ending);
  }
  store.deleteCutIntent(txnId);
}

/**
 * Converge every orphaned cut intent left by a crash between renames. Runs at the head of
 * every live apply and never during preview: a preview writes nothing, so it must repair
 * nothing. A per-intent failure keeps that intent and never fails the apply it precedes.
 */
export async function repairCutIntents(opts: CutRepairOptions): Promise<void> {
  let intents: Array<{ txnId: string; targetPath: string; direction: string | null }>;
  try {
    intents = (await loadHashStore()).listCutIntents();
  } catch (error) {
    emitPluginNotice(format("Failed to list cut intents before repair:", error));
    return;
  }
  for (const intent of intents) {
    try {
      await repairOne(opts, intent.txnId, intent.targetPath, intent.direction);
    } catch (error) {
      opts.signal?.throwIfAborted();
      emitPluginNotice(format(`Failed to repair cut intent ${intent.txnId}; keeping it:`, error));
    }
  }
}
