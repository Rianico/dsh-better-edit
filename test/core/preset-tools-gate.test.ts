import { bindScopeParent } from "@deepseek-ai/dsh-scope";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { apply, installDiagnosticFor, installDiagnostics } from "../../src/index.js";
import {
  clearInstallDiagnosticsForTests,
  isInstallRowActivated,
} from "../../src/install-diagnostics.js";
import { getAgentScopedToolLayer } from "../../src/reclaim.js";
import { Config, TOOL_POLICY_ENV, toolPolicyFrom } from "../../src/tool-policy.js";
import {
  probeToolset,
  resolveToolset,
  sectionsForToolset,
  toolsetFor,
  UNCONDITIONAL_TOOLSET,
  type HashlineToolset,
} from "../../src/preset-toolset.js";
import { createSelfHealWatcher } from "../../src/self-heal.js";
import { setupTestHome } from "../support/fixtures.js";
import { captureConsoleWarnings, type ConsoleWarnings } from "../support/console-warnings.js";

/** Two microtask ticks — settle the promise the async install tail may resolve. */
function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => queueMicrotask(() => queueMicrotask(resolve)));
}

type HostMode = "service" | "preset-free" | "preset" | "no-registry" | "throws";

interface PresetFixture {
  id: string;
  tools: readonly string[];
}

interface Host {
  rootCtx: unknown;
  agent: { id: string; ctx?: unknown };
  registrations: Map<string, unknown>;
  registerCounts: Map<string, number>;
  registerAttempts: Map<string, number>;
  sections: Array<{ name: string; order: number; text: string }>;
  agentListeners: Map<string, () => void>;
  rootListeners: Map<string, (payload: unknown) => void>;
  leaseCalls: number;
  currentLookups: number;
  readonly warnCalls: readonly string[];
  builtins: Map<string, unknown>;
  disposeAgent(): void;
  schemas(): string[];
  def(
    name: string,
  ): { name: string; execute(args: unknown, exec: unknown): Promise<unknown> } | undefined;
  settled(): Promise<void>;
}

/**
 * A stub host: one agent, one preset, a tool registry whose agent-scope view
 * answers from the bound generation, and an `agentPresets` service that reports
 * the bound id while exposing lease APIs the resolver must never call.
 */
function createHost(options: {
  mode: HostMode;
  preset?: PresetFixture;
  toolsGetThrows?: boolean;
  /** Fault switch for the preset read the probe opens with. */
  composedPresetThrows?: boolean;
  builtinEdit?: boolean;
  currentTools?: readonly string[];
  readRegisterFails?: boolean;
  /** The scope address the registry answers for; defaults to the agent object. */
  boundScope?: object;
  /** The bound preset generation key; enables the composition/admission split. */
  generationKey?: object;
  /** Names the agent's effective view hides on top of the composition. */
  denied?: readonly string[];
}): Host {
  const registrations = new Map<string, unknown>();
  const registerCounts = new Map<string, number>();
  const registerAttempts = new Map<string, number>();
  const builtins = new Map<string, unknown>(
    options.builtinEdit
      ? [["edit", { name: "builtin-edit", execute: async () => ({ ok: "builtin-edit" }) }]]
      : [],
  );
  const agentLayer = {
    get: (name: string) => registrations.get(name),
    data: registrations,
  };
  const scopedLayers = new Map<unknown, { tools: typeof agentLayer }>();
  const agent: { id: string; ctx?: unknown } = { id: "agent-1" };
  const agentKey = options.boundScope ?? agent;
  const generationKey = options.generationKey ?? (options.mode === "preset" ? {} : undefined);
  if (generationKey) bindScopeParent(agentKey, generationKey);
  scopedLayers.set(agentKey, { tools: agentLayer });

  const boundTools = new Map<string, unknown>(
    (options.preset?.tools ?? []).map((name) => [name, { name: `preset-${name}` }]),
  );
  const currentTools = new Map<string, unknown>(
    (options.currentTools ?? []).map((name) => [name, { name: `current-${name}` }]),
  );
  const currentKey = { current: options.preset?.id };
  let currentLookups = 0;
  let leaseCalls = 0;
  const withheld = new Set(options.denied ?? []);
  const toolsSvc = {
    get(name: string, scope?: unknown) {
      if (options.toolsGetThrows) throw new Error("registry exploded");
      if (generationKey !== undefined && scope === generationKey) return boundTools.get(name);
      if (scope === agentKey)
        return (
          agentLayer.get(name) ??
          (withheld.has(name) ? undefined : (boundTools.get(name) ?? builtins.get(name)))
        );
      if (scope === currentKey) {
        currentLookups += 1;
        return currentTools.get(name);
      }
      return agentLayer.get(name) ?? builtins.get(name);
    },
    schemas(scope?: unknown) {
      const merged = new Map(builtins);
      if (scope === agentKey)
        for (const name of boundTools.keys()) {
          if (!withheld.has(name)) merged.set(name, boundTools.get(name));
        }
      for (const name of agentLayer.data.keys()) merged.set(name, agentLayer.get(name));
      return [...merged.keys()];
    },
    layers: { scoped: scopedLayers },
  };

  const presetsSvc =
    options.mode === "service"
      ? undefined
      : {
          composedPreset: () => {
            if (options.composedPresetThrows) throw new Error("preset resolution exploded");
            return options.mode === "preset-free" ? undefined : options.preset!.id;
          },
          acquireScope(id?: string) {
            leaseCalls += 1;
            throw new Error(`unexpected acquireScope(${id ?? ""})`);
          },
          standingKeyFor(id?: string) {
            leaseCalls += 1;
            throw new Error(`unexpected standingKeyFor(${id ?? ""})`);
          },
        };

  const sections: Array<{ name: string; order: number; text: string }> = [];
  const agentListeners = new Map<string, () => void>();
  const rootListeners = new Map<string, (payload: unknown) => void>();
  let cleanup: (() => void) | undefined;

  const agentCtx = {
    tools: {
      register(def: { name: string }) {
        registerAttempts.set(def.name, (registerAttempts.get(def.name) ?? 0) + 1);
        if (options.readRegisterFails && def.name === "read") {
          throw new Error("read exploded");
        }
        registrations.set(def.name, def);
        registerCounts.set(def.name, (registerCounts.get(def.name) ?? 0) + 1);
        return () => registrations.delete(def.name);
      },
    },
    systemPrompt: {
      section(section: { name: string; order: number; text: string }) {
        sections.push(section);
        return () => {
          const index = sections.indexOf(section);
          if (index >= 0) sections.splice(index, 1);
        };
      },
      getSectionOrder: () => 1000,
    },
    on(event: string, handler: () => void) {
      agentListeners.set(event, handler);
      return () => agentListeners.delete(event);
    },
    effect(fn: () => unknown) {
      cleanup = fn() as (() => void) | undefined;
      return () => cleanup?.();
    },
  };
  agent.ctx = agentCtx;
  (agentCtx as Record<symbol, unknown>)[Symbol("dsh.scope")] = agentKey;

  const rootCtx = {
    get(service: string) {
      if (service === "tools") return options.mode === "no-registry" ? undefined : toolsSvc;
      if (service === "agentPresets") return presetsSvc;
      return undefined;
    },
    on(event: string, handler: (payload: unknown) => void) {
      rootListeners.set(event, handler);
      return () => rootListeners.delete(event);
    },
    fs: { sandboxMode: undefined },
    systemPrompt: { getSectionOrder: () => 1000 },
  };

  return {
    rootCtx,
    agent,
    registrations,
    registerCounts,
    registerAttempts,
    sections,
    agentListeners,
    rootListeners,
    warnCalls: consoleWarnings.messages,
    builtins,
    get leaseCalls() {
      return leaseCalls;
    },
    get currentLookups() {
      return currentLookups;
    },
    disposeAgent() {
      cleanup?.();
    },
    schemas() {
      return toolsSvc.schemas(agentKey) as string[];
    },
    def(name: string) {
      return toolsSvc.get(name, agentKey) as
        | { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
        | undefined;
    },
    async settled() {
      const deadline = Date.now() + 2000;
      while (sections.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

/** Mount the plugin on a stub host exactly as the harness does. */
async function mount(options: Parameters<typeof createHost>[0], config?: unknown): Promise<Host> {
  const host = createHost(options);
  apply(host.rootCtx as never, config);
  await host.rootListeners.get("agent/created")!({ agent: host.agent });
  await host.settled();
  return host;
}

/** Start the install turn without awaiting its announce promise. */
function mountStarted(options: Parameters<typeof createHost>[0]): Host {
  const host = createHost(options);
  apply(host.rootCtx as never);
  host.rootListeners.get("agent/created")!({ agent: host.agent });
  return host;
}

function registeredNames(host: Host): string[] {
  return [...host.registrations.keys()].sort();
}

/**
 * One fallback event writes exactly one visible line; the substring names which
 * kind, so a probe that goes back to a host logger fails here.
 */
function expectOneFallbackNotice(host: Host, kind: string): void {
  const notices = host.warnCalls.filter((message) => message.includes("preset tool policy"));
  expect(notices, "one visible line per fallback").toHaveLength(1);
  expect(notices[0]).toContain(kind);
}

let consoleWarnings: ConsoleWarnings;

beforeEach(() => {
  clearInstallDiagnosticsForTests();
  consoleWarnings = captureConsoleWarnings();
});

afterEach(() => {
  consoleWarnings.restore();
});

it("marks the main row activated at the production apply seam", () => {
  expect(isInstallRowActivated()).toBe(false);

  const host = createHost({ mode: "preset", preset: { id: "readonly", tools: ["read"] } });
  apply(host.rootCtx as never);

  expect(isInstallRowActivated()).toBe(true);
});

describe("bound-generation preset probe", () => {
  it("reads the generation the agent joined, never the definition's current one", () => {
    const host = createHost({
      mode: "preset",
      preset: { id: "standard", tools: ["read", "edit", "write"] },
      currentTools: [],
    });

    const probe = probeToolset(host.rootCtx as never, host.agent as never);

    expect(probe.presetId).toBe("standard");
    expect(probe.fallback).toBeUndefined();
    expect(probe.toolset).toEqual({
      read: true,
      edit: true,
      strReplaceEditor: false,
      undo: true,
      writeHook: true,
    });
    expect(host.currentLookups).toBe(0);
  });

  it("addresses the agent scope key when the context carries one", () => {
    const scopeKey = {};
    const host = createHost({
      mode: "preset",
      preset: { id: "standard", tools: ["read", "edit"] },
      boundScope: scopeKey,
    });
    (host.agent.ctx as Record<symbol, unknown>)[Symbol("dsh.scope")] = scopeKey;

    const probe = probeToolset(host.rootCtx as never, host.agent as never);

    expect(probe.toolset.edit).toBe(true);
  });

  it("never acquires or releases a preset scope lease", () => {
    const host = createHost({
      mode: "preset",
      preset: { id: "readonly", tools: ["read"] },
    });

    resolveToolset(host.rootCtx as never, host.agent as never);

    expect(host.leaseCalls).toBe(0);
  });

  it("treats an all-declined composition as policy, not a probe failure", () => {
    const host = createHost({
      mode: "preset",
      preset: { id: "readonly", tools: ["read"] },
    });

    const probe = probeToolset(host.rootCtx as never, host.agent as never);

    expect(probe.answers).toEqual({
      readComposed: true,
      readAdmitted: true,
      edit: false,
      strReplaceEditor: false,
      write: false,
    });
    expect(probe.toolset).toEqual({
      read: true,
      edit: false,
      strReplaceEditor: false,
      undo: false,
      writeHook: false,
    });
    expect(probe.fallback).toBeUndefined();
    expect(host.warnCalls).toEqual([]);
  });

  it("falls back to the unconditional set without the agentPresets service", () => {
    const host = createHost({ mode: "service" });

    const probe = probeToolset(host.rootCtx as never, host.agent as never);

    expect(probe.toolset).toEqual(UNCONDITIONAL_TOOLSET);
    expect(probe.fallback).toBe("no-preset-service");
    expectOneFallbackNotice(host, "found no agentPresets service");
  });

  it("falls back to the unconditional set for a preset-free composition", () => {
    const host = createHost({ mode: "preset-free" });

    const probe = probeToolset(host.rootCtx as never, host.agent as never);

    expect(probe.toolset).toEqual(UNCONDITIONAL_TOOLSET);
    expect(probe.fallback).toBe("preset-free");
    expectOneFallbackNotice(host, "found a preset-free composition");
  });

  it("falls back to the unconditional set without a tool registry", () => {
    const host = createHost({
      mode: "no-registry",
      preset: { id: "readonly", tools: ["read"] },
    });

    const probe = probeToolset(host.rootCtx as never, host.agent as never);

    expect(probe.toolset).toEqual(UNCONDITIONAL_TOOLSET);
    expect(probe.fallback).toBe("no-tools-registry");
    expect(probe.presetId).toBe("readonly");
    expectOneFallbackNotice(host, "found no tool registry");
  });

  it("falls back to the unconditional set when the registry read throws", () => {
    const host = createHost({
      mode: "preset",
      preset: { id: "readonly", tools: ["read"] },
      toolsGetThrows: true,
    });

    const probe = probeToolset(host.rootCtx as never, host.agent as never);

    expect(probe.toolset).toEqual(UNCONDITIONAL_TOOLSET);
    expect(probe.fallback).toBe("probe-failed");
    expectOneFallbackNotice(host, "probe failed, installing the full tool set: registry exploded");
  });

  it("falls back to the unconditional set when the preset read throws", () => {
    const host = createHost({
      mode: "preset",
      preset: { id: "readonly", tools: ["read"] },
      composedPresetThrows: true,
    });

    const probe = probeToolset(host.rootCtx as never, host.agent as never);

    expect(probe.toolset).toEqual(UNCONDITIONAL_TOOLSET);
    expect(probe.fallback).toBe("probe-failed");
    expectOneFallbackNotice(host, "probe failed, installing the full tool set: preset resolution");
  });

  it("undo follows edit and str_replace_editor is probed by name", () => {
    const toolset = toolsetFor((name) => ["read", "edit", "str_replace_editor"].includes(name));
    expect(toolset).toEqual({
      read: true,
      edit: true,
      strReplaceEditor: true,
      undo: true,
      writeHook: false,
    });
  });

  it("drops the edit and undo guidance sections when those tools are absent", () => {
    const sections = [
      { name: "tool:read", order: 1100, text: "read" },
      { name: "tool:edit", order: 1300, text: "edit" },
      { name: "tool:undo_last_edit", order: 1310, text: "undo" },
    ];
    const readOnly: HashlineToolset = {
      read: true,
      edit: false,
      strReplaceEditor: false,
      undo: false,
      writeHook: false,
    };
    expect(sectionsForToolset(sections, readOnly).map((section) => section.name)).toEqual([
      "tool:read",
    ]);
    expect(
      sectionsForToolset(sections, { ...readOnly, read: false }).map((section) => section.name),
    ).toEqual([]);
    expect(
      sectionsForToolset(sections, UNCONDITIONAL_TOOLSET).map((section) => section.name),
    ).toEqual(["tool:read", "tool:edit", "tool:undo_last_edit"]);
  });

  it("provide installs the unconditional set without consulting the composition", () => {
    const host = createHost({
      mode: "preset",
      preset: { id: "readonly", tools: ["read"] },
      toolsGetThrows: true,
    });

    const result = probeToolset(host.rootCtx as never, host.agent as never, "provide");

    expect(result.presetId).toBe("readonly");
    expect(result.boundKey).toBe(true);
    expect(result.answers).toBeUndefined();
    expect(result.toolset).toEqual(UNCONDITIONAL_TOOLSET);
    expect(result.fallback).toBeUndefined();
    expect(host.warnCalls).toEqual([]);
  });

  it("reads the policy from config and lets the environment win", () => {
    expect(toolPolicyFrom(undefined, {})).toBe("shadow");
    expect(toolPolicyFrom({ toolPolicy: "provide" }, {})).toBe("provide");
    expect(toolPolicyFrom({ toolPolicy: "bogus" }, {})).toBe("shadow");
    expect(toolPolicyFrom({ toolPolicy: "shadow" }, { [TOOL_POLICY_ENV]: "provide" })).toBe(
      "provide",
    );
    expect(toolPolicyFrom(undefined, { [TOOL_POLICY_ENV]: "SHADOW" })).toBe("shadow");
  });

  it("accepts the unconfigured bundle row cordis validates with undefined", () => {
    expect(Config["~standard"].validate(undefined)).toEqual({ value: { toolPolicy: "shadow" } });
    expect(Config["~standard"].validate({ toolPolicy: "provide" })).toEqual({
      value: { toolPolicy: "provide" },
    });
    expect(Config["~standard"].validate({ toolPolicy: "bogus" })).toHaveProperty("issues");
  });
});

describe("preset toolset policy (install)", () => {
  let cleanup: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const home = await setupTestHome();
    cleanup = home.cleanup;
  });
  afterAll(async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await cleanup?.();
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  });

  it("read-only preset installs exactly the hashline read and no edit guidance", async () => {
    const host = await mount({ mode: "preset", preset: { id: "readonly", tools: ["read"] } });
    expect(registeredNames(host)).toEqual(["read"]);
    expect(host.def("edit")).toBeUndefined();
    expect(host.def("undo_last_edit")).toBeUndefined();
    expect(host.def("str_replace_editor")).toBeUndefined();
    expect(host.sections.map((section) => section.name)).toEqual(["tool:read"]);
    expect(host.agentListeners.has("tools/pre-execute")).toBe(false);
    expect(host.agentListeners.has("tools/post-execute")).toBe(false);
  });

  it("read+edit preset installs read, edit, undo_last_edit and no str_replace_editor", async () => {
    const host = await mount({
      mode: "preset",
      preset: { id: "standard", tools: ["read", "edit"] },
    });
    expect(registeredNames(host)).toEqual(["edit", "read", "undo_last_edit"]);
    expect(host.sections.map((section) => section.name)).toEqual([
      "tool:read",
      "tool:edit",
      "tool:undo_last_edit",
    ]);
  });

  it("read+write preset keeps only the hashline read and the write hook", async () => {
    const host = await mount({
      mode: "preset",
      preset: { id: "writer", tools: ["read", "write"] },
    });
    expect(registeredNames(host)).toEqual(["read"]);
    expect(host.agentListeners.has("tools/pre-execute")).toBe(true);
    expect(host.agentListeners.has("tools/post-execute")).toBe(true);
  });

  it("installs the plugin's read for a preset that composes no tools", async () => {
    const host = await mount({ mode: "preset", preset: { id: "bare", tools: [] } });
    expect(registeredNames(host)).toEqual(["read"]);
    expect(host.def("read")).toBe(host.registrations.get("read"));
    expect(host.schemas()).toContain("read");
  });

  it("declines a composed read the agent's effective view denies", async () => {
    const host = await mount({
      mode: "preset",
      preset: { id: "standard", tools: ["read", "edit"] },
      boundScope: {},
      generationKey: {},
      denied: ["read"],
    });

    expect(registeredNames(host)).toEqual(["edit", "undo_last_edit"]);
    expect(host.sections.map((section) => section.name)).toEqual([
      "tool:edit",
      "tool:undo_last_edit",
    ]);
    expect(host.def("read")).toBeUndefined();
    expect(installDiagnosticFor("agent-1")).toMatchObject({
      read: false,
      probe: {
        readComposed: true,
        readAdmitted: false,
        edit: true,
        strReplaceEditor: false,
        write: false,
      },
    });
  });

  it("keeps read when the same filter denies only edit", async () => {
    const host = await mount({
      mode: "preset",
      preset: { id: "standard", tools: ["read", "edit"] },
      boundScope: {},
      generationKey: {},
      denied: ["edit"],
    });

    expect(registeredNames(host)).toEqual(["read"]);
    expect(host.sections.map((section) => section.name)).toEqual(["tool:read"]);
    expect(host.def("read")).toBeDefined();
    expect(installDiagnosticFor("agent-1")).toMatchObject({
      read: true,
      probe: {
        readComposed: true,
        readAdmitted: true,
        edit: false,
        strReplaceEditor: false,
        write: false,
      },
    });
  });

  it("composes the first schema as the dispatchable set before announce", async () => {
    for (const preset of [
      { id: "readonly", tools: ["read"] },
      { id: "standard", tools: ["read", "edit"] },
    ]) {
      const host = mountStarted({ mode: "preset", preset });
      const first = [...host.schemas()].sort();
      expect(first).toEqual(registeredNames(host));
    }
  });

  it("registers each admitted tool exactly once", async () => {
    const host = await mount({
      mode: "preset",
      preset: { id: "standard", tools: ["read", "edit"] },
    });
    expect([...host.registerCounts.entries()].sort()).toEqual([
      ["edit", 1],
      ["read", 1],
      ["undo_last_edit", 1],
    ]);
    expect([...host.registerAttempts.entries()].sort()).toEqual([
      ["edit", 1],
      ["read", 1],
      ["undo_last_edit", 1],
    ]);
  });

  it("a tools/change on a read-only preset does not resurrect edit or str_replace_editor", async () => {
    const host = await mount({ mode: "preset", preset: { id: "readonly", tools: ["read"] } });
    host.agentListeners.get("tools/change")!();
    await flushMicrotasks();
    expect(registeredNames(host)).toEqual(["read"]);
    expect(host.warnCalls.filter((message) => message.includes("tool state"))).toEqual([]);
    expect(
      consoleWarnings.messages.filter((message) =>
        message.startsWith("dsh-better-edit: tool set "),
      ),
    ).toHaveLength(1);
  });

  it("a preset-free composition installs the same four tools as today", async () => {
    const host = await mount({ mode: "preset-free" });
    expect(registeredNames(host)).toEqual(["edit", "read", "str_replace_editor", "undo_last_edit"]);
  });

  it("a host without the agentPresets service installs the same four tools as today", async () => {
    const host = await mount({ mode: "service" });
    expect(registeredNames(host)).toEqual(["edit", "read", "str_replace_editor", "undo_last_edit"]);
  });

  it("falls back to the unconditional install when the probe throws", async () => {
    const host = await mount({
      mode: "preset",
      preset: { id: "standard", tools: ["read"] },
      toolsGetThrows: true,
    });
    expect(registeredNames(host)).toEqual(["edit", "read", "str_replace_editor", "undo_last_edit"]);
    expectOneFallbackNotice(host, "probe failed, installing the full tool set: registry exploded");
  });

  it("runs the install once per agent when agent/created repeats", async () => {
    const host = createHost({
      mode: "preset",
      preset: { id: "standard", tools: ["read", "edit"] },
    });
    apply(host.rootCtx as never);
    const announced = host.rootListeners.get("agent/created")!;

    await announced({ agent: host.agent });
    await announced({ agent: host.agent });
    await host.settled();

    expect(host.registerAttempts.get("read")).toBe(1);
    expect(host.registerAttempts.get("edit")).toBe(1);
    expect(
      consoleWarnings.messages.filter((message) =>
        message.startsWith("dsh-better-edit: tool set "),
      ),
    ).toHaveLength(1);
  });

  it("disposal leaves no registrations, guidance sections, or watchers", async () => {
    const host = await mount({
      mode: "preset",
      preset: { id: "standard", tools: ["read", "edit"] },
    });
    expect(registeredNames(host)).not.toEqual([]);
    expect(host.sections.length).toBeGreaterThan(0);
    expect(host.agentListeners.size).toBeGreaterThan(0);

    host.disposeAgent();

    expect(registeredNames(host)).toEqual([]);
    expect(host.sections).toEqual([]);
    expect(host.agentListeners.size).toBe(0);
  });

  it("provide installs the full set including edit for a read-only preset", async () => {
    const host = await mount(
      { mode: "preset", preset: { id: "readonly", tools: ["read"] } },
      { toolPolicy: "provide" },
    );
    expect(registeredNames(host)).toEqual(["edit", "read", "str_replace_editor", "undo_last_edit"]);
  });

  it("the environment override behaves like provide", async () => {
    const previous = process.env[TOOL_POLICY_ENV];
    process.env[TOOL_POLICY_ENV] = "provide";
    try {
      const host = await mount({ mode: "preset", preset: { id: "readonly", tools: ["read"] } });
      expect(registeredNames(host)).toEqual([
        "edit",
        "read",
        "str_replace_editor",
        "undo_last_edit",
      ]);
    } finally {
      if (previous === undefined) delete process.env[TOOL_POLICY_ENV];
      else process.env[TOOL_POLICY_ENV] = previous;
    }
  });

  it("emits one structured line naming the install decision", async () => {
    const host = await mount({
      mode: "preset",
      preset: { id: "standard", tools: ["read", "edit"] },
    });

    const prefix = "dsh-better-edit: tool set ";
    const line = consoleWarnings.messages.find((message) => message.startsWith(prefix));
    expect(line).toBeDefined();
    expect(
      host.warnCalls.filter((message) => message.startsWith(prefix)),
      "the record reaches the one visible sink, once",
    ).toHaveLength(1);
    const record = JSON.parse(line!.slice(prefix.length));

    expect(record).toEqual({
      agent: "agent-1",
      preset: "standard",
      boundKey: true,
      policy: "shadow",
      probe: {
        readComposed: true,
        readAdmitted: true,
        edit: true,
        strReplaceEditor: false,
        write: false,
      },
      tools: ["edit", "read", "undo_last_edit"],
      fallback: null,
      read: true,
    });
    expect(installDiagnosticFor("agent-1")).toEqual(record);
    expect(installDiagnostics()).toEqual([record]);
  });

  it("retries a missing read once and logs the install as incomplete", async () => {
    const host = await mount({
      mode: "preset",
      preset: { id: "readonly", tools: ["read"] },
      readRegisterFails: true,
    });

    expect(host.registerAttempts.get("read")).toBe(2);
    expect(host.warnCalls.some((message) => message.includes("install incomplete"))).toBe(true);
    expect(installDiagnosticFor("agent-1")).toMatchObject({ read: false, tools: [] });
  });

  it("resolves the scoped layer by the agent scope key and by the agent object", () => {
    const definition = { name: "edit" };
    const layer = {
      get: (name: string) => (name === "edit" ? definition : undefined),
      data: new Map([["edit", definition]]),
    };
    const agent = { id: "agent-1" };
    const scopeKey = {};

    expect(
      getAgentScopedToolLayer(
        { layers: { scoped: new Map([[scopeKey, { tools: layer }]]) } },
        agent,
        { [Symbol("dsh.scope")]: scopeKey },
      ),
    ).toBe(layer);

    expect(
      getAgentScopedToolLayer(
        { layers: { scoped: new Map([[agent, { tools: layer }]]) } },
        agent,
        {},
      ),
    ).toBe(layer);
  });
});

describe("self-heal gift set follows the installed set", () => {
  function createWatcher(options: { editDef?: object; strReplaceDef?: object }) {
    const readDef = { name: "read" };
    const toolMap = new Map<string, unknown>([["read", readDef]]);
    if (options.editDef) toolMap.set("edit", options.editDef);
    if (options.strReplaceDef) toolMap.set("str_replace_editor", options.strReplaceDef);
    const layer = { get: (name: string) => toolMap.get(name), data: toolMap };
    const agent = { id: "agent-1" };
    const scoped = new Map<unknown, { tools: typeof layer }>([[agent, { tools: layer }]]);
    const warnCalls = consoleWarnings.messages;
    let changeHandler: (() => void) | undefined;
    const agentCtx = {
      tools: {
        register(def: unknown) {
          const definition = def as { name: string };
          toolMap.set(definition.name, def);
          return () => toolMap.delete(definition.name);
        },
      },
      on(_event: string, handler: () => void) {
        changeHandler = handler;
        return () => {
          changeHandler = undefined;
        };
      },
    };
    createSelfHealWatcher({
      agentId: agent.id,
      agent,
      agentCtx: agentCtx as never,
      toolsSvc: { layers: { scoped } },
      hashReadDef: readDef,
      hashEditDef: options.editDef,
      hashStrReplaceDef: options.strReplaceDef,
      healMinIntervalMs: 0,
    });
    return { toolMap, readDef, warnCalls, trigger: () => changeHandler!() };
  }

  it("never heals a tool the install did not pass", async () => {
    const { toolMap, warnCalls, trigger } = createWatcher({});
    toolMap.set("edit", { name: "builtin-edit" });
    toolMap.set("str_replace_editor", { name: "builtin-str-replace" });
    trigger();
    await flushMicrotasks();
    expect(toolMap.get("edit")).toEqual({ name: "builtin-edit" });
    expect(toolMap.get("str_replace_editor")).toEqual({ name: "builtin-str-replace" });
    expect(warnCalls).toEqual([]);
  });

  it("still heals a read takeover while edit is declined", async () => {
    const { toolMap, readDef, warnCalls, trigger } = createWatcher({});
    toolMap.set("read", { name: "builtin-read" });
    trigger();
    await flushMicrotasks();
    expect(toolMap.get("read")).toBe(readDef);
    expect(warnCalls.some((m) => m.includes("read"))).toBe(true);
  });
});
