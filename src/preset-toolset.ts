/**
 * Preset tool-policy read: which hashline-owned tools one agent install may
 * register. `read` is unconditional; every mutating tool is installed only when
 * the bound preset generation resolves it, so the plugin never shadows a tool
 * the preset did not compose. The probe is synchronous and keyed by the **agent
 * object**: that object is the agent scope key, and its parent is the preset
 * generation the agent joined, so `tools.get(name, agent)` walks the bound
 * generation's own layer — never the definition's current generation. No lease
 * is taken, so nothing can skew.
 *
 * Ref: docs/adr/0032-install-consults-preset-tool-policy.md
 */
import type { Context } from "@deepseek-ai/cordis";

import { agentScopeKey } from "./reclaim.js";

/** The hashline-owned tools one install may register. `read` is always installed. */
export interface HashlineToolset {
  /** The hashline `edit` (also gates `undo`). */
  edit: boolean;
  /** The governed `str_replace_editor` shadow (ADR-0015). */
  strReplaceEditor: boolean;
  /** `undo_last_edit` — follows {@link HashlineToolset.edit}, see {@link toolsetFor}. */
  undo: boolean;
  /** A preset that neither resolves `write` nor composed one needs no guard. */
  writeHook: boolean;
}

/** Today's install — the fallback for every composition the probe cannot read. */
export const UNCONDITIONAL_TOOLSET: HashlineToolset = {
  edit: true,
  strReplaceEditor: true,
  undo: true,
  writeHook: true,
};

/** One preset policy answer: the defaults, or an explicit override. */
export type ToolPolicy = "shadow" | "provide";

/** Why the probe could not answer for the bound composition. */
export type ProbeFallback =
  | "no-preset-service"
  | "preset-free"
  | "no-tools-registry"
  | "probe-failed";

/** The three names the plugin probes; `read` is deliberately not one of them. */
export interface ProbeAnswers {
  edit: boolean;
  strReplaceEditor: boolean;
  write: boolean;
}

/** One agent's complete probe record, including the fields the diagnostic logs. */
export interface ToolsetProbe {
  /** The preset id the agent is bound to, when the registry reports one. */
  presetId: string | undefined;
  /** Whether the agent is bound to a preset generation at all. */
  boundKey: boolean;
  policy: ToolPolicy;
  /** Absent under `provide`, whose install does not depend on the composition. */
  answers: ProbeAnswers | undefined;
  toolset: HashlineToolset;
  fallback: ProbeFallback | undefined;
}

const EDIT_SECTION = "tool:edit";
const UNDO_SECTION = "tool:undo_last_edit";

/**
 * Derive the toolset from one predicate over preset tool names. `undo` follows
 * `edit` because `undo_last_edit` reverts only hashline edits: installing it
 * beside no `edit` would advertise a history that can never exist.
 */
export function toolsetFor(resolves: (name: string) => boolean): HashlineToolset {
  const edit = resolves("edit");
  return {
    edit,
    strReplaceEditor: resolves("str_replace_editor"),
    undo: edit,
    writeHook: resolves("write"),
  };
}

/**
 * Keep only the guidance sections whose tool was installed. `tool:read` always
 * stays; the edit and undo sections follow their tools so the prompt never
 * advertises a catalog entry the agent does not have.
 */
export function sectionsForToolset<T extends { name: string }>(
  sections: readonly T[],
  toolset: HashlineToolset,
): T[] {
  return sections.filter((section) => {
    if (section.name === EDIT_SECTION) return toolset.edit;
    if (section.name === UNDO_SECTION) return toolset.undo;
    return true;
  });
}

/** The host surface the probe touches; `logger` is optional so a bare host works. */
export interface PresetProbeHost {
  get(service: string): object | undefined;
  logger?: { warn(message: string): void };
}

/** The agent address the probe reads: its context resolves the preset, its object is the scope key. */
export interface ProbeAgent {
  ctx: Context;
}

/**
 * Minimal view of the optional `agentPresets` service. Only `composedPreset` is
 * read: it walks `scopeOf(agent.ctx)` → `scopeParentOf(key)` → the bound
 * generation, and returns `undefined` in a preset-free composition.
 */
interface PresetService {
  composedPreset(agentCtx: Context): string | undefined;
}

/** Minimal view of the tool registry: `get(name, scope)` resolves one scope's view. */
interface ToolRegistryLike {
  get(name: string, scope?: unknown): object | undefined;
}

function warn(host: PresetProbeHost, message: string): void {
  try {
    host.logger?.warn(message);
  } catch {
    // HACK: diagnostics must never fail an install
  }
}

function fallbackProbe(
  policy: ToolPolicy,
  fallback: ProbeFallback,
  presetId?: string,
  answers?: ProbeAnswers,
): ToolsetProbe {
  return {
    presetId,
    boundKey: presetId !== undefined,
    policy,
    answers,
    toolset: UNCONDITIONAL_TOOLSET,
    fallback,
  };
}

/**
 * Decide one agent's toolset from the composition its agent scope resolves.
 * MUST run before this install registers anything in the agent scope: after the
 * first registration the agent's own layer shadows the preset and every name
 * would self-satisfy.
 *
 * Every failure — a missing service, an unreadable preset, a missing registry,
 * or a throwing read — falls back to {@link UNCONDITIONAL_TOOLSET} (and warns)
 * under `shadow`, never to a smaller set: the probe may only remove a tool it
 * has positively seen the bound preset decline. Under `provide` the full set is
 * installed without consulting the composition at all.
 */
export function probeToolset(
  host: PresetProbeHost,
  agent: ProbeAgent,
  policy: ToolPolicy = "shadow",
): ToolsetProbe {
  const presets = host.get("agentPresets") as PresetService | undefined;
  const hasService = presets !== undefined && typeof presets.composedPreset === "function";
  let presetId: string | undefined;
  if (hasService) {
    try {
      presetId = presets.composedPreset(agent.ctx);
    } catch (error) {
      if (policy === "provide") {
        return {
          presetId: undefined,
          boundKey: false,
          policy,
          answers: undefined,
          toolset: UNCONDITIONAL_TOOLSET,
          fallback: undefined,
        };
      }
      warn(
        host,
        `dsh-better-edit: preset tool policy probe failed, installing the full tool set: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return fallbackProbe(policy, "probe-failed");
    }
  }

  if (policy === "provide") {
    return {
      presetId,
      boundKey: presetId !== undefined,
      policy,
      answers: undefined,
      toolset: UNCONDITIONAL_TOOLSET,
      fallback: undefined,
    };
  }

  if (!hasService) {
    warn(
      host,
      "dsh-better-edit: preset tool policy probe found no agentPresets service, installing the full tool set",
    );
    return fallbackProbe(policy, "no-preset-service");
  }

  if (typeof presetId !== "string" || presetId.length === 0) {
    warn(
      host,
      "dsh-better-edit: preset tool policy probe found a preset-free composition, installing the full tool set",
    );
    return fallbackProbe(policy, "preset-free");
  }

  const tools = host.get("tools") as ToolRegistryLike | undefined;
  if (!tools || typeof tools.get !== "function") {
    warn(
      host,
      "dsh-better-edit: preset tool policy probe found no tool registry, installing the full tool set",
    );
    return fallbackProbe(policy, "no-tools-registry", presetId);
  }

  try {
    const scopeKey = agentScopeKey(agent.ctx) ?? agent;
    const resolves = (name: string): boolean => tools.get(name, scopeKey) !== undefined;
    const answers: ProbeAnswers = {
      edit: resolves("edit"),
      strReplaceEditor: resolves("str_replace_editor"),
      write: resolves("write"),
    };
    return {
      presetId,
      boundKey: true,
      policy,
      answers,
      toolset: {
        edit: answers.edit,
        strReplaceEditor: answers.strReplaceEditor,
        undo: answers.edit,
        writeHook: answers.write,
      },
      fallback: undefined,
    };
  } catch (error) {
    warn(
      host,
      `dsh-better-edit: preset tool policy probe failed, installing the full tool set: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return fallbackProbe(policy, "probe-failed", presetId);
  }
}

/** Resolve one agent's toolset without the diagnostic record (install tests and callers). */
export function resolveToolset(
  host: PresetProbeHost,
  agent: ProbeAgent,
  policy: ToolPolicy = "shadow",
): HashlineToolset {
  return probeToolset(host, agent, policy).toolset;
}
