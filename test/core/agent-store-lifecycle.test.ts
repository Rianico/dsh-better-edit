/**
 * Agent-store wiring: per-call attach + scope, and the agent's teardown-time detach.
 *
 * Production bindings only: `src/hash-store.ts` binds the lifecycle hooks at module load, so this
 * file never reconfigures them. Every case drives a real tool definition over a real temp
 * workspace and a real sqlite handle, and each synchronous 1 → 0 close is asserted before the
 * first `await`.
 *
 * Ref: docs/adr/0057-session-scoped-per-workspace-store-lifecycle.md
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ToolExecution, ToolRunContext } from "@deepseek-ai/dsh-tools";

import { initHasher } from "../../src/hashline/hash-assign.js";
import { wrapToolWithAgentStore } from "../../src/agent-store.js";
import { loadHashStore, shutdownHashStore, type HashStore } from "../../src/hash-store.js";
import { apply } from "../../src/index.js";
import {
  _slotCountForTests,
  agentPathCount,
  attachStore,
  detachAgent,
  isDraining,
  ownerCount,
} from "../../src/store-lifecycle-slot.js";
import { _resetConfigCache } from "../../src/store-config.js";
import { hashStorePath, storeFileNameFor } from "../../src/store-tenancy.js";
import { HASH_STORE_VERSION } from "../../src/constants.js";
import { localIO } from "../../src/fs-bridge.js";
import { buildReadTool } from "../../src/tool-read.js";
import { buildEditTool } from "../../src/tool-edit.js";
import { registerWriteHook } from "../../src/write-hook.js";
import { execCwd } from "../../src/workspace-context.js";
import { activeLeaseCutoff } from "../../src/lease-expiry.js";
import { JANITOR_LAST_RUN_META_KEY } from "../../src/store-janitor.js";
import {
  getText,
  getWritableTempRoot,
  makeExec,
  makeTestSandbox,
  setupIntegrationTest,
} from "../support/fixtures.js";
import { captureConsoleWarnings, type ConsoleWarnings } from "../support/console-warnings.js";

/** The one visible sink every plugin notice lands on, restored by the suite's `afterEach`. */
let consoleWarnings: ConsoleWarnings;

beforeEach(() => {
  consoleWarnings = captureConsoleWarnings();
});
/**
 * Liveness of the connection a store actually holds. The public `HashStore` surface exposes no
 * handle, and a closed `node:sqlite` connection finalizes its prepared statements — so a read
 * that must otherwise succeed is the honest probe: it returns on a live handle and throws
 * `ERR_INVALID_STATE` once the handle closed.
 */
function handleIsOpen(store: HashStore): boolean {
  try {
    store.getSnapshot("/__liveness-probe__.ts", "probe\n");
    return true;
  } catch (error) {
    if ((error as { code?: unknown }).code === "ERR_INVALID_STATE") return false;
    throw error;
  }
}

/** Two microtask ticks: enough for the detach's `finally` (the prune) and a `.catch` to run. */
function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => queueMicrotask(() => queueMicrotask(resolve)));
}

type MakeExec = (args: unknown) => ToolExecution;

/** Run one real tool body the way the registry does: parsed args plus the execution context. */
async function callTool(
  tool: { execute: (args: unknown, exec: ToolRunContext) => Promise<unknown> },
  args: unknown,
  exec: MakeExec,
): Promise<unknown> {
  return tool.execute(args, exec(args) as unknown as ToolRunContext);
}

/** The minimal agent-scoped host the install needs: a layer, a register, an effect. */
interface StubHost {
  rootCtx: {
    get(service: string): unknown;
    fs: { sandboxMode: undefined };
    systemPrompt: { getSectionOrder(): number };
    on(event: string, handler: (payload: unknown) => void): () => void;
  };
  agent: { id: string; ctx?: unknown };
  /** The agent-scoped tool layer `installAgentTools` registered into (`layer.get(name)`). */
  layer: { get(name: string): unknown };
  rootListeners: Map<string, (payload: unknown) => void>;
  readonly warnings: readonly string[];
  /**
   * Run the effect cleanups the way Cordis runs them at disposal: await
   * each promise-returning disposer in turn, and only then dispatch the
   * post-teardown `agent/disposed` marker into `disposedEvents`.
   */
  disposeAgent(): Promise<void>;
  /** Post-teardown notifications, in dispatch order. */
  readonly disposedEvents: string[];
}

/**
 * Stub host modelled on the DSH named-entry registry: one agent-scoped layer whose register
 * throws on a duplicate name, plus the optional services read through `ctx.get`. Deliberately
 * minimal — this case only needs the install to reach its `agent.ctx.effect` teardown.
 */
function createStubHost(agentId: string): StubHost {
  const layerData = new Map<string, unknown>();
  const layer = {
    get: (name: string) => layerData.get(name),
    data: layerData,
  };
  const agent: { id: string; ctx?: unknown } = { id: agentId };
  const scoped = new Map<unknown, { tools: typeof layer }>([[agent, { tools: layer }]]);
  const toolsSvc = {
    get: (name: string, scope?: unknown) => (scope === undefined ? layer.get(name) : undefined),
    layers: { scoped },
  };
  const cleanups: Array<() => unknown> = [];
  const disposedEvents: string[] = [];
  const agentCtx = {
    tools: {
      register(def: { name: string }) {
        if (layerData.has(def.name)) {
          throw new Error(`tool "${def.name}" is already registered in this scope`);
        }
        layerData.set(def.name, def);
        return () => {
          layerData.delete(def.name);
        };
      },
    },
    systemPrompt: {
      section() {
        return () => {};
      },
    },
    on() {
      return () => {};
    },
    effect(fn: () => unknown) {
      const cleanup = fn();
      if (typeof cleanup === "function") cleanups.push(cleanup as () => unknown);
      return () => {};
    },
  };
  agent.ctx = agentCtx;

  const rootListeners = new Map<string, (payload: unknown) => void>();
  const rootCtx = {
    get(service: string) {
      if (service === "tools") return toolsSvc;
      return undefined;
    },
    fs: { sandboxMode: undefined as undefined },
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
    rootListeners,
    warnings: consoleWarnings.messages,
    disposedEvents,
    async disposeAgent() {
      for (const run of cleanups) await run();
      disposedEvents.push("agent/disposed", "session/disposed");
    },
  };
}

/** Mount the plugin on the stub host exactly as the harness does. */
function mount(host: StubHost): void {
  apply(host.rootCtx as never);
  const listener = host.rootListeners.get("agent/created");
  if (listener === undefined) {
    throw new Error("apply() did not register the agent/created listener");
  }
  listener({ agent: host.agent });
}
describe("agent-store — attach, scope and teardown wiring", () => {
  let home: string;
  let workspace: string;
  const usedTokens: string[] = [];

  beforeAll(async () => {
    await initHasher();
  });

  beforeEach(async () => {
    home = await mkdtemp(join(await getWritableTempRoot(), "dsh-agent-store-"));
    workspace = join(home, "workspace");
    await mkdir(workspace, { recursive: true });
    vi.stubEnv("HOME", home);
    vi.stubEnv("DSH_HOME", join(home, ".dsh"));
    vi.stubEnv("XDG_CONFIG_HOME", "");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const token of usedTokens.splice(0)) await detachAgent(token);
    shutdownHashStore();
    vi.unstubAllEnvs();
    _resetConfigCache();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  });

  function useToken(token: string): string {
    usedTokens.push(token);
    return token;
  }

  it("A. one agent, one workspace: repeated calls attach idempotently", async () => {
    await writeFile(join(workspace, "a.txt"), "alpha\nbeta\n", "utf-8");
    const token = useToken("agent-1");
    const readTool = wrapToolWithAgentStore(buildReadTool(localIO()));
    const exec = makeExec(workspace, token);

    await callTool(readTool, { path: "a.txt" }, exec);
    await callTool(readTool, { path: "a.txt" }, exec);

    const storePath = hashStorePath(workspace);
    expect(ownerCount(storePath)).toBe(1);
    expect(agentPathCount(token)).toBe(1);

    const store = await loadHashStore(workspace);
    expect(handleIsOpen(store)).toBe(true);
  });

  it("B. one agent across two workspaces claims both, and one detach closes both", async () => {
    const workspaceB = join(home, "workspace-b");
    await mkdir(workspaceB, { recursive: true });
    await writeFile(join(workspace, "b.txt"), "alpha\n", "utf-8");
    await writeFile(join(workspaceB, "b.txt"), "beta\n", "utf-8");
    const token = useToken("mover");
    const readTool = wrapToolWithAgentStore(buildReadTool(localIO()));

    await callTool(readTool, { path: "b.txt" }, makeExec(workspace, token));
    await callTool(readTool, { path: "b.txt" }, makeExec(workspaceB, token));

    const pathA = hashStorePath(workspace);
    const pathB = hashStorePath(workspaceB);
    expect(agentPathCount(token)).toBe(2);
    expect(ownerCount(pathA)).toBe(1);
    expect(ownerCount(pathB)).toBe(1);

    const storeA = await loadHashStore(workspace);
    const storeB = await loadHashStore(workspaceB);

    const detached = detachAgent(token);
    expect(handleIsOpen(storeA)).toBe(false);
    expect(handleIsOpen(storeB)).toBe(false);
    await detached;
    expect(agentPathCount(token)).toBe(0);
  });

  it("C. two agents sharing a workspace: the last detach closes the handle", async () => {
    await writeFile(join(workspace, "c.txt"), "gamma\n", "utf-8");
    const first = useToken("a");
    const second = useToken("b");
    const readTool = wrapToolWithAgentStore(buildReadTool(localIO()));

    await callTool(readTool, { path: "c.txt" }, makeExec(workspace, first));
    await callTool(readTool, { path: "c.txt" }, makeExec(workspace, second));

    const storePath = hashStorePath(workspace);
    expect(ownerCount(storePath)).toBe(2);
    const store = await loadHashStore(workspace);

    await detachAgent(first);
    expect(ownerCount(storePath)).toBe(1);
    expect(handleIsOpen(store)).toBe(true);

    const detached = detachAgent(second);
    expect(handleIsOpen(store)).toBe(false);
    await detached;
  });

  it("D. an in-flight call defers the close to the end of its own body", async () => {
    const store = await loadHashStore(workspace);
    const storePath = hashStorePath(workspace);
    const token = useToken("busy");

    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let probed: string[] | undefined;

    const fake = wrapToolWithAgentStore({
      async execute(_args: never, exec: ToolRunContext) {
        const scoped = await loadHashStore(execCwd(exec));
        markStarted();
        await gate;
        probed = scoped.getSnapshot("/__in-flight-probe__.ts", "probe\n");
        return "ok";
      },
    });

    const running = fake.execute({} as never, makeExec(workspace, token)({}) as never);
    await started;
    expect(ownerCount(storePath)).toBe(1);

    const detached = detachAgent(token);
    expect(isDraining(storePath)).toBe(true);
    expect(handleIsOpen(store)).toBe(true);

    releaseGate();
    await expect(running).resolves.toBe("ok");
    expect(probed).toBeUndefined();
    await detached;

    expect(isDraining(storePath)).toBe(false);
    expect(handleIsOpen(store)).toBe(false);
  });

  it("E. the agent teardown runs the due janitor pass, then closes the idle store", async () => {
    const host = createStubHost("agent-teardown");
    const token = useToken(host.agent.id);
    mount(host);

    const registered = host.layer.get("read") as {
      execute: (args: unknown, exec: ToolRunContext) => Promise<unknown>;
    };
    expect(registered).toBeDefined();
    const store = await loadHashStore(workspace);
    const storePath = hashStorePath(workspace);

    await registered
      .execute({ path: "missing.txt" }, makeExec(workspace, host.agent.id)({}) as never)
      .catch(() => undefined);
    expect(ownerCount(storePath)).toBe(1);
    expect(agentPathCount(token)).toBe(1);

    const seeder = new DatabaseSync(storePath);
    seeder
      .prepare(
        "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, " +
          "served_snapshot_hash, served_line_number, updated_at, retired_at) " +
          "VALUES ('s', '/seed.ts', 'AAAA', 1, 'canon', '__seed__', 1, ?, NULL)",
      )
      .run(activeLeaseCutoff(Date.now()) - 1);
    seeder.close();

    const slotsBeforeDispose = _slotCountForTests();
    const disposing = host.disposeAgent();
    expect(host.disposedEvents).toEqual([]);
    await disposing;
    // HACK: Strong form: the disposer promise settled only after pass + detach,
    // HACK: and the post-teardown notifications fired after both — the handle is
    // HACK: already closed on the very next assertion, no polling.
    expect(handleIsOpen(store)).toBe(false);
    expect(host.disposedEvents).toEqual(["agent/disposed", "session/disposed"]);
    expect(ownerCount(storePath)).toBe(0);
    expect(_slotCountForTests()).toBe(slotsBeforeDispose - 1);

    const verifier = new DatabaseSync(storePath);
    expect(
      (verifier.prepare("SELECT COUNT(*) AS n FROM served_leases").get() as { n: number }).n,
    ).toBe(0);
    expect(
      (
        verifier.prepare("SELECT value FROM meta WHERE key = ?").get(JANITOR_LAST_RUN_META_KEY) as
          | { value: string }
          | undefined
      )?.value,
    ).toBeTypeOf("string");
    verifier.close();
    const reopened = await loadHashStore(workspace);
    attachStore(storePath, token);
    const closeSpy = vi.spyOn(DatabaseSync.prototype, "close").mockImplementationOnce(() => {
      throw new Error("close exploded in teardown");
    });

    await expect(host.disposeAgent()).resolves.toBeUndefined();
    expect(host.warnings.some((m) => m.includes("store detach failed"))).toBe(true);
    closeSpy.mockRestore();
    await flushMicrotasks();

    const installLines = consoleWarnings.messages.filter((message) =>
      message.startsWith("dsh-better-edit: tool set "),
    );
    expect(installLines).toHaveLength(1);
    expect(handleIsOpen(reopened)).toBe(true);
  });

  it("F. workspace mode: the store lives in the workspace and closes before removal", async () => {
    vi.stubEnv("DSH_BETTER_EDIT_STORE_DIR", "workspace");
    _resetConfigCache();
    const cwd = join(home, "ws-mode");
    await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, "f.txt"), "delta\n", "utf-8");
    const token = useToken("ws-agent");

    const readTool = wrapToolWithAgentStore(buildReadTool(localIO()));
    await callTool(readTool, { path: "f.txt" }, makeExec(cwd, token));

    const storePath = hashStorePath(cwd);
    expect(storePath).toBe(join(cwd, ".dsh_better_edit", storeFileNameFor(HASH_STORE_VERSION)));
    expect(ownerCount(storePath)).toBe(1);
    const store = await loadHashStore(cwd);
    expect(handleIsOpen(store)).toBe(true);

    const detached = detachAgent(token);
    expect(handleIsOpen(store)).toBe(false);
    await detached;
    await expect(rm(cwd, { recursive: true })).resolves.toBeUndefined();
  });

  it("K. central mode: the last detach leaves a closable cache dir, no open fd", async () => {
    await writeFile(join(workspace, "k.txt"), "kappa\n", "utf-8");
    const token = useToken("last-agent");
    const readTool = wrapToolWithAgentStore(buildReadTool(localIO()));
    await callTool(readTool, { path: "k.txt" }, makeExec(workspace, token));

    const store = await loadHashStore(workspace);
    expect(handleIsOpen(store)).toBe(true);

    const detached = detachAgent(token);
    expect(handleIsOpen(store)).toBe(false);
    await detached;

    const reopened = await loadHashStore(workspace);
    expect(reopened).not.toBe(store);
    expect(handleIsOpen(reopened)).toBe(true);

    const cacheDir = dirname(hashStorePath(workspace));
    expect(cacheDir).toBe(
      join(home, ".dsh", "plugins", "dsh-better-edit", "runtime", basename(cacheDir)),
    );
    expect(existsSync(cacheDir)).toBe(true);

    shutdownHashStore();
    await expect(rm(cacheDir, { recursive: true, force: true })).resolves.toBeUndefined();
    expect(existsSync(cacheDir)).toBe(false);
  });

  it("G. a path-resolution fault is reported, never raised: the body still runs", async () => {
    const reported: string[] = [];
    const calls: string[] = [];
    const tool = wrapToolWithAgentStore(
      {
        async execute(_args: never, _exec: ToolRunContext) {
          calls.push("body");
          return "ran";
        },
      },
      (message) => reported.push(message),
    );
    const exec = {
      signal: new AbortController().signal,
      agent: {
        id: "faulty",
        session: { id: "faulty", header: { cwd: workspace } },
        ctx: {
          get: () => ({
            get() {
              throw new Error("cwd lookup exploded");
            },
          }),
        },
      },
      arguments: {},
    } as unknown as ToolExecution;

    await expect(tool.execute({} as never, exec as never)).resolves.toBe("ran");
    expect(calls).toEqual(["body"]);
    expect(reported).toHaveLength(1);
    expect(reported[0]).toContain("store attach failed");
    expect(reported[0]).toContain("cwd lookup exploded");
    expect(agentPathCount("faulty")).toBe(0);

    const defaulted = wrapToolWithAgentStore({
      async execute(_args: never, _exec: ToolRunContext) {
        return "ran-default";
      },
    });
    await expect(defaulted.execute({} as never, exec as never)).resolves.toBe("ran-default");
    const attachLines = consoleWarnings.messages.filter((message) =>
      message.includes("store attach failed"),
    );
    expect(attachLines, "the default reporter writes exactly one visible line").toHaveLength(1);
    expect(attachLines[0]).toContain("cwd lookup exploded");
  });
  it("H. a decorated mutating tool applies the edit and owns the store", async () => {
    await writeFile(join(workspace, "h.txt"), "alpha\nbeta\n", "utf-8");
    const integration = setupIntegrationTest(workspace);
    const token = useToken(integration.sessionKey);
    const readText = getText(await integration.readTool.execute("read", { path: "h.txt" }));
    const betaRow = readText.split("\n").find((line) => line.includes("│beta"));
    expect(betaRow).toBeDefined();
    const hash = betaRow!.split("│")[0]!;

    const edit = wrapToolWithAgentStore(buildEditTool(integration.io, makeTestSandbox()));
    await callTool(
      edit,
      { file: "h.txt", edits: [[hash, hash, "BETA"]] },
      makeExec(workspace, token),
    );

    expect(await readFile(join(workspace, "h.txt"), "utf-8")).toBe("alpha\nBETA\n");
    expect(ownerCount(hashStorePath(workspace))).toBe(1);
  });

  it("I. a close that fails at scope end rejects the call and leaves the handle retryable", async () => {
    const token = useToken("scope-close");
    const store = await loadHashStore(workspace);
    const storePath = hashStorePath(workspace);

    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });

    const fake = wrapToolWithAgentStore({
      async execute(_args: never, _exec: ToolRunContext) {
        markStarted();
        await gate;
        return "ok";
      },
    });

    const call = fake.execute({} as never, makeExec(workspace, token)({}) as never);
    await started;
    expect(ownerCount(storePath)).toBe(1);

    const closeSpy = vi.spyOn(DatabaseSync.prototype, "close").mockImplementationOnce(() => {
      throw new Error("close exploded");
    });
    const detached = detachAgent(token);
    expect(isDraining(storePath)).toBe(true);

    releaseGate();
    await expect(call).rejects.toThrow("close exploded");
    expect(handleIsOpen(store)).toBe(true);
    await expect(detached).resolves.toBeUndefined();
    closeSpy.mockRestore();
  });

  it("J. the write hook is a store user: a write-only agent attaches and the teardown closes", async () => {
    await writeFile(join(workspace, "w.txt"), "hello\n", "utf-8");
    const token = useToken("write-only-agent");
    const store = await loadHashStore(workspace);
    const storePath = hashStorePath(workspace);

    const listeners = new Map<string, (...args: unknown[]) => Promise<unknown>>();
    const agentCtx = {
      on(event: string, handler: (...args: unknown[]) => Promise<unknown>) {
        listeners.set(event, handler);
        return () => listeners.delete(event);
      },
    };
    registerWriteHook(agentCtx as never, localIO());

    const exec = {
      ...makeExec(workspace, token)({ file_path: "w.txt", content: "hello\n" }),
      name: "write",
    } as ToolExecution;

    const verdict = await listeners.get("tools/pre-execute")!(exec, async () => ({
      kind: "accept",
    }));
    expect(verdict).toEqual({ kind: "accept" });
    expect(consoleWarnings.messages).toEqual([]);

    const decision = await listeners.get("tools/post-execute")!(
      exec,
      { isError: false, content: [{ type: "text", text: "wrote" }] },
      async () => ({ kind: "accept" }),
    );
    expect(decision).toMatchObject({ kind: "accept" });

    expect(ownerCount(storePath)).toBe(1);
    const detached = detachAgent(token);
    expect(handleIsOpen(store)).toBe(false);
    await detached;
  });
});
