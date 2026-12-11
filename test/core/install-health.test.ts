import { beforeEach, describe, expect, it } from "vitest";

import * as health from "../../src/health.js";
import {
  clearInstallDiagnosticsForTests,
  recordInstallDiagnostic,
} from "../../src/install-diagnostics.js";
import { REQUIRED_SERVICES } from "../../src/required-services.js";

/**
 * A stub root context for the health row alone: no `fs`, no `tools`, no
 * `systemPrompt`. `get` answers from a service map so a case can present the
 * missing-service clause or its absence, and `on` records the listener so the
 * disposer it returns can be exercised directly.
 */
interface StubContext {
  get(service: string): unknown;
  logger: { warn(message: string): void };
  on(event: string, handler: (payload: { agent: { id: string } }) => void): () => void;
  effect(fn: () => unknown): () => void;
}

interface Stub {
  ctx: StubContext;
  warnings: string[];
  announce(agentId: string): void;
  dispose(): void;
}

function createStub(services: readonly string[] = []): Stub {
  const warnings: string[] = [];
  const available = new Set(services);
  const listeners = new Map<string, (payload: { agent: { id: string } }) => void>();
  const ctx: StubContext = {
    get: (service) => (available.has(service) ? { service } : undefined),
    logger: {
      warn(message: string) {
        warnings.push(message);
      },
    },
    on(event, handler) {
      listeners.set(event, handler);
      return () => listeners.delete(event);
    },
    effect(fn) {
      return fn() as () => void;
    },
  };
  return {
    ctx,
    warnings,
    announce(agentId) {
      listeners.get("agent/created")?.({ agent: { id: agentId } });
    },
    dispose() {
      listeners.clear();
    },
  };
}

/** A seeded declined-read record proves health reads presence, not the tool. */
function seedInstallRecord(agent: string): void {
  recordInstallDiagnostic({
    agent,
    preset: null,
    boundKey: false,
    policy: "shadow",
    probe: null,
    tools: [],
    fallback: null,
    read: false,
  });
}

function healthLines(warnings: readonly string[]): string[] {
  return warnings.filter((message) => !message.startsWith("dsh-better-edit: tool set "));
}

beforeEach(() => {
  clearInstallDiagnosticsForTests();
});

describe("inactive-row health probe (#344)", () => {
  it("warns once for an inactive main row and names the missing service", () => {
    const stub = createStub(["tools", "systemPrompt"]);
    health.apply(stub.ctx as never);

    stub.announce("agent-1");

    const lines = healthLines(stub.warnings);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("agent-1");
    expect(lines[0]).toContain("did not install");
    expect(lines[0]).toContain("missing service: fs");
  });

  it("does not repeat the warning for a second agent/created of the same id", () => {
    const stub = createStub();
    health.apply(stub.ctx as never);

    stub.announce("agent-1");
    stub.announce("agent-1");

    expect(healthLines(stub.warnings)).toHaveLength(1);
    expect(stub.warnings[0]).toContain("agent-1");
  });

  it("stays silent when the install record exists, even for a declined read", () => {
    const stub = createStub();
    seedInstallRecord("agent-1");
    health.apply(stub.ctx as never);

    stub.announce("agent-1");

    expect(healthLines(stub.warnings)).toEqual([]);
  });

  it("warns without a missing-service clause when every required service is available", () => {
    const stub = createStub(REQUIRED_SERVICES);
    health.apply(stub.ctx as never);

    stub.announce("agent-1");

    const lines = healthLines(stub.warnings);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("did not install");
    expect(lines[0]).not.toContain("missing service");
  });

  it("disposal removes the listener", () => {
    const stub = createStub();
    health.apply(stub.ctx as never);
    stub.dispose();

    stub.announce("agent-1");

    expect(healthLines(stub.warnings)).toEqual([]);
  });

  it("activates without any injected service", () => {
    expect(health.inject ?? []).toEqual([]);
  });
});
