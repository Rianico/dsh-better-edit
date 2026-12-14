import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/** Fault-injection flag: the mock below reads it when the install builds `edit`. */
const faults = vi.hoisted(() => ({ buildEditToolThrows: false }));

/** Every `createSelfHealWatcher` call, so the identity anchor can be audited. */
const watcherCalls = vi.hoisted(() => ({ options: [] as Array<Record<string, unknown>> }));

vi.mock("../../src/tool-edit.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/tool-edit.js")>();
  return {
    ...actual,
    buildEditTool: (...args: Parameters<typeof actual.buildEditTool>) => {
      if (faults.buildEditToolThrows) throw new Error("edit tool factory exploded");
      return actual.buildEditTool(...args);
    },
  };
});

vi.mock("../../src/self-heal.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/self-heal.js")>();
  return {
    ...actual,
    createSelfHealWatcher: (options: Parameters<typeof actual.createSelfHealWatcher>[0]) => {
      watcherCalls.options.push(options as unknown as Record<string, unknown>);
      return actual.createSelfHealWatcher(options);
    },
  };
});

import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";

import { ensurePresetGuidance, renderSectionDefault } from "../../src/guidance.js";
import { bindScopeParent } from "@deepseek-ai/dsh-scope";

import { apply } from "../../src/index.js";
import { setupTestHome } from "../support/fixtures.js";
import { captureConsoleWarnings, type ConsoleWarnings } from "../support/console-warnings.js";

/** The plugin shared home the boot-time guidance materializer writes into. */
function pluginHome(): string {
  return join(resolveDshHome(), "plugins", "dsh-better-edit");
}

/** Poll a predicate every 1ms until it holds or the deadline passes. */
async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  what: string,
  deadlineMs = 2000,
): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`timed out after ${deadlineMs}ms waiting for ${what}`);
}

/** The layer shape the DSH registry exposes through `tools.layers.scoped`. */
interface ScopedLayer {
  get(name: string): unknown;
  data: LayerData;
}

/** A layer data map that records deletes, so a blind reclaim is observable. */
class LayerData extends Map<string, unknown> {
  readonly deleteCalls: string[] = [];
  override delete(name: string): boolean {
    this.deleteCalls.push(name);
    return super.delete(name);
  }
}

interface RegisterFailure {
  name: string;
  message: string;
}

interface HostOptions {
  /** Fail one `register` call with a non-collision error (no occupied entry). */
  registerFailure?: RegisterFailure;
  /** Present a bound preset that composes `read`+`edit` while the agent view denies `read`. */
  declinedRead?: { generationKey: object; agentKey: object };
  /** Fault switch for the guidance registration the install closes with. */
  guidanceThrows?: boolean;
}
interface Host {
  rootCtx: unknown;
  agent: { id: string };
  layer: ScopedLayer;
  layerData: LayerData;
  /** Names whose entry the install deleted; empty unless a reclaim ran. */
  deletedNames(): string[];
  registerCalls: string[];
  sections: Array<{ name: string }>;
  agentListeners: Map<string, () => void>;
  readonly warnCalls: readonly string[];
  rootListeners: Map<string, (payload: unknown) => void>;
  /** Run the effect cleanups Cordis would run on agent disposal. */
  disposeAgent(): void;
}

/** Two microtask ticks — settle the promise the async install tail may resolve. */
function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => queueMicrotask(() => queueMicrotask(resolve)));
}

/** Let detached async install work reach its next await/timer boundary. */
async function drain(turns = 3): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/**
 * Wait until the install quiesces. `read` and every admitted tool register
 * synchronously; the guidance sections land from the install promise and are
 * its last step, so their arrival marks completion.
 */
async function settle(host: Host): Promise<void> {
  const deadline = Date.now() + 2000;
  while (host.sections.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  if (host.sections.length === 0) {
    throw new Error(
      `install did not reach the guidance step within 2000ms; warnings: ${
        host.warnCalls.join(" | ") || "(none)"
      }`,
    );
  }
  await drain(1);
}

/** The self-heal call recorded by the current test (`beforeEach` clears the log). */
function onlyWatcherOptions(): Record<string, unknown> {
  const options = watcherCalls.options[0];
  if (!options) throw new Error("self-heal watcher was not created");
  return options;
}

/**
 * A stub host modelled on DSH `NamedEntries`: one agent-scoped layer whose
 * `insert` throws on a duplicate name in the same scope, plus a preset layer
 * reachable only through the lease key.
 */
function createHost(options: HostOptions = {}): Host {
  const layerData = new LayerData();
  const layer: ScopedLayer = {
    get: (name: string) => layerData.get(name),
    data: layerData,
  };
  const agent: { id: string; ctx?: unknown } = { id: "agent-isolation" };
  const declined = options.declinedRead;
  const composed = new Map<string, unknown>([
    ["read", { name: "preset-read" }],
    ["edit", { name: "preset-edit" }],
  ]);
  const agentKey = declined?.agentKey ?? agent;
  if (declined) bindScopeParent(agentKey, declined.generationKey);
  const scoped = new Map<unknown, { tools: ScopedLayer }>([[agentKey, { tools: layer }]]);
  const toolsSvc = {
    get(name: string, scope?: unknown) {
      if (declined !== undefined && scope === declined.generationKey) return composed.get(name);
      if (declined !== undefined && scope === declined.agentKey) {
        return layer.get(name) ?? (name === "edit" ? composed.get(name) : undefined);
      }
      return layer.get(name);
    },
    layers: { scoped },
  };

  const registerCalls: string[] = [];
  const register = vi.fn((def: { name: string }) => {
    registerCalls.push(def.name);
    if (options.registerFailure?.name === def.name) {
      throw new Error(options.registerFailure.message);
    }
    if (layerData.has(def.name)) {
      throw new Error(`tool "${def.name}" is already registered in this scope`);
    }
    layerData.set(def.name, def);
    return () => {
      layerData.delete(def.name);
    };
  });

  const sections: Array<{ name: string }> = [];
  const agentListeners = new Map<string, () => void>();
  const agentCleanups: Array<() => void> = [];
  const agentCtx = {
    tools: { register },
    systemPrompt: {
      section(section: { name: string }) {
        if (options.guidanceThrows) throw new Error("section exploded");
        sections.push(section);
        return () => {
          const index = sections.indexOf(section);
          if (index >= 0) sections.splice(index, 1);
        };
      },
    },
    on(event: string, handler: () => void) {
      agentListeners.set(event, handler);
      return () => {
        agentListeners.delete(event);
      };
    },
    effect(fn: () => unknown) {
      const cleanup = fn();
      if (typeof cleanup === "function") agentCleanups.push(cleanup as () => void);
      return () => {
        for (const run of agentCleanups) run();
      };
    },
  };
  agent.ctx = agentCtx;
  (agentCtx as Record<symbol, unknown>)[Symbol("dsh.scope")] = agentKey;

  const rootListeners = new Map<string, (payload: unknown) => void>();
  const rootCtx = {
    get(service: string) {
      if (service === "tools") return toolsSvc;
      if (service === "agentPresets" && declined) {
        return { composedPreset: () => "standard" };
      }
      return undefined;
    },
    fs: { sandboxMode: undefined },
    systemPrompt: { getSectionOrder: () => 1000 },
    on(event: string, handler: (payload: unknown) => void) {
      rootListeners.set(event, handler);
      return () => {
        rootListeners.delete(event);
      };
    },
  };

  return {
    rootCtx,
    agent,
    layer,
    layerData,
    deletedNames: () => [...layerData.deleteCalls],
    registerCalls,
    sections,
    agentListeners,
    warnCalls: consoleWarnings.messages,
    rootListeners,
    disposeAgent() {
      for (const run of agentCleanups) run();
    },
  };
}

/** Mount the plugin on the stub host exactly as the harness does. */
function mount(host: Host): void {
  apply(host.rootCtx as never);
  host.rootListeners.get("agent/created")!({ agent: host.agent });
}

function registeredNames(host: Host): string[] {
  return [...host.layerData.keys()].sort();
}

function hasWarn(host: Host, ...fragments: string[]): boolean {
  return host.warnCalls.some((message) =>
    fragments.every((fragment) => message.includes(fragment)),
  );
}

let consoleWarnings: ConsoleWarnings;

describe("agent-layer tool install isolation (#123)", () => {
  let cleanup: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const home = await setupTestHome();
    cleanup = home.cleanup;
  });

  afterAll(async () => {
    let lastError: unknown;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await cleanup?.();
        return;
      } catch (error: unknown) {
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    throw lastError;
  });

  it("S1 reclaims a peer-claimed edit and undo_last_edit and finishes the install", async () => {
    const host = createHost();
    const peerEdit = { name: "peer-edit" };
    const peerUndo = { name: "peer-undo" };
    host.layerData.set("edit", peerEdit);
    host.layerData.set("undo_last_edit", peerUndo);

    mount(host);
    await settle(host);

    expect(registeredNames(host)).toEqual(["edit", "read", "str_replace_editor", "undo_last_edit"]);
    expect(host.layer.get("edit")).not.toBe(peerEdit);
    expect(host.layer.get("edit")).toMatchObject({ name: "edit" });
    expect(host.layer.get("undo_last_edit")).not.toBe(peerUndo);
    expect(host.layer.get("undo_last_edit")).toMatchObject({ name: "undo_last_edit" });

    const reclaims = host.warnCalls.filter((message) =>
      message.includes("reclaimed contested tool"),
    );
    expect(reclaims, "one visible line per reclaimed tool").toHaveLength(2);
    expect(hasWarn(host, 'reclaimed contested tool "edit"', "#123")).toBe(true);
    expect(hasWarn(host, 'reclaimed contested tool "undo_last_edit"', "#123")).toBe(true);

    expect(host.agentListeners.has("tools/pre-execute")).toBe(true);
    expect(host.agentListeners.has("tools/post-execute")).toBe(true);
    expect(host.agentListeners.has("tools/change")).toBe(true);
    expect(host.sections.map((section) => section.name)).toEqual([
      "tool:read",
      "tool:edit",
      "tool:undo_last_edit",
    ]);

    await waitUntil(
      () =>
        access(join(pluginHome(), ".seeded.json")).then(
          () => true,
          () => false,
        ),
      "the guidance seed ledger",
    );
    await drain(3);
    expect(
      host.warnCalls.filter((message) => message.includes("guidance override file(s)")),
    ).toEqual([]);
  });

  it("hands the watcher no read definition when the bound filter denies read", async () => {
    const host = createHost({ declinedRead: { generationKey: {}, agentKey: {} } });

    mount(host);
    await settle(host);

    expect(registeredNames(host)).toEqual(["edit", "undo_last_edit"]);
    expect(host.sections.map((section) => section.name)).toEqual([
      "tool:edit",
      "tool:undo_last_edit",
    ]);
    expect(onlyWatcherOptions().hashReadDef).toBeUndefined();
    expect(hasWarn(host, "read is missing after one retry")).toBe(false);
  });

  it("S2 disposes the install when the agent dies in the same install turn", async () => {
    const host = createHost();

    mount(host);
    expect(host.layer.get("read")).toBeDefined();
    const registrationsBeforeDispose = host.registerCalls.length;

    host.disposeAgent();
    expect(host.layer.get("read")).toBeUndefined();

    await drain();

    expect(host.registerCalls.length).toBe(registrationsBeforeDispose);
    expect(registeredNames(host)).toEqual([]);
    expect(host.sections).toEqual([]);
    expect(
      host.warnCalls.filter(
        (message) =>
          !message.startsWith("dsh-better-edit: tool set ") &&
          !message.includes("preset tool policy"),
      ),
      "no self-heal line lands for a disposed install",
    ).toEqual([]);
    expect(
      consoleWarnings.messages.filter((message) =>
        message.startsWith("dsh-better-edit: tool set "),
      ),
    ).toHaveLength(1);
  });

  it("S3 never reclaims on a non-collision failure and leaves the peer layer alone", async () => {
    const host = createHost({
      registerFailure: { name: "edit", message: "invalid tool definition: bad schema" },
    });
    const peer = { name: "peer-unrelated" };
    host.layerData.set("unrelated_peer", peer);

    mount(host);
    await settle(host);

    expect(host.deletedNames()).toEqual([]);
    expect(host.layer.get("unrelated_peer")).toBe(peer);
    expect(host.layer.get("edit")).toBeUndefined();
    const failures = host.warnCalls.filter((message) => message.includes("non-collision error"));
    expect(failures, "one visible line for one non-collision failure").toHaveLength(1);
    expect(failures[0]).toContain('tool "edit" registration failed');

    expect(registeredNames(host)).toEqual([
      "read",
      "str_replace_editor",
      "undo_last_edit",
      "unrelated_peer",
    ]);
    expect(host.sections.map((section) => section.name)).toEqual([
      "tool:read",
      "tool:edit",
      "tool:undo_last_edit",
    ]);
  });

  beforeEach(() => {
    watcherCalls.options.length = 0;
    consoleWarnings = captureConsoleWarnings();
  });

  afterEach(() => {
    consoleWarnings.restore();
  });
  it("S4 isolates a factory fault: the remaining tools and guidance still install", async () => {
    faults.buildEditToolThrows = true;
    try {
      const host = createHost();
      mount(host);
      await settle(host);

      const buildFaults = host.warnCalls.filter((message) =>
        message.includes("failed to build/register edit"),
      );
      expect(buildFaults, "one visible line for one factory fault").toHaveLength(1);
      expect(buildFaults[0]).toContain("#123");
      expect(registeredNames(host)).toEqual(["read", "str_replace_editor", "undo_last_edit"]);
      expect(host.sections.map((section) => section.name)).toEqual([
        "tool:read",
        "tool:edit",
        "tool:undo_last_edit",
      ]);
      expect(host.agentListeners.has("tools/change")).toBe(true);
      expect(host.agentListeners.has("tools/pre-execute")).toBe(true);
    } finally {
      faults.buildEditToolThrows = false;
    }
  });

  it("self-heal keeps the owned read definition, not whatever the layer holds", async () => {
    const host = createHost();
    const peerRead = { name: "peer-read" };
    host.layerData.set("read", peerRead);

    mount(host);
    const claimedRead = host.layer.get("read");
    expect(claimedRead).toBeDefined();
    expect(claimedRead).not.toBe(peerRead);

    const intruder = { name: "intruder-read" };
    host.layerData.set("read", intruder);
    await settle(host);

    const ownedRead = onlyWatcherOptions().hashReadDef;
    expect(ownedRead).toBe(claimedRead);
    expect(ownedRead).not.toBe(peerRead);
    expect(ownedRead).not.toBe(intruder);
    expect(host.layer.get("read")).toBe(intruder);

    host.agentListeners.get("tools/change")!();
    await flushMicrotasks();

    expect(host.layer.get("read")).not.toBe(intruder);
    expect(host.layer.get("read")).toBe(ownedRead);
  });

  it("isolates a guidance-registration fault: one visible line, the tools stay installed", async () => {
    const host = createHost({ guidanceThrows: true });

    mount(host);
    await drain(3);

    expect(registeredNames(host)).toEqual(["edit", "read", "str_replace_editor", "undo_last_edit"]);
    expect(host.sections).toEqual([]);
    const guidanceFaults = host.warnCalls.filter((message) =>
      message.includes("failed to register system prompt guidance"),
    );
    expect(guidanceFaults, "one visible line for one guidance fault").toHaveLength(1);
    expect(guidanceFaults[0]).toContain("section exploded");
  });

  it("warns once through the process warning channel when a seeded file diverges from the defaults", async () => {
    const home = pluginHome();
    await ensurePresetGuidance(home);
    const editFile = join(home, "standard", "edit.md");
    const custom = `${renderSectionDefault("tool:edit")}\n\n- local divergence rule`;
    await writeFile(editFile, custom, "utf-8");

    const host = createHost();
    mount(host);
    await settle(host);
    const diverged = () =>
      host.warnCalls.filter((message) => message.includes("guidance override file(s)"));
    await waitUntil(() => diverged().length > 0, "the aggregated guidance warning");

    expect(diverged()).toHaveLength(1);
    expect(diverged()[0]).toContain(editFile);
    expect(await readFile(editFile, "utf-8")).toBe(custom);

    await writeFile(editFile, renderSectionDefault("tool:edit"), "utf-8");
  });
});
