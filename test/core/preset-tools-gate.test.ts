import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { apply } from "../../src/index.js";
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

/** Two microtask ticks — settle the promise the async install tail may resolve. */
function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => queueMicrotask(() => queueMicrotask(resolve)));
}

type HostMode = "service" | "preset-free" | "preset" | "no-registry" | "throws" | "gated";

interface PresetFixture {
  id: string;
  tools: readonly string[];
}

interface Host {
  rootCtx: unknown;
  agent: { id: string; ctx?: unknown };
  registrations: Map<string, unknown>;
  sections: Array<{ name: string; order: number; text: string }>;
  agentListeners: Map<string, () => void>;
  rootListeners: Map<string, (payload: unknown) => void>;
  leaseCalls: number;
  currentLookups: number;
  warnCalls: string[];
  builtins: Map<string, unknown>;
  release(): void;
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
  builtinEdit?: boolean;
  currentTools?: readonly string[];
}): Host {
  const registrations = new Map<string, unknown>();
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
  scopedLayers.set(agent, { tools: agentLayer });

  const boundTools = new Map<string, unknown>(
    (options.preset?.tools ?? []).map((name) => [name, { name: `preset-${name}` }]),
  );
  const currentTools = new Map<string, unknown>(
    (options.currentTools ?? []).map((name) => [name, { name: `current-${name}` }]),
  );
  const currentKey = { current: options.preset?.id };
  let currentLookups = 0;
  let leaseCalls = 0;

  const toolsSvc = {
    get(name: string, scope?: unknown) {
      if (options.toolsGetThrows) throw new Error("registry exploded");
      if (scope === agent)
        return agentLayer.get(name) ?? boundTools.get(name) ?? builtins.get(name);
      if (scope === currentKey) {
        currentLookups += 1;
        return currentTools.get(name);
      }
      return agentLayer.get(name) ?? builtins.get(name);
    },
    schemas(scope?: unknown) {
      const merged = new Map(builtins);
      if (scope === agent)
        for (const name of boundTools.keys()) merged.set(name, boundTools.get(name));
      for (const name of agentLayer.data.keys()) merged.set(name, agentLayer.get(name));
      return [...merged.keys()];
    },
    layers: { scoped: scopedLayers },
  };

  const presetsSvc =
    options.mode === "service"
      ? undefined
      : {
          composedPreset: () => (options.mode === "preset-free" ? undefined : options.preset!.id),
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
  const effects: Array<Promise<unknown>> = [];

  const agentCtx = {
    tools: {
      register(def: { name: string }) {
        registrations.set(def.name, def);
        return () => registrations.delete(def.name);
      },
    },
    systemPrompt: {
      section(section: { name: string; order: number; text: string }) {
        sections.push(section);
        return () => {};
      },
      getSectionOrder: () => 1000,
    },
    on(event: string, handler: () => void) {
      agentListeners.set(event, handler);
      return () => agentListeners.delete(event);
    },
    effect(fn: () => unknown) {
      effects.push(Promise.resolve(fn()));
      return () => {};
    },
  };
  agent.ctx = agentCtx;

  const warnCalls: string[] = [];
  const rootCtx = {
    logger: {
      warn(message: string) {
        warnCalls.push(message);
      },
      error() {},
      info() {},
      debug() {},
    },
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
    sections,
    agentListeners,
    rootListeners,
    warnCalls,
    builtins,
    get leaseCalls() {
      return leaseCalls;
    },
    get currentLookups() {
      return currentLookups;
    },
    release() {},
    schemas() {
      return toolsSvc.schemas(agent) as string[];
    },
    def(name: string) {
      return toolsSvc.get(name, agent) as
        | { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
        | undefined;
    },
    async settled() {
      await Promise.all(effects);
      const deadline = Date.now() + 2000;
      while (sections.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

/** Mount the plugin on a stub host exactly as the harness does. */
async function mount(options: Parameters<typeof createHost>[0]): Promise<Host> {
  const host = createHost(options);
  apply(host.rootCtx as never);
  host.rootListeners.get("agent/created")!({ agent: host.agent });
  await host.settled();
  return host;
}

/** Mount the plugin and stop before the preset probe settles. */
function mountStarted(options: Parameters<typeof createHost>[0]): Host {
  const host = createHost(options);
  apply(host.rootCtx as never);
  host.rootListeners.get("agent/created")!({ agent: host.agent });
  return host;
}

function registeredNames(host: Host): string[] {
  return [...host.registrations.keys()].sort();
}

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
      edit: true,
      strReplaceEditor: false,
      undo: true,
      writeHook: true,
    });
    expect(host.currentLookups).toBe(0);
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

    expect(probe.answers).toEqual({ edit: false, strReplaceEditor: false, write: false });
    expect(probe.toolset).toEqual({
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
    expect(host.warnCalls.some((message) => message.includes("preset tool policy"))).toBe(true);
  });

  it("falls back to the unconditional set for a preset-free composition", () => {
    const host = createHost({ mode: "preset-free" });

    const probe = probeToolset(host.rootCtx as never, host.agent as never);

    expect(probe.toolset).toEqual(UNCONDITIONAL_TOOLSET);
    expect(probe.fallback).toBe("preset-free");
    expect(host.warnCalls.some((message) => message.includes("preset tool policy"))).toBe(true);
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
    expect(host.warnCalls.some((message) => message.includes("preset tool policy"))).toBe(true);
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
    expect(host.warnCalls.some((message) => message.includes("preset tool policy"))).toBe(true);
  });

  it("undo follows edit and str_replace_editor is probed by name", () => {
    const toolset = toolsetFor((name) => ["read", "edit", "str_replace_editor"].includes(name));
    expect(toolset).toEqual({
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
      edit: false,
      strReplaceEditor: false,
      undo: false,
      writeHook: false,
    };
    expect(sectionsForToolset(sections, readOnly).map((section) => section.name)).toEqual([
      "tool:read",
    ]);
    expect(
      sectionsForToolset(sections, UNCONDITIONAL_TOOLSET).map((section) => section.name),
    ).toEqual(["tool:read", "tool:edit", "tool:undo_last_edit"]);
  });
});

describe("preset toolset policy (install gate)", () => {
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

  it("a tools/change on a read-only preset does not resurrect edit or str_replace_editor", async () => {
    const host = await mount({ mode: "preset", preset: { id: "readonly", tools: ["read"] } });
    host.agentListeners.get("tools/change")!();
    await flushMicrotasks();
    expect(registeredNames(host)).toEqual(["read"]);
    expect(host.warnCalls).toEqual([]);
  });

  it("a preset-free composition installs the same four tools as today", async () => {
    const host = await mount({ mode: "preset-free" });
    expect(registeredNames(host)).toEqual(["edit", "read", "str_replace_editor", "undo_last_edit"]);
  });

  it("a host without the agentPresets service installs the same four tools as today", async () => {
    const host = await mount({ mode: "service" });
    expect(registeredNames(host)).toEqual(["edit", "read", "str_replace_editor", "undo_last_edit"]);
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
    const warnCalls: string[] = [];
    const rootCtx = {
      logger: {
        warn(message: string) {
          warnCalls.push(message);
        },
        error() {},
      },
      get() {
        return undefined;
      },
    };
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
      rootCtx,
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

describe("preset toolset policy (synchronous claim)", () => {
  it("names the plugin edit in the first composed schema and dispatches it after settle", async () => {
    const host = mountStarted({
      mode: "gated",
      preset: { id: "standard", tools: ["read", "edit"] },
    });
    const claimed = host.registrations.get("edit");
    expect(claimed).toBeDefined();
    expect(host.schemas()).toContain("edit");
    expect(host.def("edit")).toBe(claimed);

    const pending = await host
      .def("edit")!
      .execute({}, {} as never)
      .catch((error: Error) => error);
    expect(String((pending as Error).message)).toMatch(/preset policy check/);

    host.release();
    await host.settled();
    expect(registeredNames(host)).toEqual(["edit", "read", "undo_last_edit"]);

    const dispatched = await host
      .def("edit")!
      .execute({}, {} as never)
      .catch((error: Error) => error);
    expect(String((dispatched as Error).message)).toMatch(/\[E_[A-Z_]+\]/);
    expect(String((dispatched as Error).message)).not.toMatch(
      /preset policy check|does not include edit/,
    );
  });

  it("refuses the transient edit on a read-only preset", async () => {
    const host = mountStarted({
      mode: "gated",
      preset: { id: "readonly", tools: ["read"] },
    });
    expect(host.registrations.get("edit")).toBeDefined();
    expect(host.schemas()).toContain("edit");

    const guarded = await host
      .def("edit")!
      .execute({}, {} as never)
      .catch((error: Error) => error);
    expect(String((guarded as Error).message)).toMatch(/preset policy check/);

    host.release();
    await host.settled();
    expect(registeredNames(host)).toEqual(["read"]);
  });

  it("resolves every name the reconciled schema lists", async () => {
    const host = mountStarted({
      mode: "gated",
      preset: { id: "standard", tools: ["read", "edit"] },
    });
    host.release();
    await host.settled();

    for (const name of host.schemas()) {
      const definition = host.def(name);
      expect(definition, name).toBeDefined();
      if (name !== "edit" && name !== "undo_last_edit") continue;
      const outcome = await definition!.execute({}, {} as never).catch((error: Error) => error);
      expect(String((outcome as Error).message)).not.toMatch(/unknown tool|preset policy check/);
    }
  });

  it("falls back to the unconditional install when the probe throws", async () => {
    const host = await mount({
      mode: "preset",
      preset: { id: "standard", tools: ["read"] },
      toolsGetThrows: true,
    });
    expect(registeredNames(host)).toEqual(["edit", "read", "str_replace_editor", "undo_last_edit"]);
    expect(host.warnCalls.some((message) => message.includes("preset tool policy"))).toBe(true);
  });

  it("reconcile leaves a peer definition that took the claimed name", async () => {
    const host = mountStarted({ mode: "gated", preset: { id: "readonly", tools: ["read"] } });
    const peer = { name: "edit", execute: async () => ({ ok: "peer" }) };
    host.registrations.set("edit", peer);

    host.release();
    await host.settled();

    expect(host.registrations.get("edit")).toBe(peer);
    expect(registeredNames(host)).toEqual(["edit", "read"]);
  });
});
