/**
 * Janitor lifecycle wiring (#392): steady-state passes run through
 * `Agent.runMaintenance()` at the `agent/status` idle boundary (busy throw
 * guarded, no hot-path listener), and shutdown passes run inside the
 * per-agent effect teardown under the store-lifecycle slot scope, before
 * detach, never opening a cold store. The persistent throttle stamp makes
 * an HMR-like reload dedupe instead of double-sweeping.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { HASH_STORE_VERSION } from "../../src/constants.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import { ensureLineageTables } from "../../src/snapshot-store/lineage-store.js";
import {
  createDbJanitorStoreFace,
  JANITOR_LAST_RUN_META_KEY,
  type JanitorSettings,
  type JanitorStoreFace,
} from "../../src/store-janitor.js";
import {
  armSteadyStateJanitor,
  isShutdownJanitorDue,
  runShutdownJanitorPass,
  runShutdownTeardown,
  runSteadyStateJanitorPass,
  type JanitorLifecycleDeps,
} from "../../src/janitor-lifecycle.js";
import {
  emitPluginNotice,
  sanitizeNoticeMessage,
  sanitizeNoticeText,
} from "../../src/notice-channel.js";
import { activeLeaseCutoff } from "../../src/lease-expiry.js";
import {
  __quarantineStoreForTests,
  loadHashStore,
  openDatabaseAtPath,
  rebuildStoreAtPath,
  shutdownHashStore,
} from "../../src/hash-store.js";
import {
  attachStore,
  detachAgent,
  ownerCount,
  withStoreScope,
} from "../../src/store-lifecycle-slot.js";
import { hashStorePath } from "../../src/store-tenancy.js";
import { _resetConfigCache } from "../../src/store-config.js";

beforeAll(async () => {
  await initHasher();
});

const NOW = 10_000_000_000;
const settings = (patch: Partial<JanitorSettings> = {}): JanitorSettings => ({
  janitor: "on",
  janitorIntervalMs: 1000,
  janitorBatchSize: 2,
  undo_ttl_s: -1,
  ...patch,
});
const clockAt = (t: number) => ({ now: () => t });

/** A closed handle throws ERR_INVALID_STATE on a read that otherwise succeeds. */
function handleClosed(store: { getSnapshot(path: string, content: string): unknown }): boolean {
  try {
    store.getSnapshot("/__probe__.ts", "probe\n");
    return false;
  } catch (error) {
    return (error as { code?: unknown }).code === "ERR_INVALID_STATE";
  }
}

/** In-memory face recording every pass interaction in call order. */
function fakeFace(events: string[], meta = new Map<string, string>()): JanitorStoreFace {
  return {
    getMeta: (key) => meta.get(key),
    setMeta: (key, value) => {
      events.push(`stamp:${key}=${value}`);
      meta.set(key, value);
    },
    deleteBatched: (table) => {
      events.push(`delete:${table}`);
      return 0;
    },
    deepCheck: () => true,
  };
}

function fakeDeps(
  events: string[],
  faces: Map<string, JanitorStoreFace>,
  patch: Partial<JanitorLifecycleDeps> = {},
): JanitorLifecycleDeps {
  return {
    pathsForAgent: (token) => (token === "agent-1" ? ["/store/a.sqlite"] : []),
    openFace: (path) => faces.get(path),
    withScope: async (path, fn) => {
      events.push(`scope-enter:${path}`);
      try {
        return await fn();
      } finally {
        events.push(`scope-exit:${path}`);
      }
    },
    settings: () => settings(),
    clock: clockAt(NOW),
    ...patch,
  };
}

interface FakeAgent {
  id: string;
  busy: boolean;
  maintenanceCalls: number;
  runMaintenance: (task: (signal: AbortSignal) => Promise<unknown>) => Promise<unknown>;
}

/** A faithful `runMaintenance`: claims idle synchronously, throws sync when busy. */
function fakeAgent(id = "agent-1"): FakeAgent {
  const agent: FakeAgent = {
    id,
    busy: false,
    maintenanceCalls: 0,
    runMaintenance: (task) => {
      agent.maintenanceCalls += 1;
      if (agent.busy) throw new Error("agent is busy");
      return task(new AbortController().signal);
    },
  };
  return agent;
}

describe("steady-state janitor (#392)", () => {
  it("arms only agent/status, runs at idle through runMaintenance, guards the busy throw, disarms on dispose", async () => {
    const events: string[] = [];
    const face = fakeFace(events);
    const deps = fakeDeps(events, new Map([["/store/a.sqlite", face]]));
    const agent = fakeAgent();

    const listeners = new Map<string, (payload: { status: string }) => void>();
    const armedAgent = {
      ...agent,
      ctx: {
        on(event: string, handler: (payload: { status: string }) => void) {
          listeners.set(event, handler);
          return () => {
            listeners.delete(event);
          };
        },
      },
    };

    const disarm = armSteadyStateJanitor(armedAgent as never, deps);
    expect([...listeners.keys()]).toEqual(["agent/status"]);

    listeners.get("agent/status")!({ status: "running" });
    expect(agent.maintenanceCalls).toBe(0);

    listeners.get("agent/status")!({ status: "idle" });
    expect(agent.maintenanceCalls).toBe(1);
    await vi.waitFor(() => expect(events.some((e) => e.startsWith("stamp:"))).toBe(true));
    expect(events).toContain(`stamp:${JANITOR_LAST_RUN_META_KEY}=${NOW}`);

    agent.busy = true;
    expect(() => listeners.get("agent/status")!({ status: "idle" })).not.toThrow();
    expect(agent.maintenanceCalls).toBe(2);

    disarm();
    expect(listeners.size).toBe(0);
    agent.busy = false;
    listeners.get("agent/status")?.({ status: "idle" });
    expect(agent.maintenanceCalls).toBe(2);
  });

  it("arm → disarm → re-arm removes the old listener before re-arming (no double-run)", async () => {
    const events: string[] = [];
    const deps = fakeDeps(events, new Map([["/store/a.sqlite", fakeFace(events)]]));
    const agent = fakeAgent();
    const handlers: Array<(payload: { status: string }) => void> = [];
    const armedAgent = {
      ...agent,
      ctx: {
        on(_event: string, handler: (payload: { status: string }) => void) {
          handlers.push(handler);
          return () => {
            const i = handlers.indexOf(handler);
            if (i >= 0) handlers.splice(i, 1);
          };
        },
      },
    };

    const disarm1 = armSteadyStateJanitor(armedAgent as never, deps);
    expect(handlers).toHaveLength(1);
    disarm1();
    expect(handlers).toHaveLength(0);

    const disarm2 = armSteadyStateJanitor(armedAgent as never, deps);
    expect(handlers).toHaveLength(1);
    for (const h of handlers) h({ status: "idle" });
    expect(agent.maintenanceCalls).toBe(1);
    disarm2();
    expect(handlers).toHaveLength(0);
  });

  it("no-ops when runMaintenance is absent or rejects", async () => {
    const events: string[] = [];
    const deps = fakeDeps(events, new Map([["/store/a.sqlite", fakeFace(events)]]));

    await expect(
      runSteadyStateJanitorPass({ id: "agent-1" } as never, deps),
    ).resolves.toBeUndefined();

    const rejecting = {
      id: "agent-1",
      runMaintenance: () => Promise.reject(new Error("maintenance rejected")),
    };
    await expect(runSteadyStateJanitorPass(rejecting as never, deps)).resolves.toBeUndefined();
    expect(events).toEqual([]);
  });
});

describe("shutdown janitor (#392)", () => {
  it("runs the pass inside the slot scope, before detach", async () => {
    const events: string[] = [];
    let releaseDeepCheck!: () => void;
    const deepCheckGate = new Promise<void>((resolve) => {
      releaseDeepCheck = resolve;
    });
    const face = fakeFace(events);
    const deps = fakeDeps(events, new Map([["/store/a.sqlite", face]]), {
      passDeps: {
        deepCheck: async () => {
          events.push("deepcheck-start");
          await deepCheckGate;
          events.push("deepcheck-end");
          return true;
        },
      },
    });

    const shutdown = runShutdownJanitorPass("agent-1", deps);
    await vi.waitFor(() => expect(events).toContain("deepcheck-start"));
    expect(events).toContain("scope-enter:/store/a.sqlite");
    expect(events).not.toContain("scope-exit:/store/a.sqlite");

    releaseDeepCheck();
    const outcomes = await shutdown;
    events.push("detach");

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ ran: true, reason: "ran" });
    expect(events.indexOf("scope-exit:/store/a.sqlite")).toBeLessThan(events.indexOf("detach"));
    expect(events.indexOf("deepcheck-end")).toBeLessThan(
      events.indexOf("scope-exit:/store/a.sqlite"),
    );
    expect(events.indexOf("stamp:" + JANITOR_LAST_RUN_META_KEY + "=" + NOW)).toBeGreaterThanOrEqual(
      0,
    );
  });

  it("a failed pass outcome is reported through the notice sink once, with its sanitized error", async () => {
    const events: string[] = [];
    const notices: string[] = [];
    const face: JanitorStoreFace = {
      getMeta: () => undefined,
      setMeta: () => {},
      deleteBatched: () => {
        throw new Error("delete boom");
      },
      deepCheck: () => true,
    };
    const reported: string[] = [];
    const deps = fakeDeps(events, new Map([["/store/a.sqlite", face]]), {
      passDeps: { notice: (m) => notices.push(m) },
      reportError: (m) => reported.push(m),
    });
    const outcomes = await runShutdownJanitorPass("agent-1", deps);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ ran: false, reason: "failed", error: "delete boom" });
    expect(notices).toEqual(["dsh-better-edit: janitor pass failed: delete boom"]);
    expect(reported).toEqual([]);
  });

  it("isShutdownJanitorDue probes due/cold/throttled without a scope", () => {
    const events: string[] = [];
    const due = fakeDeps(events, new Map([["/store/a.sqlite", fakeFace(events)]]));
    expect(isShutdownJanitorDue("agent-1", due)).toBe(true);
    const cold = fakeDeps(events, new Map());
    expect(isShutdownJanitorDue("agent-1", cold)).toBe(false);
    const throttled = fakeDeps(
      events,
      new Map([
        ["/store/a.sqlite", fakeFace(events, new Map([[JANITOR_LAST_RUN_META_KEY, String(NOW)]]))],
      ]),
    );
    expect(isShutdownJanitorDue("agent-1", throttled)).toBe(false);
  });

  it("an unprobeable due path is reported sanitized, reads not-due, and teardown still detaches", async () => {
    const events: string[] = [];
    const reported: string[] = [];
    const hostile = "boom\u202e\u0085\u0007tail";
    const deps = fakeDeps(events, new Map(), {
      openFace: () => {
        throw new Error(hostile);
      },
      reportError: (m) => reported.push(m),
    });
    expect(isShutdownJanitorDue("agent-1", deps)).toBe(false);
    expect(reported).toHaveLength(1);
    expect(reported[0]).toContain("janitor due probe failed for /store/a.sqlite: boom");
    expect(reported[0]).not.toContain("\u202e");
    expect(reported[0]).not.toContain("\u0085");

    let detached = false;
    await runShutdownTeardown(
      "agent-1",
      async () => {
        detached = true;
      },
      deps,
    );
    expect(detached).toBe(true);
  });

  it("a scope failure in the pass loop is reported through the one sanitizer", async () => {
    const events: string[] = [];
    const reported: string[] = [];
    const deps = fakeDeps(events, new Map([["/store/a.sqlite", fakeFace(events)]]), {
      withScope: async () => {
        throw new Error("scope\u2066boom\u0085x");
      },
      reportError: (m) => reported.push(m),
    });
    await expect(runShutdownJanitorPass("agent-1", deps)).resolves.toEqual([]);
    expect(reported).toHaveLength(1);
    expect(reported[0]).toContain("janitor pass failed for /store/a.sqlite: scope boom x");
    expect(reported[0]).not.toContain("\u2066");
    expect(reported[0]).not.toContain("\u0085");
  });

  it("sanitizeNoticeMessage collapses C0/C1/DEL/bidi controls and bounds length", () => {
    const dirty = `a\u0000b\u001fc\u007fd\u0080e\u009ff\u061cg\u200eh\u200fi\u202aj\u202ek\u2066l\u2069m`;
    expect(sanitizeNoticeMessage(new Error(dirty))).toBe("a b c d e f g h i j k l m");
    expect(sanitizeNoticeMessage(new Error("x".repeat(500))).length).toBe(200);
    expect(sanitizeNoticeMessage("plain")).toBe("plain");
  });

  it("emitPluginNotice sanitizes the whole assembled message centrally", () => {
    const seen: string[] = [];
    const spy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      seen.push(String(args[0]));
    });
    try {
      emitPluginNotice("dsh-better-edit: failed for /tmp/a\u001b[31m\u202eevil.sqlite");
    } finally {
      spy.mockRestore();
    }
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toContain("\u001b");
    expect(seen[0]).not.toContain("\u202e");
    expect(sanitizeNoticeText("a\u001bb\u2066c")).toBe("a b c");
  });

  it("lifecycle reports sanitize a raw storePath/agent token before the sink sees them", async () => {
    const reported: string[] = [];
    const dirtyPath = "/store/a\u001b[31m\u202eevil.sqlite";
    const deps = fakeDeps([], new Map(), {
      pathsForAgent: () => [dirtyPath],
      openFace: () => {
        throw new Error("probe\u0085boom");
      },
      reportError: (m) => reported.push(m),
    });
    expect(isShutdownJanitorDue("agent-1", deps)).toBe(false);
    expect(reported).toHaveLength(1);
    expect(reported[0]).not.toContain("\u001b");
    expect(reported[0]).not.toContain("\u202e");
    expect(reported[0]).not.toContain("\u0085");
  });

  it("due-probe and shutdown-pass path-enumeration failures are reported, not swallowed", async () => {
    const reported: string[] = [];
    const deps = fakeDeps([], new Map(), {
      pathsForAgent: () => {
        throw new Error("enum\u001bboom");
      },
      reportError: (m) => reported.push(m),
    });
    expect(isShutdownJanitorDue("agent\u202e1", deps)).toBe(false);
    await expect(runShutdownJanitorPass("agent-1", deps)).resolves.toEqual([]);
    expect(reported).toHaveLength(2);
    for (const line of reported) {
      expect(line).not.toContain("\u001b");
      expect(line).not.toContain("\u202e");
    }
  });

  it("arm failure reports a sanitized agent id and returns a no-op disposer", () => {
    const reported: string[] = [];
    const agent = {
      id: "agent\u001b\u202e1",
      ctx: {
        on: () => {
          throw new Error("arm\u0085boom");
        },
      },
    } as never;
    const dispose = armSteadyStateJanitor(agent, { reportError: (m) => reported.push(m) });
    dispose();
    expect(reported).toHaveLength(1);
    expect(reported[0]).not.toContain("\u001b");
    expect(reported[0]).not.toContain("\u202e");
    expect(reported[0]).not.toContain("\u0085");
  });

  it("never opens a cold store: no face means no scope, no pass", async () => {
    const events: string[] = [];
    const withScope = vi.fn(async (_path: string, fn: () => Promise<unknown>) => fn());
    const deps = fakeDeps(events, new Map(), { withScope: withScope as never });

    await expect(runShutdownJanitorPass("agent-1", deps)).resolves.toEqual([]);
    expect(withScope).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it("a throttled or off pass takes no scope, so teardown keeps its synchronous close", async () => {
    const events: string[] = [];
    const throttledMeta = new Map([[JANITOR_LAST_RUN_META_KEY, String(NOW)]]);
    const withScope = vi.fn(async (_path: string, fn: () => Promise<unknown>) => fn());
    const throttled = fakeDeps(
      events,
      new Map([["/store/a.sqlite", fakeFace(events, throttledMeta)]]),
      {
        withScope: withScope as never,
      },
    );
    await expect(runShutdownJanitorPass("agent-1", throttled)).resolves.toEqual([]);
    expect(withScope).not.toHaveBeenCalled();

    const off = fakeDeps(events, new Map([["/store/a.sqlite", fakeFace(events)]]), {
      withScope: withScope as never,
      settings: () => settings({ janitor: "off" }),
    });
    await expect(runShutdownJanitorPass("agent-1", off)).resolves.toEqual([]);
    expect(withScope).not.toHaveBeenCalled();
  });
});

describe("production wiring against a real store (#392)", () => {
  let home: string;
  let workspace: string;
  const tokens: string[] = [];

  afterEach(async () => {
    for (const token of tokens.splice(0)) await detachAgent(token);
    shutdownHashStore();
    vi.unstubAllEnvs();
    _resetConfigCache();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });

  function useWorkspace(): void {
    home = mkdtempSync(join(tmpdir(), "janitor392-home-"));
    workspace = join(home, "workspace");
    mkdirSync(workspace, { recursive: true });
    vi.stubEnv("HOME", home);
    vi.stubEnv("DSH_HOME", join(home, ".dsh"));
    vi.stubEnv("XDG_CONFIG_HOME", "");
  }

  it("shutdown never opens a cold store for an attached-but-unopened path", async () => {
    useWorkspace();
    const token = "cold-agent";
    tokens.push(token);
    const storePath = hashStorePath(workspace);
    attachStore(storePath, token);
    expect(existsSync(storePath)).toBe(false);

    await expect(runShutdownJanitorPass(token)).resolves.toEqual([]);
    expect(existsSync(storePath)).toBe(false);
    expect(openDatabaseAtPath(storePath)).toBeUndefined();
  });

  it("shutdown sweeps the open store before detach, and leaves ownership to detach", async () => {
    useWorkspace();
    const token = "live-agent";
    tokens.push(token);
    const store = await loadHashStore(workspace);
    const storePath = hashStorePath(workspace);
    attachStore(storePath, token);
    openDatabaseAtPath(storePath)!
      .prepare(
        "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, " +
          "served_snapshot_hash, served_line_number, updated_at, retired_at) " +
          "VALUES ('s', '/seed.ts', 'AAAA', 1, 'canon', '__seed__', 1, ?, NULL)",
      )
      .run(activeLeaseCutoff(Date.now()) - 1);

    const outcomes = await runShutdownJanitorPass(token);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ ran: true, reason: "ran" });
    expect(outcomes[0]!.counts.expiredActiveLeases).toBe(1);
    expect(ownerCount(storePath)).toBe(1);
    expect(() => store.getSnapshot("/__probe__.ts", "probe\n")).not.toThrow();

    const verifier = new DatabaseSync(storePath);
    expect(
      (verifier.prepare("SELECT COUNT(*) AS n FROM served_leases").get() as { n: number }).n,
    ).toBe(0);
    verifier.close();

    await detachAgent(token);
    expect(ownerCount(storePath)).toBe(0);
    expect(openDatabaseAtPath(storePath)).toBeUndefined();
  });

  it("teardown ordering: gated deep check → pass → detach/close, cleanup promise awaited", async () => {
    useWorkspace();
    const token = "teardown-order-agent";
    tokens.push(token);
    const store = await loadHashStore(workspace);
    const storePath = hashStorePath(workspace);
    attachStore(storePath, token);
    const events: string[] = [];
    let releaseDeepCheck!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseDeepCheck = resolve;
    });
    // HACK: The exact cleanup `installAgentTools` returns, driven through the
    // HACK: real slot registry and a real store handle; only the pass's deep
    // HACK: check is gated, modelling a slow production pass.
    const cleanup = () =>
      runShutdownTeardown(
        token,
        async () => {
          events.push("detach-start");
          await detachAgent(token);
          events.push("detach-end");
        },
        {
          passDeps: {
            deepCheck: async () => {
              events.push("deepcheck-start");
              await gate;
              events.push("deepcheck-end");
              return true;
            },
          },
        },
      );

    const disposing = cleanup();
    await vi.waitFor(() => expect(events).toContain("deepcheck-start"));
    expect(openDatabaseAtPath(storePath)).toBeDefined();
    expect(events).not.toContain("detach-start");

    releaseDeepCheck();
    await disposing;
    // HACK: Strong form: the handle is closed BEFORE the disposer promise
    // HACK: resolves — no polling after the await.
    expect(handleClosed(store)).toBe(true);

    const at = (e: string) => events.indexOf(e);
    expect(at("deepcheck-end")).toBeGreaterThanOrEqual(0);
    expect(at("deepcheck-end")).toBeLessThan(at("detach-start"));
    expect(at("detach-start")).toBeLessThan(at("detach-end"));
    expect(ownerCount(storePath)).toBe(0);
  });

  it("production wiring: a failing deep check on a real store quarantines and recreates it", async () => {
    useWorkspace();
    const token = "heal-agent";
    tokens.push(token);
    await loadHashStore(workspace);
    const storePath = hashStorePath(workspace);
    attachStore(storePath, token);
    const liveDb = openDatabaseAtPath(storePath)!;
    liveDb.exec("CREATE TABLE IF NOT EXISTS blob_churn (data BLOB NOT NULL)");
    const blobInsert = liveDb.prepare("INSERT INTO blob_churn VALUES (zeroblob(1048576))");
    for (let i = 0; i < 4; i++) blobInsert.run();
    liveDb.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    liveDb.exec("PRAGMA cache_size = 10");
    const pageSize = Number(
      (liveDb.prepare("PRAGMA page_size").get() as { page_size: number }).page_size,
    );
    const size = statSync(storePath).size;
    expect(size).toBeGreaterThan(pageSize * 4);
    // HACK: corrupt the last page's structural header — janitor families never read it, integrity_check walks it
    const bytes = Buffer.alloc(512, 0xff);
    const fd = openSync(storePath, "r+");
    try {
      writeSync(fd, bytes, 0, bytes.length, size - pageSize);
    } finally {
      closeSync(fd);
    }

    const outcomes = await runShutdownJanitorPass(token);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ ran: true, deepCheckFailed: true, rebuilt: true });
    expect(liveDb.isOpen).toBe(false);

    const dir = join(storePath, "..");
    const quarantined = readdirSync(dir).filter((f) => f.includes(".corrupt-"));
    expect(quarantined.length).toBeGreaterThanOrEqual(1);
    expect(
      quarantined.some((f) => f.startsWith(`hash-store-v${HASH_STORE_VERSION}.sqlite.corrupt-`)),
    ).toBe(true);

    const reopened = openDatabaseAtPath(storePath)!;
    expect(reopened).toBeDefined();
    expect(reopened === liveDb).toBe(false);
    const rows = reopened.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
    expect(rows).toEqual([{ integrity_check: "ok" }]);
    expect(existsSync(storePath)).toBe(true);
  });

  it("two agents, one store: heal is refused while B's scope holds a transaction, B commits, then heal proceeds", async () => {
    useWorkspace();
    const tokenA = "heal-agent-a";
    const tokenB = "heal-agent-b";
    tokens.push(tokenA, tokenB);
    await loadHashStore(workspace);
    const storePath = hashStorePath(workspace);
    attachStore(storePath, tokenA);
    attachStore(storePath, tokenB);
    const liveDb = openDatabaseAtPath(storePath)!;

    let releaseB!: () => void;
    const bGate = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    let signalBReady!: () => void;
    const bReady = new Promise<void>((resolve) => {
      signalBReady = resolve;
    });
    let bCommitted = false;
    const bScope = withStoreScope(storePath, async () => {
      liveDb.exec("BEGIN IMMEDIATE");
      liveDb.prepare("INSERT INTO meta (key, value) VALUES ('b-marker', '1')").run();
      signalBReady();
      await bGate;
      liveDb.exec("COMMIT");
      bCommitted = true;
    });
    await bReady;

    const outcomes = await runShutdownJanitorPass(tokenA, {
      passDeps: { deepCheck: () => false },
    });
    const handleAfterA = openDatabaseAtPath(storePath);
    releaseB();
    await bScope;
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ ran: true, deepCheckFailed: true, rebuilt: false });
    expect(handleAfterA).toBe(liveDb);
    expect(bCommitted).toBe(true);
    expect(
      (liveDb.prepare("SELECT value FROM meta WHERE key = 'b-marker'").get() as { value: string })
        .value,
    ).toBe("1");

    await expect(rebuildStoreAtPath(storePath)).resolves.toBe(true);
    expect(openDatabaseAtPath(storePath)).toBeDefined();
    expect(openDatabaseAtPath(storePath) === liveDb).toBe(false);
  });

  it("concurrent load during a rebuild quarantine does not deadlock against the exclusive hold", async () => {
    useWorkspace();
    const token = "race-agent";
    tokens.push(token);
    await loadHashStore(workspace);
    const storePath = hashStorePath(workspace);
    attachStore(storePath, token);
    // HACK: rebuildStoreAtPath acquires the exclusive hold synchronously, then
    // HACK: awaits the quarantine renames; starting the load in the same tick makes
    // HACK: it register a foreign opening waiting on that hold, which the reopen
    // HACK: must not join, or the two wait on each other.
    const rebuilding = rebuildStoreAtPath(storePath);
    const loading = loadHashStore(workspace);
    const settled = await Promise.race([
      Promise.all([rebuilding, loading]).then(() => "settled" as const),
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 10_000)),
    ]);
    expect(settled).toBe("settled");
    await expect(rebuilding).resolves.toBe(true);
    const store = await loading;
    expect(store).toBeDefined();
    expect(openDatabaseAtPath(storePath)).toBeDefined();
  });

  it("quarantine moves every sibling and never overwrites a colliding target", async () => {
    useWorkspace();
    const dir = join(home, "quarantine");
    mkdirSync(dir, { recursive: true });
    const storePath = join(dir, "hash-store-v13.sqlite");
    const main = storePath;
    const wal = `${storePath}-wal`;
    const shm = `${storePath}-shm`;
    const journal = `${storePath}-journal`;
    for (const [path, body] of [
      [main, "main-bytes"],
      [wal, "wal-bytes"],
      [shm, "shm-bytes"],
      [journal, "journal-bytes"],
    ] as const) {
      writeFileSync(path, body);
    }
    const suffix = ".corrupt-1700000000000-4242-deadbeef";
    writeFileSync(`${main}${suffix}`, "pre-existing-sentinel");
    await __quarantineStoreForTests(storePath, suffix);
    expect(existsSync(main)).toBe(false);
    // HACK: the colliding sentinel keeps its bytes; the quarantined main file
    // HACK: lands at the next suffix instead of overwriting it.
    expect(readFileSync(`${main}${suffix}`, "utf-8")).toBe("pre-existing-sentinel");
    // HACK: one coherent suffix group — the main collision advances the whole
    // HACK: family, so no sibling lands at the colliding base suffix.
    expect(readFileSync(`${main}${suffix}-1`, "utf-8")).toBe("main-bytes");
    expect(existsSync(`${wal}${suffix}`)).toBe(false);
    expect(readFileSync(`${wal}${suffix}-1`, "utf-8")).toBe("wal-bytes");
    expect(readFileSync(`${shm}${suffix}-1`, "utf-8")).toBe("shm-bytes");
    expect(readFileSync(`${journal}${suffix}-1`, "utf-8")).toBe("journal-bytes");
  });

  it("quarantine keeps one coherent suffix group when a later sibling collides", async () => {
    useWorkspace();
    const dir = join(home, "quarantine-coherent");
    mkdirSync(dir, { recursive: true });
    const storePath = join(dir, "hash-store-v13.sqlite");
    const main = storePath;
    const wal = `${storePath}-wal`;
    const shm = `${storePath}-shm`;
    const journal = `${storePath}-journal`;
    for (const [path, body] of [
      [main, "main-bytes"],
      [wal, "wal-bytes"],
      [shm, "shm-bytes"],
      [journal, "journal-bytes"],
    ] as const) {
      writeFileSync(path, body);
    }
    const suffix = ".corrupt-1700000000000-4242-coherent";
    writeFileSync(`${shm}${suffix}`, "shm-sentinel");
    await __quarantineStoreForTests(storePath, suffix);
    expect(readFileSync(`${shm}${suffix}`, "utf-8")).toBe("shm-sentinel");
    for (const [path, body] of [
      [main, "main-bytes"],
      [wal, "wal-bytes"],
      [shm, "shm-bytes"],
      [journal, "journal-bytes"],
    ] as const) {
      expect(existsSync(path)).toBe(false);
      expect(existsSync(`${path}${suffix}`)).toBe(path === shm);
      expect(readFileSync(`${path}${suffix}-1`, "utf-8")).toBe(body);
    }
  });
});

describe("HMR-like reload dedupe via the persistent stamp (#392)", () => {
  let dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs = [];
  });

  function newDbFile(): string {
    const dir = mkdtempSync(join(tmpdir(), "janitor392-"));
    dirs.push(dir);
    const path = join(dir, "hash-store-v13.sqlite");
    const db = new DatabaseSync(path);
    db.exec("PRAGMA journal_mode = WAL");
    ensureLineageTables(db);
    db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.exec(
      "CREATE TABLE IF NOT EXISTS file_undo (" +
        "path TEXT NOT NULL, session_id TEXT NOT NULL, updated_at INTEGER NOT NULL, " +
        "PRIMARY KEY (session_id, path))",
    );
    db.exec(
      "CREATE TABLE IF NOT EXISTS served_session_meta (" +
        "session_id TEXT NOT NULL, file_path TEXT NOT NULL, hashes TEXT NOT NULL, " +
        "updated_at INTEGER NOT NULL, PRIMARY KEY (session_id, file_path))",
    );
    db.prepare(
      "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, " +
        "served_snapshot_hash, served_line_number, updated_at, retired_at) " +
        "VALUES ('s', '/file.ts', 'AAAA', 1, 'canon', ?, 1, ?, NULL)",
    ).run("deadbeef", activeLeaseCutoff(NOW) - 1);
    db.close();
    return path;
  }

  function leaseCount(path: string): number {
    const db = new DatabaseSync(path);
    try {
      return (db.prepare("SELECT COUNT(*) AS n FROM served_leases").get() as { n: number }).n;
    } finally {
      db.close();
    }
  }

  it("a reopened store (new face, new process shape) stays throttled by the stamp", async () => {
    const path = newDbFile();
    const events: string[] = [];

    const db1 = new DatabaseSync(path);
    const face1 = createDbJanitorStoreFace(db1);
    const first = fakeDeps(events, new Map([[path, face1]]), {
      pathsForAgent: () => [path],
    });
    const firstOutcomes = await runShutdownJanitorPass("agent-1", first);
    expect(firstOutcomes[0]).toMatchObject({ ran: true, reason: "ran" });
    expect(firstOutcomes[0]!.counts.expiredActiveLeases).toBe(1);
    expect(leaseCount(path)).toBe(0);
    db1.close();

    const db2 = new DatabaseSync(path);
    db2
      .prepare(
        "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, " +
          "served_snapshot_hash, served_line_number, updated_at, retired_at) " +
          "VALUES ('s', '/file.ts', 'BBBB', 1, 'canon', ?, 1, ?, NULL)",
      )
      .run("deadbeef", activeLeaseCutoff(NOW) - 1);
    const face2 = createDbJanitorStoreFace(db2);
    const second = fakeDeps(events, new Map([[path, face2]]), {
      pathsForAgent: () => [path],
    });
    await expect(runShutdownJanitorPass("agent-1", second)).resolves.toEqual([]);
    expect(leaseCount(path)).toBe(1);
    db2.close();

    expect(existsSync(path)).toBe(true);
  });
});
