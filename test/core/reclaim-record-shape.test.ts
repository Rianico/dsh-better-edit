import { describe, expect, it } from "vitest";

import {
  registeredDefinition,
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
  warnings: string[];
  layer: ScopedToolLayer;
  toolsSvc: { layers: { scoped: Map<unknown, { tools: ScopedToolLayer }> } };
  agentCtx: { tools: { register(def: unknown): () => void } };
}

function createReclaimHost(entries: Record<string, unknown> = {}): ReclaimHost {
  const data = new TrackedMap(Object.entries(entries));
  const layer: ScopedToolLayer = { get: (name) => data.get(name), data };
  const agent = { id: "agent-1" };
  const registerCalls: string[] = [];
  const warnings: string[] = [];
  const agentCtx = {
    tools: {
      register(def: unknown) {
        const name = (def as { name: string }).name;
        registerCalls.push(name);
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
    warnings,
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
    logger: { warn: (message) => host.warnings.push(message) },
  });
}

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
});
