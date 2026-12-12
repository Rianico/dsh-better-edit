/**
 * The self-heal watcher against the real 0.2.2 registry (`dsh-tools-next` alias).
 *
 * `step-admission-identity.test.ts` proves a post-resolve removal turns an advertised
 * name into `UNKNOWN_TOOL` but never starts the watcher. This suite is that gap: an
 * unrelated `tools/change` (a sibling or delegated-child registration) must not cost
 * a held step its tools, while a genuine takeover still heals in the noticing turn.
 * Cordis shares one hook registry across the scope chain, so the agent-scope listener
 * sees service-level emissions in this host.
 * @module test/integration/self-heal-step-admission
 */
import { createScope } from "@deepseek-ai/dsh-scope";
import { Session } from "@deepseek-ai/dsh-session";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { localIO } from "../../src/fs-bridge.js";
import { createSelfHealWatcher } from "../../src/self-heal.js";
import { buildEditTool } from "../../src/tool-edit.js";
import { buildReadTool } from "../../src/tool-read.js";
import { getAgentScopedToolLayer } from "../../src/reclaim.js";
import { makeTestSandbox } from "../support/fixtures.js";
import {
  createHost,
  definition,
  dispatch,
  resolveStep,
  scopedTools,
  type Host,
  type ResolvedSet,
} from "./support/tools-next-host.js";
interface WatchedSetup {
  host: Host;
  agentKey: { id: string; session: unknown };
  readDef: unknown;
  editDef: unknown;
  undoDef: unknown;
  held: ResolvedSet;
  changes: number;
  stateLines: () => Array<Record<string, unknown>>;
  stop: () => void;
  disposeWatched: () => void;
  register: (def: unknown) => () => void;
  disposeRead: () => void;
  layer: ReturnType<typeof getAgentScopedToolLayer>;
}

const FILE_TEXT = "alpha line\nbeta line\n";

async function startWatchedSetup(): Promise<WatchedSetup> {
  const host = createHost();
  const agentKey = {
    id: "agent-1",
    session: Session.create("self-heal-349" as never),
  };
  const scope = createScope(host.root, agentKey);
  const register = (def: unknown): (() => void) => scopedTools(scope.ctx).register(def);

  const readDef = buildReadTool(localIO());
  const editDef = buildEditTool(localIO(), makeTestSandbox());
  const undoDef = definition("undo_last_edit");
  const disposers = [register(readDef), register(editDef), register(undoDef)];

  const warnCalls: string[] = [];
  const stateLines = (): Array<Record<string, unknown>> =>
    warnCalls
      .filter((message) => message.includes("tool state"))
      .map((message) => {
        const start = message.indexOf("{");
        return JSON.parse(message.slice(start, message.lastIndexOf("}") + 1)) as Record<
          string,
          unknown
        >;
      });

  const stop = createSelfHealWatcher({
    agentId: agentKey.id,
    rootCtx: {
      logger: {
        warn(message: string) {
          warnCalls.push(message);
        },
        error() {},
      },
      get: (service: string) => (service === "tools" ? (host.tools as object) : undefined),
    },
    agent: agentKey,
    agentCtx: scope.ctx as unknown as {
      tools: { register(def: unknown): () => void };
      on(event: string, handler: () => void): () => void;
    },
    toolsSvc: host.tools,
    hashReadDef: readDef,
    hashEditDef: editDef,
    hashUndoDef: undoDef,
    healMinIntervalMs: 0,
  });

  const setup: WatchedSetup = {
    host,
    agentKey,
    readDef,
    editDef,
    undoDef,
    held: await resolveStep(host, agentKey),
    changes: 0,
    stateLines,
    stop,
    disposeWatched: () => {
      for (const dispose of disposers) dispose();
    },
    register,
    disposeRead: () => disposers[0]!(),
    layer: getAgentScopedToolLayer(host.tools, agentKey, scope.ctx),
  };
  host.root.on("tools/change", () => {
    setup.changes += 1;
  });
  return setup;
}

describe("self-heal against the real 0.2.2 registry", () => {
  it("keeps a held step's read and edit executable across a sibling registration", async () => {
    const setup = await startWatchedSetup();
    const { host, agentKey, held, readDef, editDef } = setup;
    const file = join(mkdtempSync(join(tmpdir(), "p349-")), "held.txt");
    writeFileSync(file, FILE_TEXT, "utf-8");
    const readBefore = host.tools.get("read", agentKey);
    setup.changes = 0;

    try {
      setup.register(definition("sibling"));

      expect(setup.changes, "one unrelated registration, no heal churn").toBe(1);
      expect(host.tools.get("read", agentKey)).toBe(readBefore);
      expect(host.tools.executable("read", agentKey, held)).toBe(readDef);
      expect(host.tools.executable("edit", agentKey, held)).toBe(editDef);
      expect(
        host.tools
          .schemas(agentKey, held)
          .map((schema) => schema.name)
          .sort(),
      ).toEqual(["edit", "read", "undo_last_edit"]);

      const outcome = await dispatch(host, "read", held, agentKey, { path: file });
      expect(outcome.result.isError).toBe(false);
      expect(JSON.stringify(outcome.result.content)).toContain("alpha line");
      expect(setup.stateLines()).toEqual([]);
    } finally {
      setup.stop();
      setup.disposeWatched();
    }
  });

  it("keeps the held step across a delegated child's registration", async () => {
    const setup = await startWatchedSetup();
    const { host, agentKey, held, readDef, editDef } = setup;
    setup.changes = 0;
    const childKey = { id: "child-1" };
    const child = createScope(host.root, childKey, { parent: agentKey });

    try {
      scopedTools(child.ctx).register(definition("read"));

      expect(setup.changes, "child creation churns nothing").toBe(1);
      expect(host.tools.executable("read", agentKey, held)).toBe(readDef);
      expect(host.tools.executable("edit", agentKey, held)).toBe(editDef);
      const childFile = join(mkdtempSync(join(tmpdir(), "p349-child-")), "held.txt");
      writeFileSync(childFile, FILE_TEXT, "utf-8");
      const outcome = await dispatch(host, "read", held, agentKey, { path: childFile });
      expect(outcome.result.isError).toBe(false);
      expect(JSON.stringify(outcome.result.content)).toContain("alpha line");
    } finally {
      setup.stop();
      setup.disposeWatched();
      await child.dispose();
    }
  });

  it("still heals a genuine takeover in the noticing turn", async () => {
    const setup = await startWatchedSetup();
    const { host, agentKey, held, readDef } = setup;

    try {
      setup.layer!.data!.set("read", { definition: definition("read"), when: undefined });
      setup.register(definition("sibling"));

      expect(host.tools.get("read", agentKey)).toBe(readDef);
      expect(host.tools.executable("read", agentKey)).toBe(readDef);
      const healed = setup.stateLines().filter((line) => line.tool === "read");
      expect(healed).toEqual([
        expect.objectContaining({ active: "plugin", gap: false, backoffMs: 0 }),
      ]);

      expect(host.tools.executable("read", agentKey, held)).toBeUndefined();
      const churned = await dispatch(host, "read", held, agentKey, { path: "unused.txt" });
      expect(churned.result.error?.info?.code).toBe("UNKNOWN_TOOL");
    } finally {
      setup.stop();
      setup.disposeWatched();
    }
  });
});
