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
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
  runShutdownJanitorPass,
  runSteadyStateJanitorPass,
  type JanitorLifecycleDeps,
} from "../../src/janitor-lifecycle.js";
import { activeLeaseCutoff } from "../../src/lease-expiry.js";
import { loadHashStore, openDatabaseAtPath, shutdownHashStore } from "../../src/hash-store.js";
import { attachStore, detachAgent, ownerCount } from "../../src/store-lifecycle-slot.js";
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
