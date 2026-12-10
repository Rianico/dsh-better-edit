/**
 * dsh-better-edit — hash-anchored read/edit/undo_last_edit for
 * DeepSeek Harness, a dsh port of pi-hashline-edit-lsz.
 *
 * Cordis host-plane plugin (mounted by the bundle's cordis.patch.yml). On
 * `agent/created` it registers the hashline tools and prompt sections on
 * the AGENT's own scope layer, so they shadow the preset's built-in `read` /
 * `edit` for that agent (nearest layer wins in dsh's tool registry) and unwind
 * automatically when the agent is disposed. The built-in `write` stays in
 * place; scoped pre/post listeners reject copied same-line served anchors
 * before dispatch and append a fresh hashline preview after successful writes.
 */
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { FileSystem } from "@deepseek-ai/dsh-fs";
import { wrapToolWithAgentStore } from "./agent-store.js";
import { ctxFsIO } from "./fs-bridge.js";
import { FsSandboxController } from "./sandbox.js";
import { buildReadTool } from "./tool-read.js";
import { buildEditTool } from "./tool-edit.js";
import { createReadSpanProvider } from "./selection-note/read-provider.js";
import { buildStrReplaceEditorTool } from "./tool-str-replace-editor.js";
import { buildUndoTool } from "./tool-undo.js";
import { registerWriteHook } from "./write-hook.js";
import { createSelfHealWatcher } from "./self-heal.js";
import {
  probeToolset,
  sectionsForToolset,
  UNCONDITIONAL_TOOLSET,
  type HashlineToolset,
  type ToolPolicy,
  type ToolsetProbe,
} from "./preset-toolset.js";
import { recordInstallDiagnostic } from "./install-diagnostics.js";
import { toolPolicyFrom } from "./tool-policy.js";
import { agentScopeKey, registerWithReclaim } from "./reclaim.js";
import { initHasher } from "./hashline/hash-assign.js";
import {
  composeSections,
  ensurePresetGuidance,
  GUIDANCE_SECTIONS,
  type GuidanceSection,
  type SectionOverride,
} from "./guidance.js";
import { configDir, releaseHashStore } from "./store/index.js";
import { ensureDefaultConfig } from "./store-config.js";
import { detachAgent } from "./store-lifecycle-slot.js";
import { onAppStart, onSessionStart } from "./store/index.js";

/** Cordis plugin name used by loader diagnostics. */
export const name = "dsh-better-edit";

/**
 * Services the plugin's per-agent install touches: `tools` and `systemPrompt`
 * for the shadow registrations, `fs` for the IO bridge. Cordis refuses
 * property access to an undeclared service ("cannot get property X without
 * inject"), so these MUST be listed or every agent install fails at
 * session-start.
 */
export const inject = ["tools", "systemPrompt", "fs"];

/** One per-agent registration bundle, disposed with the agent. */
interface AgentTools {
  dispose(): void;
}

/**
 * Minimal shape of the optional `agentPresets` service (dsh-agent-presets).
 * Read via `ctx.get` — never injected — so a deployment composed without the
 * service keeps the compiled defaults and never touches the filesystem here.
 */
interface AgentPresetsService {
  composedPreset(agentCtx: Context): string | undefined;
}
/**
 * The harness's canonical slot for a guidance section, when the installed
 * `systemPrompt` registry exposes one (`getSectionOrder`, dsh 0.1.5+). Sections
 * without a canonical slot — `undo_last_edit` is plugin-owned — keep their
 * compiled default. A registry that predates the API keeps every default.
 */
function sectionOrderFor(rootCtx: Context): (section: GuidanceSection) => number {
  const systemPrompt = rootCtx.systemPrompt as {
    getSectionOrder?: (name: string) => number;
  };
  const getSectionOrder = systemPrompt.getSectionOrder;
  if (typeof getSectionOrder !== "function") return (section) => section.defaultOrder;
  return (section) => {
    if (section.orderName === undefined) return section.defaultOrder;
    try {
      return getSectionOrder.call(systemPrompt, section.orderName);
    } catch {
      return section.defaultOrder;
    }
  };
}

/** The three sections as compiled, byte-identical to the pre-guidance install. */
function compiledDefaultSections(rootCtx: Context): SectionOverride[] {
  const orderFor = sectionOrderFor(rootCtx);
  return GUIDANCE_SECTIONS.map((section) => ({
    name: section.name,
    order: orderFor(section),
    text: section.renderDefault(),
  }));
}

/**
 * Resolve the three guidance sections for one agent. Without the `agentPresets`
 * service the fast path returns the compiled defaults untouched. With it, the
 * agent's preset id drives `composeSections` against the shared home; any
 * resolution failure degrades to compiled defaults so a bad override file can
 * never fail the install.
 */
async function resolveAgentSections(rootCtx: Context, agent: Agent): Promise<SectionOverride[]> {
  const agentPresets = rootCtx.get("agentPresets") as AgentPresetsService | undefined;
  if (!agentPresets) return compiledDefaultSections(rootCtx);
  try {
    const presetId = agentPresets.composedPreset(agent.ctx);
    const sections = await composeSections(presetId, configDir(), sectionOrderFor(rootCtx));
    for (const section of sections) {
      if (section.malformed) {
        rootCtx.logger.warn(
          `dsh-better-edit: ignoring malformed guidance override ${section.malformed.file}: ${section.malformed.reason}; using compiled default`,
        );
      }
    }
    return sections;
  } catch (error) {
    rootCtx.logger.warn(
      `dsh-better-edit: guidance resolution failed for agent ${agent.id}, using compiled defaults: ${error instanceof Error ? error.message : String(error)}`,
    );
    return compiledDefaultSections(rootCtx);
  }
}

function installAgentTools(rootCtx: Context, agent: Agent, policy: ToolPolicy): Promise<undefined> {
  let disposed = false;
  let toolset: HashlineToolset = UNCONDITIONAL_TOOLSET;
  let probe: ToolsetProbe | undefined;
  let readInstalled = false;
  const installed = new Map<string, unknown>();
  const disposers: Array<() => void> = [];
  const registerDisposer = (dispose: (() => void) | undefined): void => {
    if (!dispose) return;
    if (disposed) {
      try {
        dispose();
      } catch {
        // HACK: a disposer that lost the teardown race is still released
      }
      return;
    }
    disposers.push(dispose);
  };

  agent.ctx.effect(() => {
    const toolsSvc = rootCtx.get("tools");
    const io = ctxFsIO(rootCtx.fs as FileSystem, rootCtx);
    const sandbox = new FsSandboxController(rootCtx);

    probe = probeToolset(rootCtx, agent, policy);
    toolset = probe.toolset;

    const registerTool = (name: string, def: unknown): boolean => {
      try {
        const dispose = registerWithReclaim({
          toolsSvc,
          agent,
          agentCtx: agent.ctx,
          name,
          def,
          logger: rootCtx.logger,
        });
        if (dispose === undefined) return false;
        registerDisposer(dispose);
        installed.set(name, def);
        return true;
      } catch (error) {
        rootCtx.logger.warn(
          `dsh-better-edit: failed to register ${name}: ${error instanceof Error ? error.message : String(error)} (#123)`,
        );
        return false;
      }
    };

    const view = toolsSvc as { get?: (name: string, scope?: unknown) => unknown } | undefined;
    const scopeKey = agentScopeKey(agent.ctx) ?? agent;
    const hasTool = (name: string, def: unknown): boolean => {
      try {
        return view?.get?.(name, scopeKey) === def;
      } catch {
        return false;
      }
    };
    const spanProvider = createReadSpanProvider();
    // SAFETY: the dsh Agent type is opaque here; a missing session header simply skips the prefetch.
    const prefetchCwd = (agent as unknown as { session?: { header?: { cwd?: string } } }).session
      ?.header?.cwd;
    if (prefetchCwd !== undefined) {
      void Promise.resolve(spanProvider.prefetch?.(prefetchCwd)).catch(() => undefined);
    }
    const hashReadDef = wrapToolWithAgentStore(
      buildReadTool(io, {
        spanProvider,
        onProviderFault: (message) => rootCtx.logger.warn(message),
      }),
      (message) => rootCtx.logger.warn(message),
    );
    registerTool("read", hashReadDef);
    readInstalled = hasTool("read", hashReadDef);
    if (!readInstalled) {
      registerTool("read", hashReadDef);
      readInstalled = hasTool("read", hashReadDef);
    }
    if (!readInstalled) {
      rootCtx.logger.warn(
        `dsh-better-edit: install incomplete for agent ${agent.id}: read is missing after one retry`,
      );
    }

    const mutating: Array<{
      name: string;
      field: "edit" | "strReplaceEditor" | "undo";
      build: () => unknown;
    }> = [
      {
        name: "edit",
        field: "edit",
        build: () =>
          wrapToolWithAgentStore(buildEditTool(io, sandbox), (message) =>
            rootCtx.logger.warn(message),
          ),
      },
      {
        name: "str_replace_editor",
        field: "strReplaceEditor",
        build: () => buildStrReplaceEditorTool(io, sandbox),
      },
      {
        name: "undo_last_edit",
        field: "undo",
        build: () =>
          wrapToolWithAgentStore(buildUndoTool(io, sandbox), (message) =>
            rootCtx.logger.warn(message),
          ),
      },
    ];

    for (const entry of mutating) {
      if (!toolset[entry.field]) continue;
      try {
        registerTool(entry.name, entry.build());
      } catch (error) {
        rootCtx.logger.warn(
          `dsh-better-edit: failed to build/register ${entry.name}: ${error instanceof Error ? error.message : String(error)} (#123)`,
        );
      }
    }

    if (toolset.writeHook) {
      try {
        registerDisposer(registerWriteHook(rootCtx, agent.ctx, io));
      } catch (error) {
        rootCtx.logger.warn(
          `dsh-better-edit: failed to register write hook: ${error instanceof Error ? error.message : String(error)} (#123)`,
        );
      }
    }

    if (installed.size > 0) {
      try {
        registerDisposer(
          createSelfHealWatcher({
            agentId: agent.id,
            rootCtx,
            agent,
            agentCtx: agent.ctx,
            toolsSvc,
            hashReadDef: installed.get("read"),
            hashEditDef: installed.get("edit"),
            hashStrReplaceDef: installed.get("str_replace_editor"),
            hashUndoDef: installed.get("undo_last_edit"),
          }),
        );
      } catch (error) {
        rootCtx.logger.warn(
          `dsh-better-edit: failed to initialize self-heal watcher: ${error instanceof Error ? error.message : String(error)} (#123)`,
        );
      }
    }

    return () => {
      disposed = true;
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // HACK: best-effort teardown — one failing disposer must not strand the rest
        }
      }
      disposers.length = 0;

      detachAgent(agent.id).catch((error) =>
        rootCtx.logger.warn(
          `dsh-better-edit: store detach failed for agent ${agent.id}: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    };
  });
  return (async () => {
    try {
      const sections = sectionsForToolset(await resolveAgentSections(rootCtx, agent), toolset);
      if (disposed) return;
      for (const section of sections) {
        registerDisposer(agent.ctx.systemPrompt.section(section));
      }
    } catch (error) {
      rootCtx.logger.warn(
        `dsh-better-edit: failed to register system prompt guidance: ${error instanceof Error ? error.message : String(error)} (#123)`,
      );
    } finally {
      recordInstallDiagnostic(
        {
          agent: agent.id,
          preset: probe?.presetId ?? null,
          boundKey: probe?.boundKey ?? false,
          policy,
          probe: probe?.answers ?? null,
          tools: [...installed.keys()].sort(),
          fallback: probe?.fallback ?? null,
          read: readInstalled,
        },
        rootCtx.logger,
      );
    }
  })()
    .catch((error) => {
      rootCtx.logger.warn(
        `dsh-better-edit: unhandled async install failure: ${error instanceof Error ? error.message : String(error)} (#123)`,
      );
    })
    .then(() => undefined);
}

/** Mount the bundle: initialize the store, then install tools per agent. */
export function apply(rootCtx: Context, config?: unknown): void {
  const policy = toolPolicyFrom(config);
  queueMicrotask(() => {
    onAppStart().catch((e) =>
      rootCtx.logger.warn(
        `dsh-better-edit: central janitor failed: ${e instanceof Error ? e.message : String(e)}`,
      ),
    );
  });
  initHasher().catch((error) => {
    rootCtx.logger.warn(
      `dsh-better-edit: hasher warm-up failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  });

  ensureDefaultConfig().catch((error) => {
    rootCtx.logger.warn(
      `dsh-better-edit: default config materialization failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  ensurePresetGuidance(configDir(), (message) => rootCtx.logger.warn(message)).catch((error) => {
    rootCtx.logger.warn(
      `dsh-better-edit: guidance materialization failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  });

  const registered = new WeakSet<Agent>();
  rootCtx.on("agent/created", ({ agent }) => {
    onSessionStart().catch((e) =>
      rootCtx.logger.warn(
        `dsh-better-edit: central janitor failed: ${e instanceof Error ? e.message : String(e)}`,
      ),
    );
    if (registered.has(agent)) return;
    registered.add(agent);
    return installAgentTools(rootCtx, agent, policy).catch((error) => {
      rootCtx.logger.warn(
        `dsh-better-edit: failed to install tools for agent ${agent.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    });
  });

  rootCtx.effect?.(() => () => {
    void releaseHashStore(undefined, { force: true })
      .then((released) => {
        if (!released) {
          rootCtx.logger.warn("dsh-better-edit: plugin dispose left a store path unreleased");
        }
      })
      .catch((error) => {
        rootCtx.logger.warn(
          `dsh-better-edit: plugin dispose failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  });
}

export { releaseHashStore } from "./store/index.js";
export { Config, TOOL_POLICY_ENV, toolPolicyFrom } from "./tool-policy.js";
export {
  installDiagnosticFor,
  installDiagnostics,
  type InstallDiagnostic,
} from "./install-diagnostics.js";
export type { ToolPolicy } from "./preset-toolset.js";
export type { AgentTools };
