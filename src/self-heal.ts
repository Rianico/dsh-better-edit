/**
 * Self-healing watcher for hash-anchored tools.
 * Restores the definitions the install kept after an external preset takeover.
 * A heal runs inside the `tools/change` turn that noticed it, coalesces nested
 * events, and backs off exponentially instead of ever disabling itself. The
 * heal set is the kept set: a tool the preset policy declined has no definition
 * to restore, so a change can never resurrect it (Rianico/dsh-better-edit#110).
 * See Rianico/dsh-better-edit#43.
 * @module dsh-better-edit/self-heal
 */

import {
  getAgentScopedToolLayer,
  reclaimToolEntry,
  replaceHostTool,
  scopedDefinition,
  type ScopedToolDefinition,
} from "./reclaim.js";

/** Which definition currently answers a watched name. */
type ActiveToolState = "plugin" | "builtin" | "unregistered";

export interface SelfHealOptions {
  // HACK: Cordis Context.get is service-specific and returns an untyped service instance — narrow immediately at use site to the tools service shape
  agentId: string;
  rootCtx: {
    logger: { warn(msg: string): void; error(msg: string): void };
    get(service: string): any;
  };
  agent: unknown;
  agentCtx: {
    tools: { register(def: unknown): () => void };
    on(event: string, handler: () => void): () => void;
  };
  toolsSvc: unknown;
  /** Omitted when the install could not claim `read`; an absent definition is never healed. */
  hashReadDef?: unknown;
  /** Omitted when the preset gate declined the hashline `edit`. */
  hashEditDef?: unknown;
  /** ADR-0015 shadow def; when present the watcher also heals `str_replace_editor`. */
  hashStrReplaceDef?: unknown;
  /** `undo_last_edit`; follows `edit` and is watched for the same takeover. */
  hashUndoDef?: unknown;
  /** First backoff step; doubles after each heal up to {@link maxBackoffMs}. */
  healMinIntervalMs?: number;
  maxBackoffMs?: number;
  /** Time since the last heal attempt before the backoff resets. */
  stableWindowMs?: number;
  /** Clock seam for the backoff pins. */
  now?: () => number;
  /** One-shot retry seam; defaults to `setTimeout`/`clearTimeout`. */
  scheduleRetry?: (delayMs: number, run: () => void) => () => void;
}

/** One registered tool definition as the layer retains it; identity is the only test. */
type RegisteredDefinition = ScopedToolDefinition;

interface WatchedTool {
  name: string;
  label: string;
  def: RegisteredDefinition;
}

function defaultSchedule(delayMs: number, run: () => void): () => void {
  const timer = setTimeout(run, delayMs);
  (timer as { unref?: () => void }).unref?.();
  return () => clearTimeout(timer);
}

/** One final-state line per transition, so an observer is told what is active. */
function stateLine(
  agentId: string,
  tool: string,
  active: ActiveToolState,
  backoffMs: number,
  retryInMs: number,
  gap: boolean,
): string {
  const state = {
    agent: agentId,
    tool,
    active,
    backoffMs,
    ...(gap ? { retryInMs } : {}),
    gap,
  };
  return `dsh-better-edit: tool state ${JSON.stringify(state)} \u2014 see Rianico/dsh-better-edit#43`;
}

export function createSelfHealWatcher(options: SelfHealOptions): () => void {
  const {
    agentId,
    rootCtx,
    agent,
    agentCtx,
    toolsSvc,
    hashReadDef,
    hashEditDef,
    hashStrReplaceDef,
    hashUndoDef,
    healMinIntervalMs = 1000,
    maxBackoffMs = 60_000,
    stableWindowMs = 30_000,
    now: readClock,
    scheduleRetry = defaultSchedule,
  } = options;

  const watched: WatchedTool[] = [
    { name: "edit", label: "hash-anchored edit", def: hashEditDef },
    { name: "str_replace_editor", label: "governed str_replace_editor", def: hashStrReplaceDef },
    { name: "undo_last_edit", label: "hash-anchored undo", def: hashUndoDef },
    { name: "read", label: "hash-anchored read", def: hashReadDef },
  ].filter((entry): entry is WatchedTool => entry.def !== undefined);

  const baseBackoffMs = Math.max(0, healMinIntervalMs);
  const clock = readClock ?? (() => Date.now());
  let backoffMs = baseBackoffMs;
  let nextAttemptAt = 0;
  let scheduledMs = 0;
  let lastHealAt = Number.NEGATIVE_INFINITY;
  let cancelRetry: (() => void) | undefined;
  let healing = false;
  let stopped = false;

  const warn = (message: string): void => {
    try {
      rootCtx.logger.warn(message);
    } catch {
      // HACK: a logger that throws must not fail the registry turn this runs in
    }
  };

  const formatFailMsg = (error: unknown): string =>
    `dsh-better-edit: self-heal failed for agent ${agentId}: ${error instanceof Error ? error.message : String(error)} \u2014 see Rianico/dsh-better-edit#43`;

  const currentFor = (name: string): RegisteredDefinition | undefined => {
    const layer = getAgentScopedToolLayer(toolsSvc, agent, agentCtx);
    const scoped = scopedDefinition(layer, name);
    if (scoped !== undefined) return scoped;
    const registry = toolsSvc as
      | { get?: (toolName: string, scope?: unknown) => unknown }
      | undefined;
    return registry?.get?.(name, agent) as RegisteredDefinition | undefined;
  };

  const activeFor = (tool: WatchedTool): ActiveToolState => {
    const current = currentFor(tool.name);
    if (current === tool.def) return "plugin";
    return current === undefined ? "unregistered" : "builtin";
  };

  const report = (tool: WatchedTool, retry?: { scheduledMs: number; retryInMs: number }): void => {
    const active = activeFor(tool);
    if (retry) {
      warn(stateLine(agentId, tool.name, active, retry.scheduledMs, retry.retryInMs, true));
      return;
    }
    warn(stateLine(agentId, tool.name, active, backoffMs, 0, false));
  };

  const clearRetry = (): void => {
    if (cancelRetry === undefined) return;
    const cancel = cancelRetry;
    cancelRetry = undefined;
    try {
      cancel();
    } catch {
      // HACK: a scheduler that throws on cancel must not fail the registry turn
    }
  };

  const armRetry = (delayMs: number): void => {
    if (stopped || cancelRetry !== undefined || delayMs <= 0) return;
    const delay = Math.ceil(delayMs);
    cancelRetry = scheduleRetry(delay, () => {
      cancelRetry = undefined;
      examine();
    });
  };

  const healTool = (tool: WatchedTool): void => {
    if (currentFor(tool.name) === tool.def) {
      report(tool);
      return;
    }
    if (replaceHostTool(toolsSvc, tool.def, agent) && currentFor(tool.name) === tool.def) {
      report(tool);
      return;
    }
    const layer = getAgentScopedToolLayer(toolsSvc, agent, agentCtx);
    const previous = layer?.get?.(tool.name) ?? layer?.data?.get(tool.name);
    if (layer !== undefined) reclaimToolEntry(layer, tool.name);
    try {
      agentCtx.tools.register(tool.def);
      report(tool);
    } catch (error) {
      if (currentFor(tool.name) === undefined && previous !== undefined && layer?.data) {
        try {
          layer.data.set(tool.name, previous);
        } catch {
          // HACK: the previous definition is already gone; the final-state line reports it
        }
      }
      warn(formatFailMsg(error));
      report(tool);
    }
  };

  const examine = (): void => {
    try {
      if (stopped || healing) return;

      const now = clock();
      if (now - lastHealAt >= stableWindowMs) {
        backoffMs = baseBackoffMs;
        nextAttemptAt = 0;
        scheduledMs = 0;
        clearRetry();
      }

      const missing = watched.filter((tool) => currentFor(tool.name) !== tool.def);
      if (missing.length === 0) return;

      if (now < nextAttemptAt) {
        const retryInMs = nextAttemptAt - now;
        for (const tool of missing) report(tool, { scheduledMs, retryInMs });
        armRetry(retryInMs);
        return;
      }

      healing = true;
      try {
        lastHealAt = now;
        for (const tool of missing) healTool(tool);
      } finally {
        healing = false;
      }

      nextAttemptAt = now + backoffMs;
      scheduledMs = backoffMs;
      backoffMs = Math.min(backoffMs * 2, maxBackoffMs);

      clearRetry();
      const stillMissing = watched.some((tool) => currentFor(tool.name) !== tool.def);
      if (stillMissing) armRetry(nextAttemptAt - clock());
    } catch (error) {
      healing = false;
      warn(formatFailMsg(error));
    }
  };

  const stopListening = agentCtx.on("tools/change", examine);
  return () => {
    stopped = true;
    clearRetry();
    stopListening();
  };
}
