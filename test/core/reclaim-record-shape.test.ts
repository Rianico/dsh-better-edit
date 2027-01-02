import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { captureConsoleWarnings, type ConsoleWarnings } from "../support/console-warnings.js";
import {
  registeredDefinition,
  agentToolViewScopeKey,
  readAgentToolView,
  registerWithReclaim,
  type ScopedToolLayer,
} from "../../src/reclaim.js";

class TrackedMap extends Map<string, unknown> {
  readonly deletes: string[] = [];

  override delete(name: string): boolean {
    this.deletes.push(name);
    return super.delete(name);
  }
}

interface ReclaimHost {
  agent: object;
  data: TrackedMap;
  registerCalls: string[];
  readonly warnings: readonly string[];
  layer: ScopedToolLayer;
  toolsSvc: { layers: { scoped: Map<unknown, { tools: ScopedToolLayer }> } };
  agentCtx: { tools: { register(def: unknown): () => void } };
}

/**
 * @param options.registerError - fault switch: every `register` throws this text, so a
 *   non-collision failure and a failed post-reclaim retry are both reachable.
 */
function createReclaimHost(
  entries: Record<string, unknown> = {},
  options: { registerError?: string } = {},
): ReclaimHost {
  const data = new TrackedMap(Object.entries(entries));
  const layer: ScopedToolLayer = { get: (name) => data.get(name), data };
  const agent = { id: "agent-1" };
  const registerCalls: string[] = [];
  const agentCtx = {
    tools: {
      register(def: unknown) {
        const name = (def as { name: string }).name;
        registerCalls.push(name);
        if (options.registerError !== undefined) throw new Error(options.registerError);
        if (data.has(name)) {
          throw new Error(`tool "${name}" is already registered in this scope`);
        }
        data.set(name, { definition: def, when: undefined });
        return () => data.delete(name);
      },
    },
  };
  return {
    agent,
    data,
    registerCalls,
    warnings: consoleWarnings.messages,
    layer,
    toolsSvc: { layers: { scoped: new Map([[agent, { tools: layer }]]) } },
    agentCtx,
  };
}

function reclaim(host: ReclaimHost, name: string, def: unknown): (() => void) | undefined {
  return registerWithReclaim({
    toolsSvc: host.toolsSvc,
    agent: host.agent,
    agentCtx: host.agentCtx,
    name,
    def,
  });
}

/** The one visible sink every reclaim notice lands on. */
let consoleWarnings: ConsoleWarnings;

beforeEach(() => {
  consoleWarnings = captureConsoleWarnings();
});

afterEach(() => {
  consoleWarnings.restore();
});
describe("registeredDefinition", () => {
  it("unwraps an unconditional registration record", () => {
    const def = { name: "read" };
    expect(registeredDefinition({ definition: def, when: undefined })).toBe(def);
  });

  it("returns a definition a 0.2.1-shaped host stores directly", () => {
    const def = { name: "read" };
    expect(registeredDefinition(def)).toBe(def);
  });

  it("reads a record whose definition is absent as absent", () => {
    expect(registeredDefinition({ definition: undefined })).toBeUndefined();
  });

  it("never mistakes a definition for a record", () => {
    const def = { name: "read", description: "probe", execute: () => undefined };
    expect(registeredDefinition(def)).toBe(def);
  });

  it("returns a conditional record unchanged, so it never matches an owned definition", () => {
    const def = { name: "read" };
    const record = { definition: def, when: () => true };
    expect(registeredDefinition(record)).toBe(record);
  });

  it("passes null and undefined through", () => {
    expect(registeredDefinition(null)).toBeUndefined();
    expect(registeredDefinition(undefined)).toBeUndefined();
  });
});

describe("agentToolViewScopeKey", () => {
  it("returns the context-tagged scope key when the host tagged one", () => {
    const taggedKey = { id: "tagged" };
    const agent = { id: "agent" };
    const agentCtx: Record<symbol, unknown> = {};
    agentCtx[Symbol("dsh.scope")] = taggedKey;
    expect(agentToolViewScopeKey(agentCtx, agent)).toBe(taggedKey);
  });

  it("falls back to the raw agent when the context carries no usable tag", () => {
    const agent = { id: "agent" };
    expect(agentToolViewScopeKey({}, agent)).toBe(agent);
    expect(agentToolViewScopeKey(null, agent)).toBe(agent);
    expect(agentToolViewScopeKey(undefined, agent)).toBe(agent);
    const agentCtx: Record<symbol, unknown> = {};
    agentCtx[Symbol("dsh.scope")] = "not-an-object";
    expect(agentToolViewScopeKey(agentCtx, agent)).toBe(agent);
  });
});

describe("readAgentToolView", () => {
  it("reads through the effective scope key and propagates throws", () => {
    const agent = { id: "agent" };
    const taggedKey = { id: "tagged" };
    const taggedCtx: Record<symbol, unknown> = {};
    taggedCtx[Symbol("dsh.scope")] = taggedKey;
    const def = { name: "read" };
    const seen: Array<[string, unknown]> = [];
    const svc = {
      get(name: string, scope?: unknown) {
        seen.push([name, scope]);
        return def;
      },
    };
    expect(readAgentToolView(svc, "read", taggedCtx, agent)).toBe(def);
    expect(seen[0]).toEqual(["read", taggedKey]);
    expect(readAgentToolView(svc, "read", {}, agent)).toBe(def);
    expect(seen[1]).toEqual(["read", agent]);
    const throwing = {
      get() {
        throw new Error("registry exploded");
      },
    };
    expect(() => readAgentToolView(throwing, "read", {}, agent)).toThrow("registry exploded");
    expect(readAgentToolView(undefined, "read", {}, agent)).toBeUndefined();
  });
});

describe("registerWithReclaim on a registration-record host", () => {
  it("treats an already-present record as ours: no reclaim, register or warning, and the no-op disposer does not own the first install's registration", () => {
    const def = { name: "read" };
    const host = createReclaimHost({ read: { definition: def, when: undefined } });

    const dispose = reclaim(host, "read", def);

    expect(typeof dispose).toBe("function");
    expect(host.registerCalls).toEqual([]);
    expect(host.data.deletes).toEqual([]);
    expect(host.warnings).toEqual([]);
  });

  it("keeps the same non-owning no-op for a host that stores the definition directly", () => {
    const def = { name: "read" };
    const host = createReclaimHost({ read: def });

    const dispose = reclaim(host, "read", def);

    expect(typeof dispose).toBe("function");
    expect(host.registerCalls).toEqual([]);
    expect(host.data.deletes).toEqual([]);
    expect(host.warnings).toEqual([]);
  });

  it("still reclaims a record wrapping a peer definition", () => {
    const def = { name: "read" };
    const host = createReclaimHost({
      read: { definition: { name: "peer-read" }, when: undefined },
    });

    reclaim(host, "read", def);

    expect(host.data.deletes).toEqual(["read"]);
    expect(host.registerCalls).toEqual(["read", "read"]);
    expect(host.data.get("read")).toEqual({ definition: def, when: undefined });
    expect(
      host.warnings.filter((message) => message.includes("reclaimed contested tool")),
    ).toHaveLength(1);
  });

  it("reclaims a conditional record wrapping our own definition", () => {
    const def = { name: "read" };
    const host = createReclaimHost({ read: { definition: def, when: () => true } });

    reclaim(host, "read", def);

    expect(host.data.deletes).toEqual(["read"]);
    expect(host.data.get("read")).toEqual({ definition: def, when: undefined });
  });

  it("registers a plain name with no reclaim", () => {
    const def = { name: "edit" };
    const host = createReclaimHost();

    const dispose = reclaim(host, "edit", def);

    expect(typeof dispose).toBe("function");
    expect(host.registerCalls).toEqual(["edit"]);
    expect(host.data.deletes).toEqual([]);
    expect(host.warnings).toEqual([]);
    expect(host.data.get("edit")).toEqual({ definition: def, when: undefined });
  });

  it("reports a non-collision registration failure once", () => {
    const def = { name: "edit" };
    const host = createReclaimHost({}, { registerError: "invalid definition: bad schema" });

    expect(reclaim(host, "edit", def)).toBeUndefined();

    const notices = host.warnings.filter((message) => message.includes("non-collision error"));
    expect(notices, "one visible line for one non-collision failure").toHaveLength(1);
    expect(notices[0]).toContain('tool "edit" registration failed');
    expect(notices[0]).toContain("#123");
  });

  it("reports an unresolvable scoped layer once", () => {
    const def = { name: "read" };
    const host = createReclaimHost({}, { registerError: 'tool "read" is already registered' });
    host.toolsSvc.layers.scoped.clear();

    expect(reclaim(host, "read", def)).toBeUndefined();

    const notices = host.warnings.filter((message) => message.includes("layer is unresolvable"));
    expect(notices, "one visible line for one unresolvable layer").toHaveLength(1);
    expect(notices[0]).toContain('cannot reclaim tool "read"');
  });

  it("reports a refused contested reclaim once", () => {
    const def = { name: "read" };
    const host = createReclaimHost(
      { read: { definition: { name: "peer-read" }, when: undefined } },
      { registerError: 'tool "read" is already registered' },
    );
    Object.defineProperty(host.layer, "data", { value: undefined });

    expect(reclaim(host, "read", def)).toBeUndefined();

    const notices = host.warnings.filter((message) =>
      message.includes("cannot reclaim contested tool"),
    );
    expect(notices, "one visible line for one refused reclaim").toHaveLength(1);
    expect(notices[0]).toContain('"read" from scoped layer');
  });

  it("reports a failed post-reclaim registration once", () => {
    const def = { name: "read" };
    const host = createReclaimHost(
      { read: { definition: { name: "peer-read" }, when: undefined } },
      { registerError: 'tool "read" is already registered' },
    );

    expect(reclaim(host, "read", def)).toBeUndefined();

    const notices = host.warnings.filter((message) => message.includes("after reclaim"));
    expect(notices, "one visible line for one failed retry").toHaveLength(1);
    expect(notices[0]).toContain('failed to register tool "read"');
  });
});
