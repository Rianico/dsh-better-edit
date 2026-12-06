/**
 * Regression tests for the per-workspace store: every tool call resolves the
 * store at `<workspace>/.dsh_better_edit/` (the workspace being the session
 * cwd carried by `withWorkspace`), and parallel workspaces keep separate
 * stores — snapshots, served rows, and undo history never leak between them.
 * @module dsh-better-edit/workspace-store.test
 */

import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { withWorkspace, workspaceCwd } from "../../src/workspace-context.js";
import { hashStorePath, storeFileNameFor } from "../../src/store-tenancy.js";
import { HASH_STORE_VERSION } from "../../src/constants.js";
import { loadHashStore, shutdownHashStore } from "../../src/hash-store.js";
import { recordServed, loadServed } from "../../src/session-view.js";
import { lineHashes } from "../../src/hashline/index.js";
import { initHasher } from "../../src/hashline/hash-assign.js";

function tempWorkspace(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("workspace context", () => {
  it("carries the workspace cwd through the async execution", async () => {
    const cwd = tempWorkspace("dsh-ws-ctx-");
    try {
      let seen: string | undefined;
      await withWorkspace(cwd, async () => {
        seen = workspaceCwd();
      });
      expect(seen).toBe(cwd);
      expect(workspaceCwd()).toBeUndefined();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  async function withEnv(
    env: Record<string, string | undefined>,
    fn: () => Promise<void>,
  ): Promise<void> {
    const prev: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(env)) {
      prev[k] = process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      await fn();
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  it("resolves the store file under <workspace>/.dsh_better_edit when storeDir=workspace", async () => {
    const cwd = tempWorkspace("dsh-ws-path-");
    await withEnv({ DSH_BETTER_EDIT_STORE_DIR: "workspace" }, async () => {
      const { _resetConfigCache } = await import("../../src/store-config.js");
      _resetConfigCache();
      try {
        expect(hashStorePath(cwd)).toBe(
          join(cwd, ".dsh_better_edit", storeFileNameFor(HASH_STORE_VERSION)),
        );
        await withWorkspace(cwd, async () => {
          await loadHashStore();
        });
        expect(existsSync(hashStorePath(cwd))).toBe(true);
      } finally {
        const { _resetConfigCache: r } = await import("../../src/store-config.js");
        r();
        shutdownHashStore();
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  });

  it("resolves the store file under central runtime/<name>-<hash8> by default", async () => {
    const cwd = tempWorkspace("dsh-ws-path-");
    const tmpHome = mkdtempSync(join(tmpdir(), "dsh-home-"));
    await withEnv({ DSH_BETTER_EDIT_STORE_DIR: undefined, DSH_HOME: tmpHome }, async () => {
      const { _resetConfigCache } = await import("../../src/store-config.js");
      const { hashStorePath: hsp } = await import("../../src/store-tenancy.js");
      _resetConfigCache();
      try {
        const p = hsp(cwd);
        expect(p).toContain(join("runtime"));
        expect(p.endsWith(storeFileNameFor(HASH_STORE_VERSION))).toBe(true);
        await withWorkspace(cwd, async () => {
          await loadHashStore();
        });
        expect(existsSync(p)).toBe(true);
      } finally {
        const { _resetConfigCache: r } = await import("../../src/store-config.js");
        r();
        shutdownHashStore();
        rmSync(cwd, { recursive: true, force: true });
        rmSync(tmpHome, { recursive: true, force: true });
      }
    });
  });
});

describe("workspace isolation", () => {
  it("keeps snapshots in separate stores per workspace", async () => {
    await initHasher();
    const a = tempWorkspace("dsh-ws-a-");
    const b = tempWorkspace("dsh-ws-b-");
    const content = "one\ntwo\nthree\n";
    try {
      await withWorkspace(a, async () => {
        await lineHashes(content, join(a, "f.txt"));
      });

      await withWorkspace(b, async () => {
        const store = await loadHashStore();
        expect(store.getSnapshot(join(a, "f.txt"), content, false)).toBeUndefined();
      });

      await withWorkspace(a, async () => {
        const store = await loadHashStore();
        expect(store.getSnapshot(join(a, "f.txt"), content, false)).toBeDefined();
      });
    } finally {
      shutdownHashStore();
      rmSync(a, { recursive: true, force: true });
      rmSync(b, { recursive: true, force: true });
    }
  });
});

describe("stale served tail (regression)", () => {
  it("truncates the served array to the current line count on a whole-file serve, so a surviving hash never claims two positions", async () => {
    await initHasher();
    const ws = tempWorkspace("dsh-ws-tail-");
    const path = join(ws, "f.txt");
    const session = "sess-tail";
    try {
      await withWorkspace(ws, async () => {
        const big = "a\nb\nc\nd\ne\nf\ng\nh\n";
        writeFileSync(path, big);
        const bigHashes = await lineHashes(big, path);
        await recordServed(
          session,
          path,
          bigHashes.map((h, i) => ({ position: i, hash: h })),
          bigHashes.length,
        );

        const small = "b\nc\n";
        writeFileSync(path, small);
        const smallHashes = await lineHashes(small, path);
        await recordServed(
          session,
          path,
          smallHashes.map((h, i) => ({ position: i, hash: h })),
          smallHashes.length,
        );

        const served = await loadServed(session, path);
        expect(served.length).toBe(smallHashes.length);
        const counts = new Map<string, number>();
        for (const h of served) {
          if (h === null) continue;
          counts.set(h, (counts.get(h) ?? 0) + 1);
        }
        expect([...counts.values()].every((c) => c === 1)).toBe(true);
      });
    } finally {
      shutdownHashStore();
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
