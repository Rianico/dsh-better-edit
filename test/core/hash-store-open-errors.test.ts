import { mkdtemp, rm } from "node:fs/promises";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  openError: null as Error | null,
  busyOnce: null as Error | null,
  persistentBusy: false,
  runCalls: 0,
  rename: vi.fn(async (_src: string, _dst: string) => undefined),
  link: vi.fn(async (_src: string, _dst: string) => undefined),
  openOverride: null as
    | ((path: string, flags: string) => Promise<{ close: () => Promise<void> }>)
    | null,
  unlinkOverride: null as ((path: string) => Promise<void>) | null,
  realOpen: null as
    | ((path: string, flags: string) => Promise<{ close: () => Promise<void> }>)
    | null,
  realUnlink: null as ((path: string) => Promise<void>) | null,
  mkdir: vi.fn(async () => undefined),
  readFile: vi.fn(async () => {
    const err = new Error("no such file") as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  }),
}));

function busyError(message: string): Error {
  return Object.assign(new Error(message), {
    code: "ERR_SQLITE_ERROR",
    errcode: 5,
  }) as Error;
}

vi.mock("node:sqlite", () => ({
  DatabaseSync: class {
    constructor() {
      if (state.openError) throw state.openError;
    }
    get isOpen() {
      return true;
    }
    exec() {}
    prepare(sql: string) {
      if (sql.includes("SELECT value FROM meta WHERE key = 'version'")) {
        return { get: () => ({ value: "4" }) };
      }
      if (sql.includes("PRAGMA quick_check")) {
        return { get: () => ({ quick_check: "ok" }) };
      }
      return {
        get: () => undefined,
        all: () => [],
        run: () => {
          state.runCalls++;
          if (state.busyOnce) {
            const err = state.busyOnce;
            if (!state.persistentBusy) state.busyOnce = null;
            throw err;
          }
          return { changes: 1, lastInsertRowid: 1 };
        },
      };
    }
    close() {}
  },
}));

vi.mock("fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs/promises")>();
  state.realOpen = actual.open as unknown as (
    path: string,
    flags: string,
  ) => Promise<{ close: () => Promise<void> }>;
  state.realUnlink = actual.unlink as unknown as (path: string) => Promise<void>;
  return {
    ...actual,
    rename: state.rename,
    link: state.link,
    mkdir: state.mkdir,
    readFile: state.readFile,
    open: async (path: string, flags: string) => {
      if (state.openOverride !== null) return state.openOverride(path, flags);
      if (state.realOpen === null) throw new Error("real open unavailable");
      return state.realOpen(path, flags);
    },
    unlink: async (path: string) => {
      if (state.unlinkOverride !== null) return state.unlinkOverride(path);
      if (state.realUnlink === null) throw new Error("real unlink unavailable");
      return state.realUnlink(path);
    },
  };
});

let tmpHome: string;

beforeAll(async () => {
  mkdirSync(join(process.cwd(), ".tmp"), { recursive: true });
  tmpHome = await mkdtemp(join(process.cwd(), ".tmp", "hash-store-open-errors-"));
  vi.stubEnv("HOME", tmpHome);
  vi.stubEnv("DSH_HOME", join(tmpHome, ".dsh"));
  vi.stubEnv("XDG_CONFIG_HOME", "");
  const { initHasher } = await import("../../src/hashline/hash-assign.js");
  await initHasher();
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(tmpHome, { recursive: true, force: true });
});

beforeEach(() => {
  state.openError = null;
  state.busyOnce = null;
  state.persistentBusy = false;
  state.runCalls = 0;
  state.openOverride = null;
  state.unlinkOverride = null;
  // HACK: clearAllMocks drops calls but not implementations, so re-install
  // HACK: the no-op defaults or a prior case's link/rename leaks into this one.
  vi.clearAllMocks();
  state.rename.mockImplementation(async () => undefined);
  state.link.mockImplementation(async () => undefined);
  state.mkdir.mockImplementation(async () => undefined);
  state.readFile.mockImplementation(async () => {
    const err = new Error("no such file") as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  });
});

describe("hash store open error handling", () => {
  it("does not quarantine the store on a busy open error", async () => {
    state.openError = busyError("database is locked");
    const { loadHashStore, shutdownHashStore } = await import("../../src/hash-store");
    shutdownHashStore();
    await expect(loadHashStore()).rejects.toThrow(/locked/);
    expect(state.rename).not.toHaveBeenCalled();
    expect(state.link).not.toHaveBeenCalled();
  });

  it("does not quarantine the store on a permission open error", async () => {
    state.openError = Object.assign(new Error("permission denied"), {
      code: "EACCES",
    }) as Error;
    const { loadHashStore, shutdownHashStore } = await import("../../src/hash-store");
    shutdownHashStore();
    await expect(loadHashStore()).rejects.toThrow(/permission denied/);
    expect(state.rename).not.toHaveBeenCalled();
    expect(state.link).not.toHaveBeenCalled();
  });

  it("quarantines and rebuilds on a NOTADB open error", async () => {
    state.openError = Object.assign(new Error("file is not a database"), {
      code: "ERR_SQLITE_ERROR",
      errcode: 26,
    }) as Error;
    const { loadHashStore, shutdownHashStore } = await import("../../src/hash-store");
    shutdownHashStore();
    await expect(loadHashStore()).rejects.toThrow(/not a database/);
    // HACK: quarantine claims its target with an exclusive hard link, so a
    // HACK: collision can never overwrite an earlier quarantine.
    expect(state.link).toHaveBeenCalledWith(
      expect.stringMatching(/hash-store(?:-v\d+)?\.sqlite$/),
      expect.stringMatching(/\.corrupt-/),
    );
  });

  it("retries a transient busy error on statement execution", async () => {
    const { loadHashStore, shutdownHashStore } = await import("../../src/hash-store");
    shutdownHashStore();
    const store = await loadHashStore();
    state.busyOnce = busyError("database is locked");
    expect(() => {
      store.upsertSnapshot("/p.ts", "checksum", 1, ["AAAA"], "a\n");
    }).not.toThrow();
    expect(state.runCalls).toBeGreaterThan(1);
  });

  it("propagates a persistent busy error after exhausting retries", async () => {
    const { loadHashStore, shutdownHashStore } = await import("../../src/hash-store");
    shutdownHashStore();
    const store = await loadHashStore();
    state.busyOnce = busyError("database is locked");
    state.persistentBusy = true;
    const callsBefore = state.runCalls;
    expect(() => {
      store.upsertSnapshot("/p.ts", "checksum", 1, ["AAAA"], "a\n");
    }).toThrow(/locked/);
    expect(state.runCalls - callsBefore).toBe(4);
  });

  it("retries a transient busy error inside a lineage statement", async () => {
    const { loadHashStore, shutdownHashStore } = await import("../../src/hash-store");
    shutdownHashStore();
    const internal = (await loadHashStore()) as unknown as {
      commitSnapshot(input: { path: string; content: string; hashes: string[] }): void;
    };
    state.busyOnce = busyError("database is locked");
    expect(() => {
      internal.commitSnapshot({ path: "/lin.ts", content: "a\n", hashes: ["AAAA"] });
    }).not.toThrow();
    expect(state.runCalls).toBeGreaterThan(1);
  });
  it("never classifies a newer-version refusal as corruption", async () => {
    const { isCorruptionError } = await import("../../src/hash-store");
    const { DomainError } = await import("../../src/domain-errors");
    const refusal = new DomainError("E_STORE_NEWER_VERSION", {
      path: "/store/hash-store-v11.sqlite",
      storedVersion: 999,
      supportedVersion: 6,
      storeDir: "/store",
      configPath: "/home/.dsh/plugins/dsh-better-edit/config.yaml",
    });
    expect(isCorruptionError(refusal)).toBe(false);
    const lookalike = new DomainError("E_UNKNOWN", {
      errorName: "Error",
      message: "database disk image is malformed",
    });
    expect(isCorruptionError(lookalike)).toBe(false);
  });
});

describe("quarantine placeholder fallback", () => {
  function errno(code: string): Error {
    const error = new Error(code) as NodeJS.ErrnoException;
    error.code = code;
    return error;
  }

  function realRename(): void {
    state.rename.mockImplementation(async (src: string, dst: string) => {
      renameSync(src, dst);
    });
  }

  function makeStore(
    label: string,
    present: readonly string[],
  ): { dir: string; storePath: string } {
    const dir = join(tmpHome, label);
    mkdirSync(dir, { recursive: true });
    const storePath = join(dir, "hash-store-v13.sqlite");
    for (const suffix of present) {
      writeFileSync(`${storePath}${suffix}`, `${suffix || "main"}-bytes`);
    }
    return { dir, storePath };
  }

  it("moves present siblings through the placeholder fallback when link is unsupported", async () => {
    const { storePath } = makeStore("quarantine-placeholder-success", ["", "-wal", "-shm"]);
    state.link.mockImplementation(async () => {
      throw errno("EXDEV");
    });
    realRename();
    const { __quarantineStoreForTests } = await import("../../src/hash-store");
    const suffix = ".corrupt-placeholder";
    await __quarantineStoreForTests(storePath, suffix);
    expect(existsSync(storePath)).toBe(false);
    expect(readFileSync(`${storePath}${suffix}`, "utf-8")).toBe("main-bytes");
    expect(readFileSync(`${storePath}-wal${suffix}`, "utf-8")).toBe("-wal-bytes");
    expect(readFileSync(`${storePath}-shm${suffix}`, "utf-8")).toBe("-shm-bytes");
    expect(readdirSync(join(tmpHome, "quarantine-placeholder-success")).sort()).toEqual([
      `hash-store-v13.sqlite-shm${suffix}`,
      `hash-store-v13.sqlite-wal${suffix}`,
      `hash-store-v13.sqlite${suffix}`,
    ]);
  });

  it("retries the next suffix coherently when the placeholder target already exists", async () => {
    const { storePath } = makeStore("quarantine-placeholder-eexist", [
      "",
      "-wal",
      "-shm",
      "-journal",
    ]);
    writeFileSync(`${storePath}.corrupt-placeholder`, "pre-existing-sentinel");
    state.link.mockImplementation(async () => {
      throw errno("EPERM");
    });
    realRename();
    const { __quarantineStoreForTests } = await import("../../src/hash-store");
    await __quarantineStoreForTests(storePath, ".corrupt-placeholder");
    expect(readFileSync(`${storePath}.corrupt-placeholder`, "utf-8")).toBe("pre-existing-sentinel");
    for (const sibling of ["", "-wal", "-shm", "-journal"]) {
      expect(existsSync(`${storePath}${sibling}`)).toBe(false);
      expect(existsSync(`${storePath}${sibling}.corrupt-placeholder`)).toBe(sibling === "");
      expect(readFileSync(`${storePath}${sibling}.corrupt-placeholder-1`, "utf-8")).toBe(
        `${sibling || "main"}-bytes`,
      );
    }
  });

  it("treats ENOENT from the placeholder fallback as a no-op", async () => {
    state.link.mockImplementation(async () => {
      throw errno("EXDEV");
    });
    realRename();
    const { __quarantineStoreForTests } = await import("../../src/hash-store");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const missingDir = join(tmpHome, "quarantine-enoent-missing");
      await expect(
        __quarantineStoreForTests(join(missingDir, "hash-store-v13.sqlite"), ".corrupt-enoent"),
      ).resolves.toBeUndefined();
      expect(existsSync(missingDir)).toBe(false);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("cleans its placeholder and stays a no-op when the rename reports ENOENT", async () => {
    const { storePath } = makeStore("quarantine-rename-enoent", [""]);
    state.link.mockImplementation(async () => {
      throw errno("EXDEV");
    });
    state.rename.mockImplementation(async () => {
      throw errno("ENOENT");
    });
    const { __quarantineStoreForTests } = await import("../../src/hash-store");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(
        __quarantineStoreForTests(storePath, ".corrupt-rename-enoent"),
      ).resolves.toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
    expect(readFileSync(storePath, "utf-8")).toBe("main-bytes");
    expect(existsSync(`${storePath}.corrupt-rename-enoent`)).toBe(false);
  });

  it("contains a non-ENOENT fallback failure, reports it on the notice channel, and leaves sources untouched", async () => {
    const { storePath } = makeStore("quarantine-contained", ["", "-wal"]);
    state.link.mockImplementation(async () => {
      throw errno("EIO");
    });
    state.rename.mockImplementation(async () => {
      throw errno("EACCES");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let notices: string[] = [];
    try {
      const { __quarantineStoreForTests } = await import("../../src/hash-store");
      await expect(
        __quarantineStoreForTests(storePath, ".corrupt-contained"),
      ).resolves.toBeUndefined();
      notices = warn.mock.calls.map((call) => call.join(" "));
    } finally {
      warn.mockRestore();
    }
    expect(state.rename).toHaveBeenCalled();
    expect(notices.some((notice) => notice.includes("quarantine"))).toBe(true);
    expect(readFileSync(storePath, "utf-8")).toBe("main-bytes");
    expect(readFileSync(`${storePath}-wal`, "utf-8")).toBe("-wal-bytes");
    expect(existsSync(`${storePath}.corrupt-contained`)).toBe(false);
    expect(existsSync(`${storePath}-wal.corrupt-contained`)).toBe(false);
  });

  it("contains a non-ENOENT placeholder open failure and leaves sources untouched", async () => {
    const { storePath } = makeStore("quarantine-placeholder-open-eacces", ["", "-wal"]);
    state.link.mockImplementation(async () => {
      throw errno("EXDEV");
    });
    state.openOverride = async () => {
      throw errno("EACCES");
    };
    realRename();
    const { __quarantineStoreForTests } = await import("../../src/hash-store");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let notices: string[] = [];
    try {
      await expect(
        __quarantineStoreForTests(storePath, ".corrupt-open-eacces"),
      ).resolves.toBeUndefined();
      notices = warn.mock.calls.map((call) => call.join(" "));
    } finally {
      warn.mockRestore();
    }
    expect(notices.some((notice) => notice.includes("quarantine"))).toBe(true);
    expect(readFileSync(storePath, "utf-8")).toBe("main-bytes");
    expect(readFileSync(`${storePath}-wal`, "utf-8")).toBe("-wal-bytes");
    expect(existsSync(`${storePath}.corrupt-open-eacces`)).toBe(false);
    expect(existsSync(`${storePath}-wal.corrupt-open-eacces`)).toBe(false);
  });

  it("cleans the failed placeholder and rolls back earlier placeholders when handle close fails", async () => {
    const { storePath } = makeStore("quarantine-placeholder-close-fails", ["", "-wal"]);
    state.link.mockImplementation(async () => {
      throw errno("EXDEV");
    });
    state.openOverride = async (path, flags) => {
      if (path.endsWith("-wal.corrupt-close-fails")) {
        return {
          close: async () => {
            throw errno("EIO");
          },
        };
      }
      if (state.realOpen === null) throw new Error("real open unavailable");
      return state.realOpen(path, flags);
    };
    realRename();
    const { __quarantineStoreForTests } = await import("../../src/hash-store");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let notices: string[] = [];
    try {
      await expect(
        __quarantineStoreForTests(storePath, ".corrupt-close-fails"),
      ).resolves.toBeUndefined();
      notices = warn.mock.calls.map((call) => call.join(" "));
    } finally {
      warn.mockRestore();
    }
    expect(notices.some((notice) => notice.includes("quarantine"))).toBe(true);
    expect(readFileSync(storePath, "utf-8")).toBe("main-bytes");
    expect(readFileSync(`${storePath}-wal`, "utf-8")).toBe("-wal-bytes");
    expect(existsSync(`${storePath}.corrupt-close-fails`)).toBe(false);
    expect(existsSync(`${storePath}-wal.corrupt-close-fails`)).toBe(false);
  });

  it("reports a non-ENOENT linked-move unlink failure and moves the remaining siblings", async () => {
    const { storePath } = makeStore("quarantine-linked-unlink-fails", ["", "-wal"]);
    state.link.mockImplementation(async (src: string, dst: string) => {
      linkSync(src, dst);
    });
    state.unlinkOverride = async (path) => {
      if (path === storePath) throw errno("EACCES");
      if (state.realUnlink === null) throw new Error("real unlink unavailable");
      return state.realUnlink(path);
    };
    realRename();
    const { __quarantineStoreForTests } = await import("../../src/hash-store");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let notices: string[] = [];
    try {
      await expect(
        __quarantineStoreForTests(storePath, ".corrupt-linked-unlink"),
      ).resolves.toBeUndefined();
      notices = warn.mock.calls.map((call) => call.join(" "));
    } finally {
      warn.mockRestore();
    }
    expect(notices.some((notice) => notice.includes("quarantine"))).toBe(true);
    expect(readFileSync(`${storePath}.corrupt-linked-unlink`, "utf-8")).toBe("main-bytes");
    expect(readFileSync(storePath, "utf-8")).toBe("main-bytes");
    expect(existsSync(`${storePath}-wal`)).toBe(false);
    expect(readFileSync(`${storePath}-wal.corrupt-linked-unlink`, "utf-8")).toBe("-wal-bytes");
  });

  it("rolls back earlier placeholder claims when a later sibling collides under the placeholder fallback", async () => {
    const { storePath } = makeStore("quarantine-placeholder-rollback", ["", "-wal", "-shm"]);
    writeFileSync(`${storePath}-wal.corrupt-rollback`, "wal-sentinel");
    state.link.mockImplementation(async () => {
      throw errno("EXDEV");
    });
    realRename();
    const { __quarantineStoreForTests } = await import("../../src/hash-store");
    await __quarantineStoreForTests(storePath, ".corrupt-rollback");
    expect(readFileSync(`${storePath}-wal.corrupt-rollback`, "utf-8")).toBe("wal-sentinel");
    expect(existsSync(`${storePath}.corrupt-rollback`)).toBe(false);
    expect(existsSync(`${storePath}-shm.corrupt-rollback`)).toBe(false);
    for (const sibling of ["", "-wal", "-shm"]) {
      expect(existsSync(`${storePath}${sibling}`)).toBe(false);
      expect(readFileSync(`${storePath}${sibling}.corrupt-rollback-1`, "utf-8")).toBe(
        `${sibling || "main"}-bytes`,
      );
    }
  });

  it("reports exhaustion after every quarantine suffix collides and leaves the source untouched", async () => {
    const { storePath } = makeStore("quarantine-exhausted", [""]);
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const suffix = attempt === 0 ? "" : `-${attempt}`;
      writeFileSync(`${storePath}.corrupt-exhausted${suffix}`, `sentinel-${attempt}`);
    }
    state.link.mockImplementation(async () => {
      throw errno("EXDEV");
    });
    realRename();
    const { __quarantineStoreForTests } = await import("../../src/hash-store");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let notices: string[] = [];
    try {
      await expect(
        __quarantineStoreForTests(storePath, ".corrupt-exhausted"),
      ).resolves.toBeUndefined();
      notices = warn.mock.calls.map((call) => call.join(" "));
    } finally {
      warn.mockRestore();
    }
    expect(notices.some((notice) => notice.includes("no free quarantine suffix"))).toBe(true);
    expect(readFileSync(storePath, "utf-8")).toBe("main-bytes");
    expect(readFileSync(`${storePath}.corrupt-exhausted`, "utf-8")).toBe("sentinel-0");
    expect(readFileSync(`${storePath}.corrupt-exhausted-99`, "utf-8")).toBe("sentinel-99");
  });

  it("keeps one coherent suffix group when link claims collide on a later sibling", async () => {
    const { storePath } = makeStore("quarantine-link-coherent", ["", "-wal", "-shm"]);
    writeFileSync(`${storePath}-wal.corrupt-link`, "wal-sentinel");
    state.link.mockImplementation(async (src: string, dst: string) => {
      linkSync(src, dst);
    });
    realRename();
    const { __quarantineStoreForTests } = await import("../../src/hash-store");
    await __quarantineStoreForTests(storePath, ".corrupt-link");
    expect(readFileSync(`${storePath}-wal.corrupt-link`, "utf-8")).toBe("wal-sentinel");
    expect(readFileSync(`${storePath}.corrupt-link-1`, "utf-8")).toBe("main-bytes");
    expect(readFileSync(`${storePath}-wal.corrupt-link-1`, "utf-8")).toBe("-wal-bytes");
    expect(readFileSync(`${storePath}-shm.corrupt-link-1`, "utf-8")).toBe("-shm-bytes");
    expect(existsSync(`${storePath}.corrupt-link`)).toBe(false);
    expect(existsSync(`${storePath}-shm.corrupt-link`)).toBe(false);
  });
});

describe("isCorruptionError", () => {
  it("classifies NOTADB, CORRUPT, and FORMAT errcodes as corruption", async () => {
    const { isCorruptionError } = await import("../../src/hash-store");
    expect(isCorruptionError(Object.assign(new Error("x"), { errcode: 26 }))).toBe(true);
    expect(isCorruptionError(Object.assign(new Error("x"), { errcode: 11 }))).toBe(true);
    expect(isCorruptionError(Object.assign(new Error("x"), { errcode: 24 }))).toBe(true);
  });

  it("classifies busy, locked, and permission errors as non-corruption", async () => {
    const { isCorruptionError } = await import("../../src/hash-store");
    expect(isCorruptionError(Object.assign(new Error("x"), { errcode: 5 }))).toBe(false);
    expect(isCorruptionError(Object.assign(new Error("x"), { errcode: 6 }))).toBe(false);
    expect(isCorruptionError(Object.assign(new Error("x"), { errcode: 14 }))).toBe(false);
    expect(isCorruptionError(Object.assign(new Error("EACCES"), { code: "EACCES" }))).toBe(false);
  });

  it("matches corruption by message text", async () => {
    const { isCorruptionError } = await import("../../src/hash-store");
    expect(isCorruptionError(new Error("database disk image is malformed"))).toBe(true);
    expect(isCorruptionError(new Error("file is not a database"))).toBe(true);
    expect(isCorruptionError(new Error("database is locked"))).toBe(false);
  });
});
