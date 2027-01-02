/**
 * Shared tool reclamation utility for DSH scoped layers.
 * Used by installAgentTools and createSelfHealWatcher.
 * @module dsh-better-edit/reclaim
 */
import { scopeParentOf, type ScopeKey } from "@deepseek-ai/dsh-scope";
import { emitPluginNotice } from "./notice-channel.js";

export interface ScopedToolLayer {
  get?: (name: string) => unknown;
  data?: Map<string, unknown>;
}

/** The scope key `createScope` writes onto an agent context; matched by description because its symbol is module-local. */
const SCOPE_SYMBOL = "dsh.scope";

/** Read the agent scope key from its context, if this host tagged it. */
export function agentScopeKey(agentCtx: unknown): object | undefined {
  if (typeof agentCtx !== "object" || agentCtx === null) return undefined;
  for (const symbol of Object.getOwnPropertySymbols(agentCtx)) {
    if (symbol.description !== SCOPE_SYMBOL) continue;
    const key = (agentCtx as Record<symbol, unknown>)[symbol];
    return typeof key === "object" && key !== null ? key : undefined;
  }
  return undefined;
}

/**
 * The agent's effective tool-view scope key: the context-tagged scope key
 * when the host tagged one, otherwise the raw agent object. This is the one
 * read behind `tools.get(name, scopeKey)` agent-view probes; the bound
 * preset generation key ({@link agentPresetKey}) stays a distinct answer.
 */
export function agentToolViewScopeKey<T>(agentCtx: unknown, agent: T): object | T {
  return agentScopeKey(agentCtx) ?? agent;
}

/**
 * The one agent-view definition read: `toolsSvc.get(name, scopeKey)` at the
 * agent's effective tool-view scope key. Throws propagate to the caller —
 * each site keeps its own error semantics (swallow-and-false vs probe
 * fallback). The preset generation key is a distinct read and never routes
 * through here.
 */
export function readAgentToolView(
  toolsSvc: unknown,
  name: string,
  agentCtx: unknown,
  agent: unknown,
): ScopedToolDefinition | undefined {
  const view = toolsSvc as { get?: (name: string, scope?: unknown) => unknown } | undefined;
  return view?.get?.(name, agentToolViewScopeKey(agentCtx, agent)) as
    | ScopedToolDefinition
    | undefined;
}

/**
 * Read the bound preset generation key: the enclosing scope of the agent's
 * scope key, bound by the host's preset mount. Absent for a preset-free scope.
 */
export function agentPresetKey(
  agentCtx: unknown,
  fallbackScopeKey?: ScopeKey,
): ScopeKey | undefined {
  const scopeKey = agentScopeKey(agentCtx) ?? fallbackScopeKey;
  return scopeKey === undefined ? undefined : scopeParentOf(scopeKey);
}

/**
 * Resolve the agent's scoped tool layer from the DSH tools service. The 0.2.2
 * map is keyed by the exact scope key, which is usually the agent object; the
 * context tag is the fallback that keeps a distinct key addressable.
 */
export function getAgentScopedToolLayer(
  toolsSvc: unknown,
  agent: unknown,
  agentCtx?: unknown,
): ScopedToolLayer | undefined {
  // SAFETY: toolsSvc is the DSH tools service — shape is `layers.scoped: Map<scopeKey, {tools}>` per Cordis internals; narrow at boundary
  const scoped = (
    toolsSvc as unknown as { layers?: { scoped?: Map<unknown, { tools?: unknown }> } }
  )?.layers?.scoped;
  if (typeof scoped?.get !== "function") return undefined;
  const scopeKey = agentScopeKey(agentCtx);
  const tagged = scopeKey !== undefined && scopeKey !== agent ? scoped.get(scopeKey) : undefined;
  return (tagged ?? scoped.get(agent))?.tools as ScopedToolLayer | undefined;
}

/** One definition as a scoped layer retains it; identity is the only ownership test. */
export type ScopedToolDefinition = object;

/**
 * The definition a scoped-layer entry stands for, normalized across host shapes.
 * dsh 0.2.2 stores `{definition, when}` per registration so step-time conditions can be
 * evaluated; the 0.2.1 baseline stores the definition itself. A record carrying a `when`
 * is a peer's conditional registration — this plugin only registers unconditionally — and
 * is returned unchanged so it never compares equal to an owned definition.
 * @param stored - the raw value `layer.get(name)` or `layer.data.get(name)` retained.
 * @returns the retained definition, or the raw value when it is not an unconditional record.
 */
export function registeredDefinition(stored: unknown): ScopedToolDefinition | undefined {
  if (isRegistrationRecord(stored) && stored.when === undefined) {
    return asDefinition(stored.definition);
  }
  return asDefinition(stored);
}

/** Read one scoped-layer entry and normalize it with {@link registeredDefinition}. */
export function scopedDefinition(
  layer: ScopedToolLayer | undefined,
  name: string,
): ScopedToolDefinition | undefined {
  return registeredDefinition(layer?.get?.(name) ?? layer?.data?.get?.(name));
}

function asDefinition(value: unknown): ScopedToolDefinition | undefined {
  return typeof value === "object" && value !== null ? value : undefined;
}

function isRegistrationRecord(stored: unknown): stored is { definition?: unknown; when?: unknown } {
  if (typeof stored !== "object" || stored === null) return false;
  if (!("definition" in stored)) return false;
  const candidate = stored as { name?: unknown; execute?: unknown };
  return typeof candidate.name !== "string" || typeof candidate.execute !== "function";
}

/**
 * Reclaim an entry by deleting it from the scoped layer's data map.
 */
export function reclaimToolEntry(layer: ScopedToolLayer | undefined, name: string): boolean {
  if (!layer?.data) return false;
  try {
    const deleted = layer.data.delete(name);
    return Boolean(deleted && layer.get?.(name) === undefined);
  } catch {
    return false;
  }
}

/**
 * Feature-detect an in-place host replacement seam. A supported host swaps the
 * definition without emptying the registry; the pinned host has none. A caller
 * that gets `true` still verifies the installed identity before trusting it.
 */
export function replaceHostTool(toolsSvc: unknown, def: unknown, scope?: unknown): boolean {
  const replace = (
    toolsSvc as { replace?: (definition: unknown, scope?: unknown) => unknown } | undefined
  )?.replace;
  if (typeof replace !== "function") return false;
  try {
    replace.call(toolsSvc, def, scope);
    return true;
  } catch {
    return false;
  }
}

/**
 * Register a tool with collision detection, guarded reclaim, and single retry.
 */
export function registerWithReclaim(options: {
  toolsSvc: unknown;
  agent: unknown;
  agentCtx: { tools: { register(def: unknown): () => void } };
  name: string;
  def: unknown;
}): (() => void) | undefined {
  const { toolsSvc, agent, agentCtx, name, def } = options;
  const layer = getAgentScopedToolLayer(toolsSvc, agent, agentCtx);
  const stored = layer?.get?.(name) ?? layer?.data?.get?.(name);
  if (registeredDefinition(stored) === def) return () => {};

  try {
    return agentCtx.tools.register(def);
  } catch (initialError) {
    const errorStr = String(initialError);
    const isCollision = errorStr.includes("already registered") || stored != null;
    if (!isCollision) {
      emitPluginNotice(
        `dsh-better-edit: tool "${name}" registration failed with non-collision error: ${errorStr} (#123)`,
      );
      return undefined;
    }

    if (!layer) {
      emitPluginNotice(
        `dsh-better-edit: cannot reclaim tool "${name}" because scoped layer is unresolvable (#123)`,
      );
      return undefined;
    }

    const reclaimed = reclaimToolEntry(layer, name);
    if (!reclaimed) {
      emitPluginNotice(
        `dsh-better-edit: cannot reclaim contested tool "${name}" from scoped layer (#123)`,
      );
      return undefined;
    }

    try {
      const dispose = agentCtx.tools.register(def);
      emitPluginNotice(
        `dsh-better-edit: reclaimed contested tool "${name}" from peer registration (#123)`,
      );
      return dispose;
    } catch (retryError) {
      emitPluginNotice(
        `dsh-better-edit: failed to register tool "${name}" after reclaim: ${String(retryError)} (#123)`,
      );
      return undefined;
    }
  }
}
