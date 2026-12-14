import { beforeEach, describe, expect, it } from "vitest";
import {
  canonicalAsync,
  canonicalSync,
  resetCanonicalPathMemoForTests,
  type CanonicalAsyncFs,
  type CanonicalStatRead,
  type CanonicalSyncFs,
} from "../../src/canonical-path.js";
import {
  CANONICAL_PATH_MEMO_TTL_MS,
  MAX_CANONICAL_PATH_MEMO_ENTRIES,
} from "../../src/constants.js";

function makeStat(dev: number, ino: number, type: "file" | "dir" | "link"): CanonicalStatRead {
  return {
    dev,
    ino,
    isFile: () => type === "file",
    isDirectory: () => type === "dir",
    isSymbolicLink: () => type === "link",
  };
}

function enoent(path: string): NodeJS.ErrnoException {
  const error = new Error(`ENOENT: ${path}`) as NodeJS.ErrnoException;
  error.code = "ENOENT";
  return error;
}

interface CountingAsyncFs extends CanonicalAsyncFs {
  lstatCalls: string[];
  readlinkCalls: string[];
  resetCounts(): void;
}

function createAsyncFs(entries: Map<string, CanonicalStatRead>): CountingAsyncFs {
  const lstatCalls: string[] = [];
  const readlinkCalls: string[] = [];
  return {
    lstatCalls,
    readlinkCalls,
    resetCounts() {
      lstatCalls.length = 0;
      readlinkCalls.length = 0;
    },
    async lstat(path) {
      lstatCalls.push(path);
      const stats = entries.get(path);
      if (stats === undefined) throw enoent(path);
      return stats;
    },
    async readlink(path) {
      readlinkCalls.push(path);
      throw enoent(path);
    },
  };
}

function createSyncFs(entries: Map<string, CanonicalStatRead>): {
  fs: CanonicalSyncFs;
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    fs: {
      lstatSync(path) {
        calls.push(path);
        const stats = entries.get(path);
        if (stats === undefined) throw enoent(path);
        return stats;
      },
      readlinkSync(path) {
        throw enoent(path);
      },
    },
  };
}

function repoEntries(): Map<string, CanonicalStatRead> {
  return new Map<string, CanonicalStatRead>([
    ["/repo", makeStat(1, 10, "dir")],
    ["/repo/a", makeStat(1, 11, "dir")],
    ["/repo/a/b", makeStat(1, 12, "dir")],
    ["/repo/a/b/c", makeStat(1, 13, "file")],
  ]);
}

const fixedNow = (): number => 1_000;

beforeEach(() => {
  resetCanonicalPathMemoForTests();
});

describe("canonical-path memo", () => {
  it("cold call lstats every segment and a warm call validates with one lstat", async () => {
    const fs = createAsyncFs(repoEntries());

    expect(await canonicalAsync("/repo/a/b/c", { fs, now: fixedNow })).toBe("/repo/a/b/c");
    expect(fs.lstatCalls).toEqual(["/repo", "/repo/a", "/repo/a/b", "/repo/a/b/c"]);
    expect(fs.readlinkCalls).toEqual([]);

    fs.resetCounts();
    expect(await canonicalAsync("/repo/a/b/c", { fs, now: fixedNow })).toBe("/repo/a/b/c");
    expect(fs.lstatCalls).toEqual(["/repo/a/b/c"]);
  });

  it("a missing path fills the memo and warm calls serve it without re-walking", async () => {
    const fs = createAsyncFs(repoEntries());

    expect(await canonicalAsync("/repo/a/b/nope", { fs, now: fixedNow })).toBe("/repo/a/b/nope");
    expect(fs.lstatCalls).toEqual(["/repo", "/repo/a", "/repo/a/b", "/repo/a/b/nope"]);

    fs.resetCounts();
    expect(await canonicalAsync("/repo/a/b/nope", { fs, now: fixedNow })).toBe("/repo/a/b/nope");
    expect(fs.lstatCalls).toEqual(["/repo/a/b/nope"]);
  });

  it("serves a warm entry within the TTL and re-traverses once past it", async () => {
    let current = 1_000;
    const now = (): number => current;
    const fs = createAsyncFs(repoEntries());

    expect(await canonicalAsync("/repo/a/b/c", { fs, now })).toBe("/repo/a/b/c");
    expect(fs.lstatCalls).toHaveLength(4);

    fs.resetCounts();
    current += CANONICAL_PATH_MEMO_TTL_MS;
    expect(await canonicalAsync("/repo/a/b/c", { fs, now })).toBe("/repo/a/b/c");
    expect(fs.lstatCalls).toEqual(["/repo/a/b/c"]);

    fs.resetCounts();
    current += 1;
    expect(await canonicalAsync("/repo/a/b/c", { fs, now })).toBe("/repo/a/b/c");
    expect(fs.lstatCalls).toEqual(["/repo", "/repo/a", "/repo/a/b", "/repo/a/b/c"]);
  });

  it("FIFO eviction drops exactly the oldest key at the entry ceiling", async () => {
    const entries = new Map<string, CanonicalStatRead>();
    const paths: string[] = [];
    for (let index = 0; index <= MAX_CANONICAL_PATH_MEMO_ENTRIES; index++) {
      const dir = `/m${index}`;
      const path = `${dir}/f`;
      entries.set(dir, makeStat(1, 10_000 + index, "dir"));
      entries.set(path, makeStat(1, 20_000 + index, "file"));
      paths.push(path);
    }
    const fs = createAsyncFs(entries);

    for (const path of paths) {
      const before = fs.lstatCalls.length;
      expect(await canonicalAsync(path, { fs, now: fixedNow })).toBe(path);
      expect(fs.lstatCalls.length - before).toBe(2);
    }

    fs.resetCounts();
    expect(await canonicalAsync(paths[1]!, { fs, now: fixedNow })).toBe(paths[1]!);
    expect(fs.lstatCalls).toEqual([paths[1]!]);

    const oldest = paths[0]!;
    fs.resetCounts();
    expect(await canonicalAsync(oldest, { fs, now: fixedNow })).toBe(oldest);
    expect(fs.lstatCalls).toEqual([`/m0`, oldest]);

    fs.resetCounts();
    expect(await canonicalAsync(oldest, { fs, now: fixedNow })).toBe(oldest);
    expect(fs.lstatCalls).toEqual([oldest]);

    const retained = paths[paths.length - 1]!;
    fs.resetCounts();
    expect(await canonicalAsync(retained, { fs, now: fixedNow })).toBe(retained);
    expect(fs.lstatCalls).toEqual([retained]);
  });

  it("a file-type change invalidates the entry and re-traverses", async () => {
    const entries = repoEntries();
    const fs = createAsyncFs(entries);

    expect(await canonicalAsync("/repo/a/b/c", { fs, now: fixedNow })).toBe("/repo/a/b/c");

    entries.set("/repo/a/b/c", makeStat(1, 13, "dir"));
    fs.resetCounts();
    expect(await canonicalAsync("/repo/a/b/c", { fs, now: fixedNow })).toBe("/repo/a/b/c");
    expect(fs.lstatCalls).toEqual(["/repo/a/b/c", "/repo", "/repo/a", "/repo/a/b", "/repo/a/b/c"]);
  });

  it("canonicalSync never consults or fills the memo", async () => {
    const asyncFs = createAsyncFs(repoEntries());
    expect(await canonicalAsync("/repo/a/b/c", { fs: asyncFs, now: fixedNow })).toBe("/repo/a/b/c");
    expect(asyncFs.lstatCalls).toHaveLength(4);
    asyncFs.resetCounts();

    const { fs: syncFs, calls } = createSyncFs(repoEntries());
    expect(canonicalSync("/repo/a/b/c", { fs: syncFs })).toBe("/repo/a/b/c");
    expect(canonicalSync("/repo/a/b/c", { fs: syncFs })).toBe("/repo/a/b/c");
    expect(calls).toHaveLength(8);

    expect(await canonicalAsync("/repo/a/b/c", { fs: asyncFs, now: fixedNow })).toBe("/repo/a/b/c");
    expect(asyncFs.lstatCalls).toEqual(["/repo/a/b/c"]);
  });
});
