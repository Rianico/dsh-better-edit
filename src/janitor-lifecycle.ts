/**
 * JanitorLifecycle — wires the per-store janitor pass (#390/#391) into dsh
 * agent lifecycle boundaries, off the tool hot path (#392). Steady-state
 * maintenance arms on the `agent/status` idle transition and runs through
 * `Agent.runMaintenance()` (busy throw guarded); shutdown runs from the
 * per-agent effect teardown, inside the slot scope per attached path,
 * before `detachAgent`, never opening a cold store. A throttled/off pass
 * takes no scope, keeping teardown's synchronous close. Listeners are
 * effect-owned: HMR re-arms, and the persistent stamp plus single-flight
 * prevents a duplicate sweep. Baseline-only APIs (no 0.4 Fiber/timer).
 * @module dsh-better-edit/janitor-lifecycle
 */
import type { Agent } from "@deepseek-ai/dsh-agent";
import { openDatabaseAtPath } from "./hash-store.js";
import { agentStorePaths, withStoreScope } from "./store-lifecycle-slot.js";
import {
  createDbJanitorStoreFace,
  JANITOR_LAST_RUN_META_KEY,
  runJanitorPass,
  type JanitorClock,
  type JanitorDeps,
  type JanitorOutcome,
  type JanitorSettings,
  type JanitorStoreFace,
} from "./store-janitor.js";
import { loadConfig, type StoreConfig } from "./store-config.js";
import { emitPluginNotice } from "./notice-channel.js";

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
    ...overrides,
  };
}

/**
 * Synchronous due probe over the persistent stamp, mirroring the pass's own
 * rule (a non-finite stamp reads as never-run). Lets a throttled, off, or
 * cold shutdown skip the slot scope entirely instead of deferring teardown.
 */
function isDue(face: JanitorStoreFace, settings: JanitorSettings, now: number): boolean {
  if (settings.janitor === "off") return false;
  const stamped = face.getMeta(JANITOR_LAST_RUN_META_KEY);
  if (stamped === undefined) return true;
  const lastRun = Number(stamped);
  if (!Number.isFinite(lastRun)) return true;
  return now - lastRun >= settings.janitorIntervalMs;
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
      outcomes.push(
        await deps.withScope(storePath, () =>
          runJanitorPass(face, deps.clock, settings, deps.passDeps),
        ),
      );
    } catch (error) {
      (deps.reportError ?? emitPluginNotice)(
        `dsh-better-edit: janitor pass failed for ${storePath}: ${error instanceof Error ? error.message : String(error)}`,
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
    (overrides?.reportError ?? emitPluginNotice)(
      `dsh-better-edit: failed to arm janitor for agent ${agent.id}: ${error instanceof Error ? error.message : String(error)}`,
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
    (deps.reportError ?? emitPluginNotice)(
      `dsh-better-edit: janitor shutdown pass failed for agent ${agentToken}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return [];
  }
  return runPassForPaths(paths, deps);
}
