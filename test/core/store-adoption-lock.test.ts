/**
 * Install-lock ownership: the fallback acquires `*.install-lock`, writes a pid+nonce owner
 * token, and re-checks token + directory identity immediately before the atomic rename. A
 * waiter may reclaim only an age-stale lock; a non-stale holder is never removed after the
 * bounded wait. Failures warn and release instead of throwing out of the open.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const state = vi.hoisted(() => ({
  failReclaim: false,
  failRename: false,
  failUnlinkPath: "",
  failStatPath: "",
  ownerOverride: "",
  ownerPresentAtRename: false,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, any>;
  const unsupported = (): never => {
    const error = new Error("operation not supported") as NodeJS.ErrnoException;
    error.code = "ENOTSUP";
    throw error;
  };
  const denied = (): never => {
    const error = new Error("permission denied") as NodeJS.ErrnoException;
    error.code = "EACCES";
    throw error;
  };
  return {
    ...actual,
    linkSync: unsupported,
    rmSync: (...args: any[]) => (state.failReclaim ? denied() : actual.rmSync(...args)),
    renameSync: (...args: any[]) => {
      state.ownerPresentAtRename = actual.existsSync(`${String(args[1])}.install-lock/owner`);
      if (state.failRename) denied();
      return actual.renameSync(...args);
    },
    unlinkSync: (path: any) => {
      if (state.failUnlinkPath !== "" && String(path) === state.failUnlinkPath) denied();
      return actual.unlinkSync(path);
    },
    statSync: (path: any, ...rest: any[]) => {
      if (state.failStatPath !== "" && String(path) === state.failStatPath) denied();
      return actual.statSync(path, ...rest);
    },
    readFileSync: (path: any, ...rest: any[]) => {
      if (state.ownerOverride !== "" && String(path).endsWith(".install-lock/owner")) {
        return state.ownerOverride;
      }
      return actual.readFileSync(path, ...rest);
    },
  };
});

import { adoptIfNeeded, installSnapshotNoClobber } from "../../src/store-adoption.js";

let dir: string | undefined;

function workspace(prefix: string): {
  dir: string;
  destination: string;
  temp: string;
  lock: string;
} {
  dir = mkdtempSync(join(tmpdir(), prefix));
  const destination = join(dir, "hash-store-v11.sqlite");
  return {
    dir,
    destination,
    temp: `${destination}.tmp-${process.pid}`,
    lock: `${destination}.install-lock`,
  };
}

afterEach(() => {
  state.failReclaim = false;
  state.failRename = false;
  state.failUnlinkPath = "";
  state.failStatPath = "";
  state.ownerOverride = "";
  state.ownerPresentAtRename = false;
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("install lock ownership", () => {
  it("aborts before the rename when the owner token no longer matches", () => {
    const paths = workspace("store-lock-token-");
    writeFileSync(paths.temp, "adopted snapshot");
    state.ownerOverride = "999999:deadbeefdeadbeef";

    expect(installSnapshotNoClobber(paths.temp, paths.destination)).toBe(false);
    expect(existsSync(paths.destination)).toBe(false);
    expect(existsSync(paths.temp)).toBe(false);
    expect(existsSync(paths.lock)).toBe(true);
  });

  it("does not reclaim a non-stale held lock after the bounded wait", () => {
    const paths = workspace("store-lock-live-");
    writeFileSync(paths.temp, "adopted snapshot");
    mkdirSync(paths.lock);
    writeFileSync(join(paths.lock, "owner"), "4242:liveowner");

    expect(installSnapshotNoClobber(paths.temp, paths.destination)).toBe(false);
    expect(existsSync(paths.lock)).toBe(true);
    expect(readFileSync(join(paths.lock, "owner"), "utf-8")).toBe("4242:liveowner");
    expect(existsSync(paths.temp)).toBe(false);
    expect(existsSync(paths.destination)).toBe(false);
  });

  it("reclaims a stale lock, writes the owner token, and installs", () => {
    const paths = workspace("store-lock-stale-");
    writeFileSync(paths.temp, "adopted snapshot");
    mkdirSync(paths.lock);
    writeFileSync(join(paths.lock, "owner"), "4242:staleowner");
    const stale = (Date.now() - 10_000) / 1000;
    utimesSync(paths.lock, stale, stale);

    expect(installSnapshotNoClobber(paths.temp, paths.destination)).toBe(true);
    expect(readFileSync(paths.destination, "utf-8")).toBe("adopted snapshot");
    expect(existsSync(paths.lock)).toBe(false);
    expect(state.ownerPresentAtRename).toBe(true);
  });

  it("warns and fails when a stale lock cannot be reclaimed", () => {
    const paths = workspace("store-lock-reclaim-fail-");
    writeFileSync(paths.temp, "adopted snapshot");
    mkdirSync(paths.lock);
    const stale = (Date.now() - 10_000) / 1000;
    utimesSync(paths.lock, stale, stale);
    state.failReclaim = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(installSnapshotNoClobber(paths.temp, paths.destination)).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not remove install lock"));
      expect(existsSync(paths.lock)).toBe(true);
      expect(existsSync(paths.temp)).toBe(false);
    } finally {
      warn.mockRestore();
      state.failReclaim = false;
    }
  });

  it("releases the lock and propagates a rename failure", () => {
    const paths = workspace("store-lock-rename-fail-");
    writeFileSync(paths.temp, "adopted snapshot");
    state.failRename = true;

    expect(() => installSnapshotNoClobber(paths.temp, paths.destination)).toThrow(
      /permission denied/,
    );
    expect(existsSync(paths.lock)).toBe(false);
    expect(existsSync(paths.destination)).toBe(false);
  });

  it("warns instead of throwing when the loser temp cannot be removed", () => {
    const paths = workspace("store-lock-unlink-fail-");
    writeFileSync(paths.temp, "adopted snapshot");
    writeFileSync(paths.destination, "winner snapshot");
    state.failUnlinkPath = paths.temp;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(installSnapshotNoClobber(paths.temp, paths.destination)).toBe(false);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("could not remove stale store temp"),
      );
      expect(readFileSync(paths.destination, "utf-8")).toBe("winner snapshot");
    } finally {
      warn.mockRestore();
      state.failUnlinkPath = "";
    }
  });
});

describe("adoptIfNeeded failure edges", () => {
  it("returns without failing the open when the install throws", async () => {
    const paths = workspace("store-lock-adopt-throw-");
    const source = join(paths.dir, "hash-store-v10.sqlite");
    const { seedStoreAt } = await import("../support/store-seed.js");
    seedStoreAt(source, 10);
    state.failRename = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(adoptIfNeeded(paths.destination)).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not install"));
      expect(existsSync(paths.lock)).toBe(false);
      expect(existsSync(paths.destination)).toBe(false);
    } finally {
      warn.mockRestore();
      state.failRename = false;
    }
  });

  it("skips a temp whose stat fails and survives a missing directory", async () => {
    const paths = workspace("store-lock-cleanup-");
    writeFileSync(paths.temp, "stale bytes");
    state.failStatPath = paths.temp;
    expect(adoptIfNeeded(paths.destination)).toBeUndefined();
    expect(existsSync(paths.temp)).toBe(true);
    state.failStatPath = "";

    expect(adoptIfNeeded(join(paths.dir, "missing", "hash-store-v11.sqlite"))).toBeUndefined();
  });

  it("returns when the destination exists but cannot be statted", () => {
    const paths = workspace("store-lock-stat-fail-");
    writeFileSync(paths.destination, "existing bytes");
    state.failStatPath = paths.destination;
    expect(adoptIfNeeded(paths.destination)).toBeUndefined();
  });

  it("removes an aged zero-length destination and its sidecars", async () => {
    const paths = workspace("store-lock-zero-");
    writeFileSync(paths.destination, "");
    writeFileSync(`${paths.destination}-wal`, "wal");
    writeFileSync(`${paths.destination}-shm`, "shm");
    const stale = (Date.now() - 10_000) / 1000;
    utimesSync(paths.destination, stale, stale);
    const { seedStoreAt } = await import("../support/store-seed.js");
    seedStoreAt(join(paths.dir, "hash-store-v10.sqlite"), 10);

    expect(adoptIfNeeded(paths.destination)).toBe(join(paths.dir, "hash-store-v10.sqlite"));
    expect(statSync(paths.destination).size).toBeGreaterThan(0);
    expect(existsSync(`${paths.destination}-wal`)).toBe(false);
    expect(existsSync(`${paths.destination}-shm`)).toBe(false);
  });
});
