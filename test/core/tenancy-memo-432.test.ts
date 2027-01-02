/**
 * Ticket #432 part 2: tenancy derive-once + stat-validated memo. Covers the memo hit,
 * dev/ino identity invalidation (injected and real symlink retarget), config/env switches,
 * the bounded entry ceiling, sidecar re-validation on hits, TTL expiry, caller-copy safety,
 * and stat-error fallthrough.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { statSync as realStatSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { _resetConfigCache } from "../../src/store-config.js";
import {
  resetTenancyMemoForTests,
  setTenancyMemoOptionsForTests,
  tenancyFor,
} from "../../src/store-tenancy.js";
import { MAX_TENANCY_MEMO_ENTRIES, TENANCY_MEMO_TTL_MS } from "../../src/constants.js";
import { withTempDir } from "../support/fixtures.js";

const originalStoreDir = process.env.DSH_BETTER_EDIT_STORE_DIR;

function setStoreDirEnv(value: string | undefined): void {
  if (value === undefined) delete process.env.DSH_BETTER_EDIT_STORE_DIR;
  else process.env.DSH_BETTER_EDIT_STORE_DIR = value;
}

beforeEach(() => {
  setStoreDirEnv(undefined);
  _resetConfigCache();
  setTenancyMemoOptionsForTests(undefined);
  resetTenancyMemoForTests();
});

afterEach(() => {
  setStoreDirEnv(originalStoreDir);
  _resetConfigCache();
  setTenancyMemoOptionsForTests(undefined);
  resetTenancyMemoForTests();
});

describe("tenancy memo (#432)", () => {
  it("hits the memo for repeated calls on one lexical path with a single canonical derive", async () => {
    await withTempDir("tenancy-memo-hit-", async (dir) => {
      const ws = join(dir, "ws");
      await mkdir(ws);
      let canonicalCalls = 0;
      setTenancyMemoOptionsForTests({
        canonical: (path) => {
          canonicalCalls++;
          return path;
        },
        now: () => 1_000,
      });

      const first = tenancyFor(ws);
      const second = tenancyFor(ws);

      expect(canonicalCalls).toBe(1);
      expect(second).toEqual(first);
      expect(first.mode).toBe("central");
      expect(first.canonical).toBe(ws);
      expect(first.dir.startsWith(join(dir, ".dsh", "plugins", "dsh-better-edit", "runtime"))).toBe(
        true,
      );
      expect((await readFile(join(first.dir, ".wsPath"), "utf-8")).trim()).toBe(ws);
    });
  });

  it("invalidates on dev/ino identity changes with an injected stat read", async () => {
    await withTempDir("tenancy-memo-ino-", async (dir) => {
      const ws = join(dir, "ws");
      await mkdir(ws);
      let canonicalCalls = 0;
      let suffix = "";
      let ino = 10;
      setTenancyMemoOptionsForTests({
        canonical: (path) => {
          canonicalCalls++;
          return `${path}${suffix}`;
        },
        statSync: () => ({ dev: 1, ino }),
        now: () => 1_000,
      });

      const first = tenancyFor(ws);
      expect(canonicalCalls).toBe(1);
      expect(first.canonical).toBe(ws);
      expect(tenancyFor(ws).canonical).toBe(ws);
      expect(canonicalCalls).toBe(1);

      ino = 11;
      suffix = "-moved";
      const second = tenancyFor(ws);
      expect(canonicalCalls).toBe(2);
      expect(second.canonical).toBe(`${ws}-moved`);
      expect(second.dir).not.toBe(first.dir);
    });
  });

  it("sees a real symlink retarget immediately on the next call", async () => {
    await withTempDir("tenancy-memo-retarget-", async (dir) => {
      const ws = join(dir, "ws");
      const ws2 = join(dir, "ws2");
      await mkdir(ws);
      await mkdir(ws2);
      const link = join(dir, "ws-link");
      await symlink("ws", link);

      const first = tenancyFor(link);
      expect(first.mode).toBe("central");
      expect(first.canonical).toBe(ws);

      await unlink(link);
      await symlink("ws2", link);
      const second = tenancyFor(link);
      expect(second.mode).toBe("central");
      expect(second.canonical).toBe(ws2);
      expect(second.dir).not.toBe(first.dir);
    });
  });

  it("memoizes a missing workspace path and recomputes once it appears", async () => {
    await withTempDir("tenancy-memo-missing-", async (dir) => {
      const ws = join(dir, "later");
      let canonicalCalls = 0;
      setTenancyMemoOptionsForTests({
        canonical: (path) => {
          canonicalCalls++;
          return path;
        },
        now: () => 1_000,
      });

      tenancyFor(ws);
      expect(canonicalCalls).toBe(1);
      tenancyFor(ws);
      expect(canonicalCalls).toBe(1);

      await mkdir(ws);
      tenancyFor(ws);
      expect(canonicalCalls).toBe(2);
    });
  });

  it("treats a non-ENOENT stat error as a miss and falls through to canonical", async () => {
    await withTempDir("tenancy-memo-staterr-", async (dir) => {
      const ws = join(dir, "ws");
      await mkdir(ws);
      let canonicalCalls = 0;
      let failStat = false;
      setTenancyMemoOptionsForTests({
        canonical: (path) => {
          canonicalCalls++;
          return path;
        },
        statSync: (path) => {
          if (failStat) {
            const error = new Error("EACCES") as NodeJS.ErrnoException;
            error.code = "EACCES";
            throw error;
          }
          return realStatSync(path);
        },
        now: () => 1_000,
      });

      tenancyFor(ws);
      expect(canonicalCalls).toBe(1);

      failStat = true;
      const degraded = tenancyFor(ws);
      expect(degraded.canonical).toBe(ws);
      expect(canonicalCalls).toBe(2);

      failStat = false;
      tenancyFor(ws);
      expect(canonicalCalls).toBe(3);
      tenancyFor(ws);
      expect(canonicalCalls).toBe(3);
    });
  });

  it("invalidates on env storeDir switches without resetting the config cache", async () => {
    await withTempDir("tenancy-memo-env-", async (dir) => {
      const ws = join(dir, "ws");
      await mkdir(ws);
      const customRoot = join(dir, "custom-store");
      let canonicalCalls = 0;
      setTenancyMemoOptionsForTests({
        canonical: (path) => {
          canonicalCalls++;
          return path;
        },
        now: () => 1_000,
      });

      setStoreDirEnv("central");
      const central = tenancyFor(ws);
      expect(central.mode).toBe("central");

      setStoreDirEnv("workspace");
      const workspace = tenancyFor(ws);
      expect(workspace.mode).toBe("workspace");
      expect(workspace.dir).toBe(join(ws, ".dsh_better_edit"));
      expect(workspace.runtimeDir).toBeUndefined();

      setStoreDirEnv(customRoot);
      const custom = tenancyFor(ws);
      expect(custom.mode).toBe("custom");
      expect(custom.runtimeDir).toBe(customRoot);
      expect(custom.dir.startsWith(customRoot)).toBe(true);

      setStoreDirEnv("central");
      const centralAgain = tenancyFor(ws);
      expect(centralAgain).toEqual(central);
      expect(canonicalCalls).toBe(4);
    });
  });

  it("invalidates when config.yaml storeDir changes", async () => {
    await withTempDir("tenancy-memo-yaml-", async (dir) => {
      const ws = join(dir, "ws");
      await mkdir(ws);
      const cfgDir = join(dir, ".dsh", "plugins", "dsh-better-edit");
      await mkdir(cfgDir, { recursive: true });
      const yamlPath = join(cfgDir, "config.yaml");
      await writeFile(yamlPath, "storeDir: central\n", "utf-8");
      _resetConfigCache();

      const first = tenancyFor(ws);
      expect(first.mode).toBe("central");

      const customRoot = join(dir, "custom-root");
      await writeFile(yamlPath, `storeDir: ${customRoot}\n`, "utf-8");
      const future = new Date(Date.now() + 5_000);
      utimesSync(yamlPath, future, future);

      const second = tenancyFor(ws);
      expect(second.mode).toBe("custom");
      expect(second.runtimeDir).toBe(customRoot);
    });
  });

  it("bounds the memo at MAX_TENANCY_MEMO_ENTRIES and evicts the oldest key first", async () => {
    await withTempDir("tenancy-memo-bound-", async (dir) => {
      setStoreDirEnv("workspace");
      const keys = Array.from({ length: MAX_TENANCY_MEMO_ENTRIES + 2 }, (_, index) =>
        join(dir, `ws-${index}`),
      );
      let canonicalCalls = 0;
      setTenancyMemoOptionsForTests({
        canonical: (path) => {
          canonicalCalls++;
          return path;
        },
        statSync: () => ({ dev: 1, ino: 1 }),
        now: () => 1_000,
      });

      const last = keys[keys.length - 1]!;
      const first = keys[0]!;
      for (const key of keys) tenancyFor(key);
      expect(canonicalCalls).toBe(keys.length);

      tenancyFor(last);
      expect(canonicalCalls).toBe(keys.length);

      tenancyFor(first);
      expect(canonicalCalls).toBe(keys.length + 1);

      tenancyFor(last);
      expect(canonicalCalls).toBe(keys.length + 1);
    });
  });

  it("re-validates the sidecar on memo hits and recreates it after deletion", async () => {
    await withTempDir("tenancy-memo-sidecar-", async (dir) => {
      const ws = join(dir, "ws");
      await mkdir(ws);
      let canonicalCalls = 0;
      setTenancyMemoOptionsForTests({
        canonical: (path) => {
          canonicalCalls++;
          return path;
        },
      });

      const first = tenancyFor(ws);
      expect(first.mode).toBe("central");
      const sidecar = join(first.dir, ".wsPath");
      expect((await readFile(sidecar, "utf-8")).trim()).toBe(ws);

      await writeFile(sidecar, "wrong-canonical\n", "utf-8");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const second = tenancyFor(ws);
        expect(second).toEqual(first);
        expect(canonicalCalls).toBe(1);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]![0])).toContain("central store collision");
      } finally {
        warn.mockRestore();
      }

      await rm(sidecar, { force: true });
      const third = tenancyFor(ws);
      expect(third).toEqual(first);
      expect(canonicalCalls).toBe(1);
      expect((await readFile(sidecar, "utf-8")).trim()).toBe(ws);
    });
  });

  it("recomputes after TENANCY_MEMO_TTL_MS expires", async () => {
    await withTempDir("tenancy-memo-ttl-", async (dir) => {
      const ws = join(dir, "ws");
      await mkdir(ws);
      let current = 1_000;
      let canonicalCalls = 0;
      setTenancyMemoOptionsForTests({
        canonical: (path) => {
          canonicalCalls++;
          return path;
        },
        statSync: () => ({ dev: 1, ino: 1 }),
        now: () => current,
      });

      tenancyFor(ws);
      expect(canonicalCalls).toBe(1);

      current += TENANCY_MEMO_TTL_MS;
      tenancyFor(ws);
      expect(canonicalCalls).toBe(1);

      current += 1;
      tenancyFor(ws);
      expect(canonicalCalls).toBe(2);
    });
  });

  it("returns a shallow copy so callers cannot poison the memo", async () => {
    await withTempDir("tenancy-memo-copy-", async (dir) => {
      const ws = join(dir, "ws");
      await mkdir(ws);
      let canonicalCalls = 0;
      setTenancyMemoOptionsForTests({
        canonical: (path) => {
          canonicalCalls++;
          return path;
        },
        now: () => 1_000,
      });

      const first = tenancyFor(ws);
      first.dir = join(dir, "poisoned");
      first.canonical = join(dir, "poisoned");

      const second = tenancyFor(ws);
      expect(canonicalCalls).toBe(1);
      expect(second.dir).not.toBe(join(dir, "poisoned"));
      expect(second.canonical).toBe(ws);
      expect(second).not.toBe(first);
    });
  });
});
