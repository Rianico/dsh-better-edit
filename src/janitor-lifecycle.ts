/**
 * JanitorLifecycle — wires the per-store janitor pass (#390/#391) into dsh
 * agent lifecycle boundaries, off the tool hot path (#392). Steady-state
 * maintenance arms on `agent/status` idle through `Agent.runMaintenance()`
 * (busy throw guarded); shutdown runs from the per-agent effect teardown
 * inside the slot scope, before `detachAgent`, never opening a cold store.
 * A due pass makes the cleanup awaited (pass, then detach) so a
 * promise-returning disposer settles only after both; a throttled/off pass
 * invokes detach synchronously, keeping teardown's synchronous close.
 * Effect-owned listeners re-arm on HMR; the stamp dedupes sweeps.
 * @module dsh-better-edit/janitor-lifecycle
 */
import type { Agent } from "@deepseek-ai/dsh-agent";
import { openDatabaseAtPath, rebuildStoreAtPath } from "./store/index.js";
import { agentStorePaths, withStoreScope } from "./store-lifecycle-slot.js";
import {
  createDbJanitorStoreFace,
  isJanitorDue,
  runJanitorPass,
  type JanitorClock,
  type JanitorDeps,
  type JanitorOutcome,
  type JanitorSettings,
  type JanitorStoreFace,
} from "./store-janitor.js";
import { loadConfig, type StoreConfig } from "./store-config.js";
import { emitPluginNotice, sanitizeNoticeMessage, sanitizeNoticeText } from "./notice-channel.js";

/**
 * The seams lifecycle wiring needs, injectable so ordering, cold-store, and
 * reload behaviour pin against fakes; production defaults bind the slot
 * registry, the live-connection probe, and the config ladder.
 */
export interface JanitorLifecycleDeps {
  /** Store paths one agent token attached to. */
  pathsForAgent(token: string): readonly string[];
  /** The janitor face for an ALREADY open store; `undefined` means cold, never open it here. */
  openFace(storePath: string): JanitorStoreFace | undefined;
  /** The slot in-flight barrier for one path. */
  withScope<T>(storePath: string, fn: () => Promise<T>): Promise<T>;
  /** Resolved janitor settings from the config ladder. */
  settings(): JanitorSettings;
  /** Wall clock for due-ness; the pass stamps with this clock's reading. */
  clock: JanitorClock;
  /** Pass-level seams (deep-check/rebuild/notice) forwarded to the pass. */
  passDeps?: JanitorDeps;
  /** Per-path pass seams, merged over `passDeps`; production binds the path's quarantine/rebuild seam here. */
  passDepsForPath?: (storePath: string) => JanitorDeps;
  /** Channel for a contained lifecycle failure; defaults to the plugin notice channel. */
  reportError?: (message: string) => void;
}

/** The janitor settings a resolved store config carries. */
export function janitorSettingsFromConfig(cfg: StoreConfig): JanitorSettings {
  return {
    janitor: cfg.janitor,
    janitorIntervalMs: cfg.janitorIntervalMs,
    janitorBatchSize: cfg.janitorBatchSize,
    undo_ttl_s: cfg.undo_ttl_s,
  };
}

/** Resolved janitor settings from the live config ladder. */
export function janitorSettings(): JanitorSettings {
  return janitorSettingsFromConfig(loadConfig());
}

function productionDeps(overrides?: Partial<JanitorLifecycleDeps>): JanitorLifecycleDeps {
  return {
    pathsForAgent: agentStorePaths,
    openFace: (storePath) => {
      const db = openDatabaseAtPath(storePath);
      return db === undefined ? undefined : createDbJanitorStoreFace(db);
    },
    withScope: withStoreScope,
    settings: janitorSettings,
    clock: { now: () => Date.now() },
    reportError: emitPluginNotice,
    passDepsForPath: (storePath) => ({
      rebuild: () => rebuildStoreAtPath(storePath),
    }),
    ...overrides,
  };
}

/**
 * Synchronous due probe over the persistent stamp (the pass's own shared
 * rule). Lets a throttled, off, or cold shutdown skip the slot scope
 * entirely instead of deferring teardown — and detach synchronously.
 */
function isDue(face: JanitorStoreFace, settings: JanitorSettings, now: number): boolean {
  return isJanitorDue(face, settings, now);
}

/**
 * Report one contained lifecycle failure through the notice channel, sanitized and bounded.
 * A throwing sink never escapes: reporting must not mask the detach it guards.
 */
function reportLifecycleFailure(
  report: ((message: string) => void) | undefined,
  message: string,
  error: unknown,
): void {
  try {
    (report ?? emitPluginNotice)(sanitizeNoticeText(`${message}: ${sanitizeNoticeMessage(error)}`));
  } catch {
    // HACK: observability only — a broken notice sink must never fail teardown
  }
}

/**
 * Whether any attached path holds a live handle with a due pass. Cold paths never count; a
 * path that cannot be probed is reported and skipped, and a probe failure is not dressed as
 * due — the caller still detaches either way.
 */
function hasDuePass(deps: JanitorLifecycleDeps, agentToken: string): boolean {
  let paths: readonly string[];
  try {
    paths = deps.pathsForAgent(agentToken);
  } catch (error) {
    reportLifecycleFailure(
      deps.reportError,
      `dsh-better-edit: janitor due probe failed for agent ${agentToken}`,
      error,
    );
    return false;
  }
  for (const storePath of paths) {
    try {
      const face = deps.openFace(storePath);
      if (face !== undefined && isDue(face, deps.settings(), deps.clock.now())) return true;
    } catch (error) {
      reportLifecycleFailure(
        deps.reportError,
        `dsh-better-edit: janitor due probe failed for ${storePath}`,
        error,
      );
    }
  }
  return false;
}

async function runPassForPaths(
  paths: readonly string[],
  deps: JanitorLifecycleDeps,
  signal?: AbortSignal,
): Promise<JanitorOutcome[]> {
  const outcomes: JanitorOutcome[] = [];
  for (const storePath of paths) {
    if (signal?.aborted === true) break;
    try {
      const face = deps.openFace(storePath);
      if (face === undefined) continue;
      const settings = deps.settings();
      if (!isDue(face, settings, deps.clock.now())) continue;
      const passDeps: JanitorDeps = {
        ...deps.passDeps,
        ...deps.passDepsForPath?.(storePath),
      };
      outcomes.push(
        await deps.withScope(storePath, () => runJanitorPass(face, deps.clock, settings, passDeps)),
      );
    } catch (error) {
      reportLifecycleFailure(
        deps.reportError,
        `dsh-better-edit: janitor pass failed for ${storePath}`,
        error,
      );
    }
  }
  return outcomes;
}

/**
 * Steady-state maintenance for one agent: claim the idle phase through
 * `runMaintenance` so waking input queues behind the pass instead of
 * racing it. `runMaintenance` throws synchronously when another activity
 * owns the agent (and is absent on older hosts); both fold into
 * `undefined` outcomes — no pass, no throw. Never rejects.
 */
export async function runSteadyStateJanitorPass(
  agent: Agent,
  overrides?: Partial<JanitorLifecycleDeps>,
): Promise<JanitorOutcome[] | undefined> {
  if (typeof agent.runMaintenance !== "function") return undefined;
  const deps = productionDeps(overrides);
  try {
    return await agent.runMaintenance((signal) =>
      runPassForPaths(deps.pathsForAgent(agent.id), deps, signal),
    );
  } catch {
    return undefined;
  }
}

/**
 * Arm steady-state maintenance on the `agent/status` idle transition — a
 * true idle boundary, never a tool hot-path event. Effect-owned: the
 * returned disposer removes the listener, so an HMR reload re-arms cleanly
 * and the persistent stamp dedupes the sweep. Never throws.
 */
export function armSteadyStateJanitor(
  agent: Agent,
  overrides?: Partial<JanitorLifecycleDeps>,
): () => void {
  try {
    return agent.ctx.on("agent/status", (payload) => {
      if (payload.status !== "idle") return;
      void runSteadyStateJanitorPass(agent, overrides).catch(() => undefined);
    });
  } catch (error) {
    reportLifecycleFailure(
      overrides?.reportError,
      `dsh-better-edit: failed to arm janitor for agent ${agent.id}`,
      error,
    );
    return () => {};
  }
}

/**
 * Shutdown maintenance for one agent, sequenced by the caller BEFORE
 * `detachAgent` from inside the per-agent effect teardown: every attached
 * path with a live handle gets its due pass inside that path's slot scope,
 * so the close the detach decides waits for the pass. Cold paths are
 * skipped without opening anything. Never throws; a failed path is
 * reported and the remaining paths still run.
 */
export async function runShutdownJanitorPass(
  agentToken: string,
  overrides?: Partial<JanitorLifecycleDeps>,
): Promise<JanitorOutcome[]> {
  const deps = productionDeps(overrides);
  let paths: readonly string[];
  try {
    paths = deps.pathsForAgent(agentToken);
  } catch (error) {
    reportLifecycleFailure(
      deps.reportError,
      `dsh-better-edit: janitor shutdown pass failed for agent ${agentToken}`,
      error,
    );
    return [];
  }
  return runPassForPaths(paths, deps);
}

/**
 * The awaited shutdown teardown the per-agent effect cleanup returns: a
 * due pass completes (reported separately on failure) before `detach`
 * runs — `try { await pass } finally { await detach }` — while a cold,
 * off, or throttled agent invokes `detach` synchronously (its close stays
 * the synchronous 1→0 fast path) and only the returned promise is async.
 * Detach errors propagate to the caller, which reports them as detach
 * failures; pass errors are reported here and never mask the detach.
 */
export async function runShutdownTeardown(
  agentToken: string,
  detach: () => Promise<void>,
  overrides?: Partial<JanitorLifecycleDeps>,
): Promise<void> {
  const deps = productionDeps(overrides);
  if (!isShutdownJanitorDue(agentToken, overrides)) {
    await detach();
    return;
  }
  try {
    await runShutdownJanitorPass(agentToken, overrides);
  } catch (error) {
    reportLifecycleFailure(
      deps.reportError,
      `dsh-better-edit: janitor shutdown pass failed for agent ${agentToken}`,
      error,
    );
  } finally {
    await detach();
  }
}

/** Whether the shutdown teardown for this agent would run a due pass (synchronous probe, cold-safe). */
export function isShutdownJanitorDue(
  agentToken: string,
  overrides?: Partial<JanitorLifecycleDeps>,
): boolean {
  return hasDuePass(productionDeps(overrides), agentToken);
}
