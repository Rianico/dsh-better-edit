import { afterEach, describe, expect, it, vi } from "vitest";
import { createSelfHealWatcher } from "../../src/self-heal.js";
import { captureConsoleWarnings } from "../support/console-warnings.js";

type Listener = () => void;

interface RetryEntry {
  delayMs: number;
  cancelled: boolean;
  run: () => void;
}

function createMocks(opts?: {
  healMinIntervalMs?: number;
  maxBackoffMs?: number;
  stableWindowMs?: number;
  editDef?: object;
  strReplaceDef?: object;
  undoDef?: object;
  global?: Record<string, unknown>;
  replace?: "installs" | "noop" | "throws";
  realScheduler?: boolean;
  hostShape?: "record" | "definition";
  taggedScopeKey?: object;
}) {
  const hostShape = opts?.hostShape ?? "record";
  const readDef = { name: "read" };
  const editDef = opts?.editDef ?? { name: "edit" };
  const strReplaceDef = opts?.strReplaceDef;
  const undoDef = opts?.undoDef;
  let clock = 0;

  const asStored = (def: unknown): unknown =>
    hostShape === "definition" ? def : { definition: def, when: undefined };
  const storedDefinition = (stored: unknown): unknown => {
    if (hostShape === "definition" || stored === undefined) return stored;
    return (stored as { definition?: unknown }).definition;
  };

  const toolMap = new Map<string, unknown>([
    ["read", asStored(readDef)],
    ["edit", asStored(editDef)],
  ]);
  if (strReplaceDef) toolMap.set("str_replace_editor", asStored(strReplaceDef));
  if (undoDef) toolMap.set("undo_last_edit", asStored(undoDef));
  const liveDef = (name: string): unknown => storedDefinition(toolMap.get(name));
  const layer = {
    get: (name: string) => toolMap.get(name),
    data: toolMap,
  };
  const agent = { id: "agent-1" };
  const scoped = new Map<unknown, { tools: typeof layer }>([[agent, { tools: layer }]]);

  const listeners: Listener[] = [];
  const notify = (): void => {
    for (const listener of listeners) listener();
  };

  const retries: RetryEntry[] = [];
  const scheduleRetry = (delayMs: number, run: () => void): (() => void) => {
    const entry: RetryEntry = { delayMs, cancelled: false, run };
    retries.push(entry);
    return () => {
      entry.cancelled = true;
    };
  };

  let registerCalls = 0;
  let failuresLeft = 0;
  let peerOnFailure: object | undefined;

  const agentCtx = {
    tools: {
      register(def: unknown) {
        registerCalls += 1;
        const definition = def as { name: string };
        if (failuresLeft > 0) {
          failuresLeft -= 1;
          if (peerOnFailure !== undefined) {
            toolMap.set(definition.name, asStored(peerOnFailure));
            notify();
          }
          throw new Error(`tool "${definition.name}" is already registered in this scope`);
        }
        if (toolMap.has(definition.name)) {
          throw new Error(`tool "${definition.name}" is already registered in this scope`);
        }
        if (!scoped.has(agent)) scoped.set(agent, { tools: layer });
        toolMap.set(definition.name, asStored(def));
        notify();
        return () => toolMap.delete(definition.name);
      },
    },
    on(event: string, handler: Listener) {
      if (event !== "tools/change") return () => {};
      listeners.push(handler);
      return () => {
        const index = listeners.indexOf(handler);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
  };
  if (opts?.taggedScopeKey !== undefined) {
    (agentCtx as Record<symbol, unknown>)[Symbol("dsh.scope")] = opts.taggedScopeKey;
  }

  const toolsSvc: Record<string, unknown> = {
    layers: { scoped },
    get(name: string, scope?: unknown) {
      if (scope === agent) return liveDef(name) ?? opts?.global?.[name];
      return opts?.global?.[name];
    },
  };
  const replaceScopes: unknown[] = [];
  if (opts?.replace === "installs") {
    toolsSvc.replace = (def: unknown, scope?: unknown) => {
      replaceScopes.push(scope);
      toolMap.set((def as { name: string }).name, asStored(def));
      notify();
    };
  } else if (opts?.replace === "noop") {
    toolsSvc.replace = () => {};
  } else if (opts?.replace === "throws") {
    toolsSvc.replace = () => {
      throw new Error("replace refused");
    };
  }

  const warnHooks: Array<(message: string) => void> = [];
  const consoleWarnings = captureConsoleWarnings((message) => {
    for (const hook of warnHooks) hook(message);
  });
  const warnCalls = consoleWarnings.messages;

  const stop = createSelfHealWatcher({
    agentId: agent.id,
    agent,
    agentCtx: agentCtx as unknown as {
      tools: { register(def: unknown): () => void };
      on(event: string, handler: () => void): () => void;
    },
    toolsSvc,
    hashReadDef: readDef,
    hashEditDef: editDef,
    ...(strReplaceDef !== undefined ? { hashStrReplaceDef: strReplaceDef } : {}),
    ...(undoDef !== undefined ? { hashUndoDef: undoDef } : {}),
    healMinIntervalMs: opts?.healMinIntervalMs ?? 0,
    ...(opts?.maxBackoffMs !== undefined ? { maxBackoffMs: opts.maxBackoffMs } : {}),
    ...(opts?.stableWindowMs !== undefined ? { stableWindowMs: opts.stableWindowMs } : {}),
    ...(opts?.realScheduler ? {} : { now: () => clock, scheduleRetry }),
  });

  const takeOver = (name: string, def: unknown): void => {
    toolMap.set(name, asStored(def));
    notify();
  };

  const takeOverConditional = (name: string, def: unknown): void => {
    toolMap.set(name, { definition: def, when: () => true });
    notify();
  };

  const idleChange = (): void => notify();

  const dropLayer = (): void => {
    toolMap.clear();
    scoped.delete(agent);
    notify();
  };

  const takeOverAll = (entries: ReadonlyArray<readonly [string, unknown]>): void => {
    for (const [name, def] of entries) toolMap.set(name, asStored(def));
    notify();
  };

  const remove = (name: string): void => {
    toolMap.delete(name);
    notify();
  };

  const states = () =>
    warnCalls
      .filter((message) => message.includes("tool state"))
      .map((message) => {
        const start = message.indexOf("{");
        return JSON.parse(message.slice(start, message.lastIndexOf("}") + 1)) as Record<
          string,
          unknown
        >;
      });

  return {
    readDef,
    editDef,
    strReplaceDef,
    undoDef,
    toolMap,
    liveDef,
    entry: (name: string) => toolMap.get(name),
    warnCalls,
    states,
    agent,
    scoped,
    takeOver,
    takeOverConditional,
    takeOverAll,
    remove,
    idleChange,
    dropLayer,
    stop,
    replaceScopes,
    retries,
    global: opts?.global,
    observe(handler: Listener) {
      listeners.push(handler);
    },
    onWarn(hook: (message: string) => void) {
      warnHooks.push(hook);
    },
    advance(ms: number) {
      clock += ms;
    },
    failNextRegistrations(count: number, peer?: object) {
      failuresLeft = count;
      peerOnFailure = peer;
    },
    get registerCalls() {
      return registerCalls;
    },
    get clock() {
      return clock;
    },
  };
}

function healBackoffs(states: ReadonlyArray<Record<string, unknown>>): number[] {
  return states.filter((state) => state.gap === false).map((state) => state.backoffMs as number);
}

describe("self-heal watcher", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it("restores edit after external takeover and reports the plugin as active", () => {
    const mocks = createMocks();
    mocks.takeOver("edit", { name: "builtin-edit" });

    expect(mocks.liveDef("edit")).toBe(mocks.editDef);
    const plugin = mocks.states().find((state) => state.tool === "edit");
    expect(plugin).toMatchObject({ agent: "agent-1", active: "plugin", gap: false });
    expect(mocks.warnCalls, "one visible line for one transition").toHaveLength(1);
    expect(mocks.warnCalls[0]).toContain("dsh-better-edit: tool state");
  });

  it("classifies tools through the raw-agent view even when the ctx carries a tagged scope key", () => {
    const mocks = createMocks({
      taggedScopeKey: { id: "tagged" },
      global: { read: { name: "global-read" }, edit: { name: "global-edit" } },
    });
    mocks.idleChange();
    expect(mocks.registerCalls).toBe(0);
    expect(mocks.warnCalls).toHaveLength(0);
  });

  it("heals every owned tool taken over in one turn", () => {
    const strReplaceDef = { name: "str_replace_editor" };
    const mocks = createMocks({ strReplaceDef });

    mocks.takeOverAll([
      ["read", { name: "builtin-read" }],
      ["edit", { name: "builtin-edit" }],
    ]);

    expect(mocks.registerCalls).toBe(2);
    expect(mocks.liveDef("read")).toBe(mocks.readDef);
    expect(mocks.liveDef("edit")).toBe(mocks.editDef);
    const plugins = mocks.states().filter((state) => state.active === "plugin");
    expect(plugins.map((state) => state.tool).sort()).toEqual(["edit", "read"]);
  });

  it("coalesces the nested change a heal itself emits — one heal, no duplicate register", () => {
    const mocks = createMocks();
    mocks.takeOver("edit", { name: "builtin-edit" });

    expect(mocks.registerCalls).toBe(1);
    expect(mocks.states().filter((state) => state.active === "plugin")).toHaveLength(1);
  });

  it("short-circuits when every owned tool is present — no log and no re-register", () => {
    const mocks = createMocks();

    expect(mocks.registerCalls).toBe(0);
    expect(mocks.warnCalls).toEqual([]);
  });

  it("grows the backoff on each heal and reports one state line per transition", () => {
    const mocks = createMocks({
      healMinIntervalMs: 10,
      maxBackoffMs: 1000,
      stableWindowMs: 10_000,
    });

    mocks.takeOver("edit", { name: "builtin-edit" });
    mocks.advance(10);
    mocks.takeOver("edit", { name: "builtin-edit" });
    mocks.advance(20);
    mocks.takeOver("edit", { name: "builtin-edit" });

    expect(mocks.liveDef("edit")).toBe(mocks.editDef);
    expect(healBackoffs(mocks.states())).toEqual([10, 20, 40]);
  });

  it("caps the backoff and never disables", () => {
    const mocks = createMocks({ healMinIntervalMs: 10, maxBackoffMs: 25, stableWindowMs: 10_000 });

    mocks.takeOver("edit", { name: "builtin-edit" });
    mocks.advance(10);
    mocks.takeOver("edit", { name: "builtin-edit" });
    mocks.advance(30);
    mocks.takeOver("edit", { name: "builtin-edit" });
    mocks.advance(55);
    mocks.takeOver("edit", { name: "builtin-edit" });

    expect(mocks.liveDef("edit")).toBe(mocks.editDef);
    expect(healBackoffs(mocks.states())).toEqual([10, 20, 25, 25]);
    expect(mocks.warnCalls.some((message) => message.includes("self-heal disabled"))).toBe(false);
  });

  it("resets the backoff after a stable window at the next takeover", () => {
    const mocks = createMocks({ healMinIntervalMs: 20, maxBackoffMs: 10_000, stableWindowMs: 30 });

    mocks.takeOver("edit", { name: "builtin-edit" });
    mocks.advance(20);
    mocks.takeOver("edit", { name: "builtin-edit" });
    mocks.advance(35);
    mocks.takeOver("edit", { name: "builtin-edit" });

    expect(mocks.liveDef("edit")).toBe(mocks.editDef);
    expect(healBackoffs(mocks.states())).toEqual([20, 40, 20]);
  });

  it("schedules one retry for a suppressed heal and admits it when the timer fires", () => {
    const mocks = createMocks({ healMinIntervalMs: 10, stableWindowMs: 10_000 });

    mocks.takeOver("edit", { name: "builtin-edit" });
    mocks.advance(2);
    const intruder = { name: "second-intruder" };
    mocks.takeOver("edit", intruder);

    expect(mocks.liveDef("edit")).toBe(intruder);
    const gap = mocks.states().find((state) => state.gap === true);
    expect(gap).toMatchObject({ tool: "edit", active: "builtin", backoffMs: 10, retryInMs: 8 });
    expect(mocks.retries).toHaveLength(1);
    expect(mocks.retries[0]!.delayMs).toBe(8);

    mocks.advance(8);
    mocks.retries[0]!.run();

    expect(mocks.liveDef("edit")).toBe(mocks.editDef);
    expect(mocks.states().filter((state) => state.active === "plugin").length).toBe(2);
  });

  it("clears the scheduled retry when a change heals first", () => {
    const mocks = createMocks({ healMinIntervalMs: 10, stableWindowMs: 10_000 });

    mocks.takeOver("edit", { name: "builtin-edit" });
    mocks.advance(2);
    mocks.takeOver("edit", { name: "builtin-edit" });
    expect(mocks.retries).toHaveLength(1);
    expect(mocks.retries[0]!.cancelled).toBe(false);

    mocks.advance(8);
    mocks.takeOver("edit", { name: "builtin-edit" });

    expect(mocks.liveDef("edit")).toBe(mocks.editDef);
    expect(mocks.retries[0]!.cancelled).toBe(true);
  });

  it("clears the scheduled retry on dispose", () => {
    const mocks = createMocks({ healMinIntervalMs: 10, stableWindowMs: 10_000 });
    mocks.takeOver("edit", { name: "builtin-edit" });
    mocks.advance(2);
    mocks.takeOver("edit", { name: "builtin-edit" });

    expect(mocks.retries).toHaveLength(1);
    mocks.stop();
    expect(mocks.retries[0]!.cancelled).toBe(true);
  });

  it("restores the previous definition when a refused registration leaves the name empty", () => {
    const mocks = createMocks({ healMinIntervalMs: 10, stableWindowMs: 10_000 });
    mocks.failNextRegistrations(1);
    const intruder = { name: "builtin-edit" };
    mocks.takeOver("edit", intruder);

    expect(mocks.liveDef("edit")).toBe(intruder);
    const failed = mocks.states().find((state) => state.active === "builtin");
    expect(failed).toMatchObject({ tool: "edit", active: "builtin", gap: false });
    const failures = mocks.warnCalls.filter((message) => message.includes("self-heal failed"));
    expect(failures, "one visible line for one failed heal").toHaveLength(1);
    expect(failures[0]).toContain("self-heal failed for agent agent-1");
    expect(failures[0]).toContain("Rianico/dsh-better-edit#43");
  });

  it("never clobbers a peer definition that appeared during a refused registration", () => {
    const mocks = createMocks({ healMinIntervalMs: 10, stableWindowMs: 10_000 });
    const peer = { name: "peer-edit" };
    mocks.failNextRegistrations(1, peer);
    mocks.takeOver("edit", { name: "builtin-edit" });

    expect(mocks.liveDef("edit")).toBe(peer);
    const state = mocks.states().find((entry) => entry.active === "builtin");
    expect(state).toBeDefined();
  });

  it("classifies an inherited built-in as builtin, not unregistered", () => {
    const globalEdit = { name: "global-edit" };
    const mocks = createMocks({
      healMinIntervalMs: 10,
      stableWindowMs: 10_000,
      global: { edit: globalEdit },
    });
    mocks.failNextRegistrations(1);
    mocks.remove("edit");

    expect(mocks.toolMap.has("edit")).toBe(false);
    const state = mocks.states().find((entry) => entry.tool === "edit" && entry.gap === false);
    expect(state).toMatchObject({ active: "builtin" });
  });

  it("uses the host replace seam when it actually installs the definition", () => {
    const mocks = createMocks({ replace: "installs" });
    const snapshots: boolean[] = [];
    mocks.observe(() => snapshots.push(mocks.liveDef("edit") === mocks.editDef));

    mocks.takeOver("edit", { name: "builtin-edit" });

    expect(mocks.liveDef("edit")).toBe(mocks.editDef);
    expect(mocks.registerCalls).toBe(0);
    expect(snapshots.length).toBeGreaterThan(0);
    expect(snapshots.every(Boolean)).toBe(true);
  });

  it("falls back to reclaim + register when the host replace is a no-op", () => {
    const mocks = createMocks({ replace: "noop" });
    mocks.takeOver("edit", { name: "builtin-edit" });

    expect(mocks.registerCalls).toBe(1);
    expect(mocks.liveDef("edit")).toBe(mocks.editDef);
  });

  it("falls back to reclaim + register when the host replace throws", () => {
    const mocks = createMocks({ replace: "throws" });
    mocks.takeOver("edit", { name: "builtin-edit" });

    expect(mocks.registerCalls).toBe(1);
    expect(mocks.liveDef("edit")).toBe(mocks.editDef);
  });

  it("heals inside the change turn — a post-handler observer never sees the owned tool missing", () => {
    const mocks = createMocks();
    const snapshots: boolean[] = [];
    mocks.observe(() => snapshots.push(mocks.liveDef("edit") === mocks.editDef));

    mocks.takeOver("edit", { name: "builtin-edit" });

    expect(snapshots.length).toBeGreaterThan(0);
    expect(snapshots.every(Boolean)).toBe(true);
  });

  it("never heals a tool the install did not pass", () => {
    const mocks = createMocks();
    mocks.takeOver("str_replace_editor", { name: "builtin-str-replace" });

    expect(mocks.liveDef("str_replace_editor")).toEqual({ name: "builtin-str-replace" });
    expect(mocks.warnCalls).toEqual([]);
  });

  it("degrades gracefully when the layers accessor throws", () => {
    const consoleWarnings = captureConsoleWarnings();
    const listener: { current?: () => void } = {};
    const throwingSvc = {
      get layers(): never {
        throw new Error("boom layers");
      },
    };
    createSelfHealWatcher({
      agentId: "agent-2",
      agent: { id: "agent-2" },
      agentCtx: {
        tools: {
          register() {
            return () => {};
          },
        },
        on(_event: string, handler: () => void) {
          listener.current = handler;
          return () => {};
        },
      },
      toolsSvc: throwingSvc,
      hashReadDef: { name: "read" },
      healMinIntervalMs: 0,
      scheduleRetry: () => () => {},
    });
    listener.current!();
    expect(
      consoleWarnings.messages.some((m) => m.includes("self-heal failed") && m.includes("agent-2")),
    ).toBe(true);
  });

  it("the disposer removes the listener — further takeovers are ignored", () => {
    const mocks = createMocks();
    const editDef = mocks.editDef;
    mocks.stop();
    mocks.takeOver("edit", { name: "builtin-edit" });

    expect(mocks.liveDef("edit")).toEqual({ name: "builtin-edit" });
    expect(mocks.warnCalls.length).toBe(0);
    expect(editDef).toBeDefined();
  });

  it("an idle change logs nothing and does not disturb the backoff", () => {
    const mocks = createMocks({ healMinIntervalMs: 10, stableWindowMs: 10_000 });

    mocks.idleChange();

    expect(mocks.states()).toEqual([]);
    mocks.takeOver("edit", { name: "builtin-edit" });
    expect(mocks.liveDef("edit")).toBe(mocks.editDef);
    expect(healBackoffs(mocks.states())).toEqual([10]);
  });

  it("heals into a re-created agent layer after a stale disposer emptied it", () => {
    const mocks = createMocks();

    mocks.dropLayer();

    expect(mocks.liveDef("edit")).toBe(mocks.editDef);
    expect(mocks.liveDef("read")).toBe(mocks.readDef);
    expect(mocks.scoped.has(mocks.agent)).toBe(true);
  });

  it("watches undo_last_edit like the rest of the installed set", () => {
    const undoDef = { name: "undo_last_edit" };
    const mocks = createMocks({ undoDef });

    mocks.takeOver("undo_last_edit", { name: "builtin-undo" });

    expect(mocks.liveDef("undo_last_edit")).toBe(undoDef);
    const state = mocks.states().find((entry) => entry.tool === "undo_last_edit");
    expect(state).toMatchObject({ active: "plugin" });
  });

  it("resets the backoff after a long suppression and cancels the armed retry", () => {
    const mocks = createMocks({ healMinIntervalMs: 10, stableWindowMs: 30 });

    mocks.takeOver("edit", { name: "builtin-edit" });
    mocks.advance(2);
    mocks.takeOver("edit", { name: "second-intruder" });
    expect(mocks.retries).toHaveLength(1);

    mocks.advance(38);
    mocks.takeOver("edit", { name: "third-intruder" });

    expect(mocks.retries[0]!.cancelled).toBe(true);
    expect(mocks.liveDef("edit")).toBe(mocks.editDef);
    expect(healBackoffs(mocks.states())).toEqual([10, 10]);
  });

  it("dedupes the retry timer across suppressed changes", () => {
    const mocks = createMocks({ healMinIntervalMs: 10, stableWindowMs: 10_000 });

    mocks.takeOver("edit", { name: "builtin-edit" });
    mocks.advance(2);
    mocks.takeOver("edit", { name: "intruder-a" });
    mocks.advance(1);
    mocks.takeOver("edit", { name: "intruder-b" });

    expect(mocks.retries).toHaveLength(1);
  });

  it("passes the agent scope to the host replace seam", () => {
    const mocks = createMocks({ replace: "installs" });
    mocks.takeOver("edit", { name: "builtin-edit" });

    expect(mocks.liveDef("edit")).toBe(mocks.editDef);
    expect(mocks.replaceScopes).toEqual([mocks.agent]);
  });

  it("clears the timer handle when the retry fires so a later suppression can re-arm", () => {
    const mocks = createMocks({ healMinIntervalMs: 10, stableWindowMs: 10_000 });

    mocks.takeOver("edit", { name: "builtin-edit" });
    mocks.advance(2);
    mocks.takeOver("edit", { name: "intruder-a" });
    expect(mocks.retries).toHaveLength(1);

    mocks.retries[0]!.run();

    expect(mocks.retries).toHaveLength(2);
  });

  it("defaults to a real timer and heals when it fires", async () => {
    const mocks = createMocks({
      healMinIntervalMs: 20,
      stableWindowMs: 10_000,
      realScheduler: true,
    });
    const intruder = { name: "intruder" };

    mocks.takeOver("edit", { name: "builtin-edit" });
    mocks.takeOver("edit", intruder);
    expect(mocks.liveDef("edit")).toBe(intruder);
    expect(mocks.retries).toEqual([]);

    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(mocks.liveDef("edit")).toBe(mocks.editDef);
  });

  it("does not arm a retry after a re-entrant dispose", () => {
    const mocks = createMocks({ healMinIntervalMs: 10, stableWindowMs: 10_000 });

    mocks.takeOver("edit", { name: "builtin-edit" });
    mocks.advance(2);
    mocks.onWarn(() => mocks.stop());
    mocks.takeOver("edit", { name: "intruder" });

    expect(mocks.retries).toHaveLength(0);
  });

  it("a stable reset cancels an armed retry even when the name is already healed", () => {
    const mocks = createMocks({ healMinIntervalMs: 10, stableWindowMs: 30 });

    mocks.takeOver("edit", { name: "builtin-edit" });
    mocks.advance(2);
    mocks.takeOver("edit", { name: "intruder" });
    expect(mocks.retries).toHaveLength(1);

    mocks.advance(38);
    mocks.takeOver("edit", mocks.editDef);

    expect(mocks.retries[0]!.cancelled).toBe(true);
  });

  it("re-registers nothing on an unrelated change to a record-shaped host", () => {
    const mocks = createMocks();
    const readEntry = mocks.entry("read");
    const editEntry = mocks.entry("edit");

    mocks.idleChange();

    expect(mocks.registerCalls).toBe(0);
    expect(mocks.warnCalls).toEqual([]);
    expect(mocks.entry("read")).toBe(readEntry);
    expect(mocks.entry("edit")).toBe(editEntry);
    expect(mocks.entry("read")).toEqual({ definition: mocks.readDef, when: undefined });
  });

  it("classifies a plugin-owned registration record as plugin while healing a sibling", () => {
    const mocks = createMocks();
    const readEntry = mocks.entry("read");

    mocks.takeOver("edit", { name: "builtin-edit" });

    expect(mocks.registerCalls).toBe(1);
    expect(mocks.entry("read")).toBe(readEntry);
    expect(mocks.states().map((state) => state.tool)).toEqual(["edit"]);
    expect(mocks.states()[0]).toMatchObject({ active: "plugin" });
    expect(mocks.warnCalls.some((message) => message.includes('"tool":"read"'))).toBe(false);
  });

  it("heals a record-shaped takeover by the definition inside it, storing a record again", () => {
    const mocks = createMocks();
    const intruder = { name: "builtin-edit" };

    mocks.takeOver("edit", intruder);

    expect(mocks.liveDef("edit")).toBe(mocks.editDef);
    expect(mocks.entry("edit")).toEqual({ definition: mocks.editDef, when: undefined });
    expect(mocks.registerCalls).toBe(1);
    expect(mocks.states()).toContainEqual(
      expect.objectContaining({ tool: "edit", active: "plugin" }),
    );
  });

  it("restores the raw record, not the definition, when a refused registration leaves the name empty", () => {
    const mocks = createMocks({ healMinIntervalMs: 10, stableWindowMs: 10_000 });
    mocks.failNextRegistrations(1);
    const intruder = { name: "builtin-edit" };

    mocks.takeOver("edit", intruder);

    expect(mocks.entry("edit")).toEqual({ definition: intruder, when: undefined });
    expect(mocks.liveDef("edit")).toBe(intruder);
    expect(mocks.states()).toContainEqual(
      expect.objectContaining({ tool: "edit", active: "builtin" }),
    );
  });

  it("still heals and reports on a definition-shaped host", () => {
    const mocks = createMocks({ hostShape: "definition" });

    mocks.idleChange();
    expect(mocks.registerCalls).toBe(0);

    mocks.takeOver("edit", { name: "builtin-edit" });

    expect(mocks.entry("edit")).toBe(mocks.editDef);
    expect(mocks.liveDef("edit")).toBe(mocks.editDef);
    expect(mocks.registerCalls).toBe(1);
    expect(mocks.states()).toContainEqual(
      expect.objectContaining({ tool: "edit", active: "plugin" }),
    );
  });

  it("treats a conditional record wrapping our definition as a takeover", () => {
    const mocks = createMocks();

    mocks.takeOverConditional("edit", mocks.editDef);

    expect(mocks.registerCalls).toBe(1);
    expect(mocks.entry("edit")).toEqual({ definition: mocks.editDef, when: undefined });
    expect(mocks.states()).toContainEqual(
      expect.objectContaining({ tool: "edit", active: "plugin" }),
    );
  });
});
