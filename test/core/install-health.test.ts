import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as health from "../../src/health.js";
import {
  clearInstallDiagnosticsForTests,
  markInstallRowActivated,
  recordInstallDiagnostic,
} from "../../src/install-diagnostics.js";
import { REQUIRED_SERVICES } from "../../src/required-services.js";
import { captureConsoleWarnings, type ConsoleWarnings } from "../support/console-warnings.js";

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

const stubs: Stub[] = [];

function createStub(services: readonly string[] = []): Stub {
  const warnings: string[] = [];
  const cleanups: Array<() => void> = [];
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
      const cleanup = fn();
      if (typeof cleanup === "function") cleanups.push(cleanup as () => void);
      return () => {};
    },
  };
  const stub: Stub = {
    ctx,
    warnings,
    announce(agentId) {
      listeners.get("agent/created")?.({ agent: { id: agentId } });
    },
    dispose() {
      listeners.clear();
      for (const run of cleanups.splice(0)) run();
    },
  };
  stubs.push(stub);
  return stub;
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

/** Let the row's synchronous check or its 10 ms settle poll run once. */
function flushSettleChecks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

let consoleWarnings: ConsoleWarnings;

beforeEach(() => {
  clearInstallDiagnosticsForTests();
  consoleWarnings = captureConsoleWarnings();
});

afterEach(() => {
  for (const stub of stubs.splice(0)) stub.dispose();
  consoleWarnings.restore();
});

describe("inactive-row health probe (#344)", () => {
  it("warns once for an inactive main row and names the missing service", async () => {
    const stub = createStub(["tools", "systemPrompt"]);
    health.apply(stub.ctx as never);

    stub.announce("agent-1");
    await flushSettleChecks();

    const lines = healthLines(consoleWarnings.messages);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("agent-1");
    expect(lines[0]).toContain("did not install");
    expect(lines[0]).toContain("missing service: fs");
    expect(stub.warnings).toEqual([]);
  });

  it("does not repeat the warning for a second agent/created of the same id", async () => {
    const stub = createStub();
    health.apply(stub.ctx as never);

    stub.announce("agent-1");
    stub.announce("agent-1");
    await flushSettleChecks();

    expect(healthLines(consoleWarnings.messages)).toHaveLength(1);
    expect(consoleWarnings.messages[0]).toContain("agent-1");
  });

  it("stays silent when the install record exists, even for a declined read", async () => {
    const stub = createStub();
    seedInstallRecord("agent-1");
    health.apply(stub.ctx as never);

    stub.announce("agent-1");
    await flushSettleChecks();

    expect(healthLines(consoleWarnings.messages)).toEqual([]);
    expect(consoleWarnings.messages).toHaveLength(1);
    expect(consoleWarnings.messages[0]).toMatch(/^dsh-better-edit: tool set /);
  });

  it("warns without a missing-service clause when every required service is available", async () => {
    const stub = createStub(REQUIRED_SERVICES);
    health.apply(stub.ctx as never);

    stub.announce("agent-1");
    await flushSettleChecks();

    const lines = healthLines(consoleWarnings.messages);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("did not install");
    expect(lines[0]).not.toContain("missing service");
  });

  it("disposal removes the listener", async () => {
    const stub = createStub();
    health.apply(stub.ctx as never);
    stub.dispose();

    stub.announce("agent-1");
    await flushSettleChecks();

    expect(healthLines(consoleWarnings.messages)).toEqual([]);
  });

  it("waits for a slow active install instead of warning on the first macrotask", async () => {
    markInstallRowActivated();
    const stub = createStub();
    health.apply(stub.ctx as never);

    stub.announce("agent-1");
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(healthLines(consoleWarnings.messages)).toEqual([]);

    seedInstallRecord("agent-1");
    await flushSettleChecks();

    expect(healthLines(consoleWarnings.messages)).toEqual([]);
  });

  it("warns once the settle deadline passes without a record", async () => {
    vi.useFakeTimers();
    try {
      markInstallRowActivated();
      const stub = createStub();
      health.apply(stub.ctx as never);

      stub.announce("agent-1");
      await vi.advanceTimersByTimeAsync(3_000);

      expect(healthLines(consoleWarnings.messages)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a pending settle check when the row is disposed", async () => {
    vi.useFakeTimers();
    try {
      markInstallRowActivated();
      const stub = createStub();
      health.apply(stub.ctx as never);

      stub.announce("agent-1");
      stub.dispose();
      await vi.advanceTimersByTimeAsync(3_000);

      expect(healthLines(consoleWarnings.messages)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("activates without any injected service", () => {
    expect(health.inject ?? []).toEqual([]);
  });
});
