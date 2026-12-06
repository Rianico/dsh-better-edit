import { describe, expect, it, vi } from "vitest";
import { join, dirname, resolve } from "node:path";
import { defaultDshHome } from "@deepseek-ai/dsh-home-paths";
import {
  configDir,
  hashStorePath,
  hashStoreDir,
  isStoreFileName,
  storeConfigFilePath,
  storeFileNameFor,
  storeFileNameVersion,
  storeFileSiblings,
  unversionedStorePath,
} from "../../src/store-tenancy.js";
import { HASH_STORE_VERSION } from "../../src/constants.js";

describe("configDir", () => {
  it("returns the store dir under the default DSH home when DSH_HOME is unset", () => {
    const previousDsh = process.env.DSH_HOME;
    delete process.env.DSH_HOME;
    try {
      expect(configDir()).toBe(join(defaultDshHome(), "plugins", "dsh-better-edit"));
    } finally {
      if (previousDsh === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previousDsh;
    }
  });

  it("uses DSH_HOME when set", () => {
    const previousDsh = process.env.DSH_HOME;
    process.env.DSH_HOME = "/custom/dsh";
    try {
      expect(configDir()).toBe(join(resolve("/custom/dsh"), "plugins", "dsh-better-edit"));
    } finally {
      if (previousDsh === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previousDsh;
    }
  });

  it("ignores an empty DSH_HOME", () => {
    const previousDsh = process.env.DSH_HOME;
    process.env.DSH_HOME = "   ";
    try {
      expect(configDir()).toBe(join(defaultDshHome(), "plugins", "dsh-better-edit"));
    } finally {
      if (previousDsh === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previousDsh;
    }
  });
});

describe("hashStorePath", () => {
  it("returns the hash store file path", () => {
    const path = hashStorePath();
    expect(path).toBe(join(configDir(), storeFileNameFor(HASH_STORE_VERSION)));
  });
});

describe("store generation file names", () => {
  it("names one file per schema version and rejects a non-positive version", () => {
    expect(storeFileNameFor(11)).toBe("hash-store-v11.sqlite");
    expect(() => storeFileNameFor(0)).toThrow();
    expect(() => storeFileNameFor(1.5)).toThrow();
  });

  it("parses generation and legacy names plus their sidecars", () => {
    expect(storeFileNameVersion("hash-store-v11.sqlite")).toBe(11);
    expect(storeFileNameVersion("hash-store.sqlite")).toBe("legacy");
    expect(storeFileNameVersion("hash-store-v9.sqlite-wal")).toBe(9);
    expect(storeFileNameVersion("hash-store.sqlite-shm")).toBe("legacy");
    expect(storeFileNameVersion("hash-store-v11.sqlite.tmp-1")).toBeUndefined();
    expect(storeFileNameVersion(".wsPath")).toBeUndefined();
    expect(isStoreFileName("hash-store-v11.sqlite")).toBe(true);
    expect(isStoreFileName("hash-store-v11.sqlite-wal")).toBe(false);
  });

  it("keeps the legacy file in the same tenancy directory", () => {
    expect(unversionedStorePath()).toBe(join(configDir(), "hash-store.sqlite"));
    expect(storeFileSiblings(hashStorePath())).toEqual([
      hashStorePath(),
      `${hashStorePath()}-wal`,
      `${hashStorePath()}-shm`,
      `${hashStorePath()}-journal`,
    ]);
  });

  it("resolves the config file under the harness home", () => {
    expect(storeConfigFilePath()).toBe(join(configDir(), "config.yaml"));
  });
});

describe("hashStoreDir", () => {
  it("returns the directory of the hash store path", () => {
    const dir = hashStoreDir();
    expect(dir).toBe(dirname(hashStorePath()));
  });
});

describe("store tenancy — central default", () => {
  async function withCleanEnv(
    env: Record<string, string | undefined>,
    fn: () => Promise<void> | void,
  ): Promise<void> {
    const prev: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(env)) {
      prev[k] = process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    const { _resetConfigCache } = await import("../../src/store-config.js");
    _resetConfigCache();
    try {
      await fn();
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      const { _resetConfigCache: r } = await import("../../src/store-config.js");
      r();
    }
  }

  it("defaults to central runtime/<name>-<hash8> when cwd given", async () => {
    await withCleanEnv(
      {
        DSH_BETTER_EDIT_STORE_DIR: undefined,
        DSH_BETTER_EDIT_AUTO_GITIGNORE: undefined,
        DSH_HOME: "/tmp/dsh-home-test",
      },
      async () => {
        const { configDir } = await import("../../src/store-tenancy.js");
        const dir = configDir("/ws/my-app");
        expect(
          dir.startsWith(
            join(resolve("/tmp/dsh-home-test"), "plugins", "dsh-better-edit", "runtime", "my-app-"),
          ),
        ).toBe(true);
        expect(dir.slice(-8)).toMatch(/^[0-9a-f]{8}$/);
      },
    );
  });

  it("env workspace overrides to legacy .dsh_better_edit", async () => {
    await withCleanEnv({ DSH_BETTER_EDIT_STORE_DIR: "workspace" }, async () => {
      const { configDir } = await import("../../src/store-tenancy.js");
      expect(configDir("/ws/my-app")).toBe(join(resolve("/ws/my-app"), ".dsh_better_edit"));
    });
  });

  it("env custom abs path uses hash suffix", async () => {
    await withCleanEnv({ DSH_BETTER_EDIT_STORE_DIR: "/custom/store" }, async () => {
      const { configDir } = await import("../../src/store-tenancy.js");
      const dir = configDir("/ws/my-app");
      expect(dirname(dir)).toBe(join("/custom/store"));
      expect(dir.slice(-8)).toMatch(/^[0-9a-f]{8}$/);
    });
  });

  it("malformed storeDir falls back to central with warn", async () => {
    await withCleanEnv(
      {
        DSH_HOME: "/tmp/dsh-home-test-malformed",
        DSH_BETTER_EDIT_STORE_DIR: "./relative",
      },
      async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
          const { configDir } = await import("../../src/store-tenancy.js");
          const dir = configDir("/ws/my-app");
          expect(dir).toContain("runtime");
          expect(warn).toHaveBeenCalled();
        } finally {
          warn.mockRestore();
        }
      },
    );
  });

  it("DSH_BETTER_EDIT_AUTO_GITIGNORE true|false case-insensitive", async () => {
    await withCleanEnv({ DSH_BETTER_EDIT_AUTO_GITIGNORE: "TRUE" }, async () => {
      const { loadConfig } = await import("../../src/store-config.js");
      expect(loadConfig().autoGitignore).toBe(true);
    });
    await withCleanEnv({ DSH_BETTER_EDIT_AUTO_GITIGNORE: "False" }, async () => {
      const { loadConfig } = await import("../../src/store-config.js");
      expect(loadConfig().autoGitignore).toBe(false);
    });
  });
});
