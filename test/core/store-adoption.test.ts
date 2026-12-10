/**
 * Versioned store files — fresh creation, same-generation legacy adoption, and copy-forward.
 *
 * Every assertion is on-disk or through the store API: which generation file exists, which
 * source an open selected, and whether the source's bytes changed. Source immutability is the
 * point of the design (a rollback must still find its pre-upgrade store).
 *
 * Ref: docs/adr/0062-versioned-store-files.md
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";

import { contentChecksum, initHasher } from "../../src/hashline/hash-assign.js";
import { loadHashStore, loadServedStore, shutdownHashStore } from "../../src/hash-store.js";
import { adoptIfNeeded } from "../../src/store-adoption.js";
import {
  hashStoreDir,
  hashStorePath,
  storeFileNameFor,
  unversionedStorePath,
} from "../../src/store-tenancy.js";
import { canonicalSync } from "../../src/canonical-path.js";
import { _resetConfigCache } from "../../src/store-config.js";
import { DomainError } from "../../src/domain-errors.js";
import { HASH_STORE_VERSION } from "../../src/constants.js";
import { readMarker, readStamp, seedStoreAt, sha256 } from "../support/store-seed.js";

const SESSION = "adoption-session";
let CURRENT: string;
let LEGACY: string;
beforeAll(async () => {
  await initHasher();
});

let workspace: string | undefined;

function makeWorkspace(prefix: string): string {
  workspace = mkdtempSync(join(tmpdir(), prefix));
  return workspace;
}

function withHome(home: string): void {
  vi.stubEnv("HOME", home);
  vi.stubEnv("DSH_HOME", join(home, ".dsh"));
  vi.stubEnv("XDG_CONFIG_HOME", "");
  vi.stubEnv("DSH_BETTER_EDIT_STORE_DIR", undefined);
  _resetConfigCache();
  CURRENT = hashStorePath(home);
  LEGACY = unversionedStorePath(home);
}

afterEach(() => {
  shutdownHashStore();
  vi.unstubAllEnvs();
  _resetConfigCache();
  if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true });
  workspace = undefined;
});

function undoRecord(content = "a\n", resultContent = "b\n") {
  return {
    content,
    bom: "",
    ending: "\n",
    hashes: ["a001"],
    resultContent,
    snapshotHash: null,
    sessionId: SESSION,
  };
}

function seedCandidate(path: string, stamp: number, marker: string): void {
  seedStoreAt(path, stamp, (db) => {
    db.exec("CREATE TABLE marker (value TEXT)");
    db.prepare("INSERT INTO marker VALUES (?)").run(marker);
  });
}

function restamp(path: string, stamp: number): void {
  const db = new DatabaseSync(path);
  try {
    db.prepare("UPDATE meta SET value = ? WHERE key = 'version'").run(String(stamp));
  } finally {
    db.close();
  }
}

describe("versioned store — fresh creation and legacy adoption", () => {
  it("creates only the current-generation file in a fresh directory", async () => {
    const ws = makeWorkspace("store-adopt-fresh-");
    withHome(ws);
    await loadHashStore(ws);
    shutdownHashStore();
    const names = readdirSync(hashStoreDir(ws));
    expect(names).toContain(storeFileNameFor(HASH_STORE_VERSION));
    expect(names).not.toContain("hash-store.sqlite");
  });

  it("copies a same-schema legacy store forward and leaves it byte-identical", async () => {
    const ws = makeWorkspace("store-adopt-legacy-");
    withHome(ws);
    const filePath = join(ws, "f.ts");
    writeFileSync(filePath, "a\n");

    const store = await loadHashStore(ws);
    store.writeUndo(filePath, undoRecord());
    await (await loadServedStore(ws)).upsertServed(SESSION, filePath, JSON.stringify(["a001"]));
    shutdownHashStore();

    renameSync(CURRENT, LEGACY);
    const before = sha256(LEGACY);

    const reopened = await loadHashStore(ws);
    expect(reopened.getFileUndo(filePath, SESSION)?.content).toBe("a\n");
    expect((await loadServedStore(ws)).getServed(SESSION, filePath)).toEqual(["a001"]);
    expect(existsSync(CURRENT)).toBe(true);
    expect(existsSync(LEGACY)).toBe(true);
    expect(sha256(LEGACY)).toBe(before);
    expect(readStamp(CURRENT)).toBe(HASH_STORE_VERSION);
  });

  it("leaves a newer legacy store untouched and starts an empty current generation", async () => {
    const ws = makeWorkspace("store-adopt-legacy-newer-");
    withHome(ws);
    seedStoreAt(LEGACY, 999);
    const before = sha256(LEGACY);

    const store = await loadHashStore(ws);
    expect(store.getSnapshot("/none.ts", "x\n")).toBeUndefined();
    shutdownHashStore();

    expect(readStamp(CURRENT)).toBe(HASH_STORE_VERSION);
    expect(readStamp(LEGACY)).toBe(999);
    expect(sha256(LEGACY)).toBe(before);
  });

  it("refuses a newer stamp at the current-generation path with zero writes and no quarantine", async () => {
    const ws = makeWorkspace("store-adopt-refuse-");
    withHome(ws);
    seedStoreAt(CURRENT, 999);
    const before = sha256(CURRENT);

    const failure = await loadHashStore(ws).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(DomainError);
    expect((failure as DomainError).code).toBe("E_STORE_NEWER_VERSION");
    expect(String((failure as Error).message)).toContain(storeFileNameFor(HASH_STORE_VERSION));
    expect(sha256(CURRENT)).toBe(before);
    expect(readdirSync(hashStoreDir(ws)).some((name) => name.includes(".corrupt-"))).toBe(false);
  });

  it("keeps the tenancy directory name and .wsPath unchanged around adoption", async () => {
    const ws = makeWorkspace("store-adopt-wspath-");
    withHome(ws);
    seedStoreAt(LEGACY, HASH_STORE_VERSION);
    const dirBefore = hashStoreDir(ws);
    const sidecarBefore = readFileSync(join(dirBefore, ".wsPath"), "utf-8");

    await loadHashStore(ws);
    shutdownHashStore();

    expect(hashStoreDir(ws)).toBe(dirBefore);
    expect(basename(dirBefore)).toMatch(/-[0-9a-f]{8}$/);
    expect(readFileSync(join(dirBefore, ".wsPath"), "utf-8")).toBe(sidecarBefore);
    expect(sidecarBefore.trim()).toBe(canonicalSync(ws));
  });
});

describe("versioned store — copy-forward from older generations", () => {
  it("adopts the highest-stamped older generation and preserves undo and served rows", async () => {
    const ws = makeWorkspace("store-adopt-forward-");
    withHome(ws);
    const filePath = join(ws, "f.ts");
    writeFileSync(filePath, "a\n");

    const store = await loadHashStore(ws);
    store.writeUndo(filePath, undoRecord());
    store.upsertSnapshot(filePath, contentChecksum("a\n"), 1, ["a001"], "a\n");
    await (await loadServedStore(ws)).upsertServed(SESSION, filePath, JSON.stringify(["a001"]));
    shutdownHashStore();

    const v10 = join(hashStoreDir(ws), storeFileNameFor(10));
    renameSync(CURRENT, v10);
    restamp(v10, 10);
    const sourceBefore = sha256(v10);

    const upgraded = await loadHashStore(ws);
    expect(upgraded.getFileUndo(filePath, SESSION)?.content).toBe("a\n");
    expect(upgraded.getSnapshot(filePath, "a\n")).toEqual(["a001"]);
    expect((await loadServedStore(ws)).getServed(SESSION, filePath)).toEqual(["a001"]);
    expect(readStamp(CURRENT)).toBe(HASH_STORE_VERSION);
    expect(sha256(v10)).toBe(sourceBefore);
  });

  it("does not re-copy over an existing current-generation store", async () => {
    const ws = makeWorkspace("store-adopt-reuse-");
    withHome(ws);
    const firstPath = join(ws, "first.ts");
    const secondPath = join(ws, "second.ts");
    writeFileSync(firstPath, "a\n");
    writeFileSync(secondPath, "c\n");

    const store = await loadHashStore(ws);
    store.writeUndo(firstPath, undoRecord());
    shutdownHashStore();
    const v10 = join(hashStoreDir(ws), storeFileNameFor(10));
    renameSync(CURRENT, v10);
    restamp(v10, 10);
    const sourceBefore = sha256(v10);

    const upgraded = await loadHashStore(ws);
    upgraded.writeUndo(secondPath, undoRecord("c\n", "d\n"));
    shutdownHashStore();

    const reopened = await loadHashStore(ws);
    expect(reopened.getFileUndo(firstPath, SESSION)).toBeDefined();
    expect(reopened.getFileUndo(secondPath, SESSION)).toBeDefined();
    expect(sha256(v10)).toBe(sourceBefore);
  });

  it("starts empty when only a newer generation exists and leaves it byte-identical", async () => {
    const ws = makeWorkspace("store-adopt-downgrade-");
    withHome(ws);
    const future = HASH_STORE_VERSION + 1;
    const newerFile = join(hashStoreDir(ws), storeFileNameFor(future));
    seedCandidate(newerFile, future, "newer-generation");
    const before = sha256(newerFile);

    const store = await loadHashStore(ws);
    expect(store.getSnapshot("/none.ts", "x\n")).toBeUndefined();
    shutdownHashStore();

    expect(readStamp(CURRENT)).toBe(HASH_STORE_VERSION);
    expect(sha256(newerFile)).toBe(before);
  });

  it("adopts the highest-stamped versioned source", async () => {
    const ws = makeWorkspace("store-adopt-order-stamp-");
    withHome(ws);
    const dir = hashStoreDir(ws);
    seedCandidate(join(dir, storeFileNameFor(9)), 9, "v9");
    seedCandidate(join(dir, storeFileNameFor(10)), 10, "v10");

    await loadHashStore(ws);
    shutdownHashStore();
    expect(readMarker(CURRENT)).toBe("v10");
  });

  it("lets a misnamed higher-generation file win by stamp", async () => {
    const ws = makeWorkspace("store-adopt-order-misnamed-");
    withHome(ws);
    const dir = hashStoreDir(ws);
    seedCandidate(join(dir, storeFileNameFor(12)), 10, "misnamed");
    seedCandidate(join(dir, storeFileNameFor(10)), 9, "older");

    await loadHashStore(ws);
    shutdownHashStore();
    expect(readMarker(CURRENT)).toBe("misnamed");
  });

  it("ignores a newer-stamped source", async () => {
    const ws = makeWorkspace("store-adopt-order-newer-");
    withHome(ws);
    const dir = hashStoreDir(ws);
    const future = HASH_STORE_VERSION + 1;
    const newer = join(dir, storeFileNameFor(future));
    seedCandidate(newer, future, "newer");
    seedCandidate(join(dir, storeFileNameFor(10)), 9, "older");
    const before = sha256(newer);

    await loadHashStore(ws);
    shutdownHashStore();
    expect(readMarker(CURRENT)).toBe("older");
    expect(sha256(newer)).toBe(before);
  });

  it("prefers a versioned source over an equal-stamped legacy file", async () => {
    const ws = makeWorkspace("store-adopt-order-legacy-");
    withHome(ws);
    const dir = hashStoreDir(ws);
    seedCandidate(join(dir, storeFileNameFor(9)), 10, "versioned");
    seedCandidate(LEGACY, 10, "legacy");

    await loadHashStore(ws);
    shutdownHashStore();
    expect(readMarker(CURRENT)).toBe("versioned");
  });

  it("breaks equal stamps by higher generation", async () => {
    const ws = makeWorkspace("store-adopt-order-tie-");
    withHome(ws);
    const dir = hashStoreDir(ws);
    seedCandidate(join(dir, storeFileNameFor(9)), 9, "v9");
    seedCandidate(join(dir, storeFileNameFor(10)), 9, "v10-tie");

    await loadHashStore(ws);
    shutdownHashStore();
    expect(readMarker(CURRENT)).toBe("v10-tie");
  });

  it("skips an unreadable candidate instead of failing the open", async () => {
    const ws = makeWorkspace("store-adopt-skip-");
    withHome(ws);
    const dir = hashStoreDir(ws);
    writeFileSync(LEGACY, "not a database");
    seedCandidate(join(dir, storeFileNameFor(10)), 10, "v10");

    await loadHashStore(ws);
    shutdownHashStore();
    expect(readMarker(CURRENT)).toBe("v10");
  });

  it("keeps a young temp from a live adopter and clears a crashed one", async () => {
    const ws = makeWorkspace("store-adopt-temp-age-");
    withHome(ws);
    const young = `${CURRENT}.tmp-999999`;
    const old = `${CURRENT}.tmp-888888`;
    writeFileSync(young, "live adopter");
    writeFileSync(old, "crashed adopter");
    const oldSeconds = (Date.now() - 120_000) / 1000;
    await utimes(old, oldSeconds, oldSeconds);
    seedCandidate(join(hashStoreDir(ws), storeFileNameFor(10)), 10, "v10");

    await loadHashStore(ws);
    shutdownHashStore();
    expect(existsSync(young)).toBe(true);
    expect(existsSync(old)).toBe(false);
    expect(readMarker(CURRENT)).toBe("v10");
  });

  it("ignores a stale temp sibling and replaces it", async () => {
    const ws = makeWorkspace("store-adopt-temp-");
    withHome(ws);
    const temp = `${CURRENT}.tmp-${process.pid}`;
    writeFileSync(temp, "stale snapshot");
    seedCandidate(join(hashStoreDir(ws), storeFileNameFor(10)), 10, "v10");

    await loadHashStore(ws);
    shutdownHashStore();
    expect(existsSync(temp)).toBe(false);
    expect(readMarker(CURRENT)).toBe("v10");
  });

  it("leaves a young zero-length destination for a live concurrent first-open", () => {
    const ws = makeWorkspace("store-adopt-zero-young-");
    withHome(ws);
    seedCandidate(join(hashStoreDir(ws), storeFileNameFor(10)), 10, "v10");
    writeFileSync(CURRENT, "");
    const before = statSync(CURRENT);

    expect(adoptIfNeeded(CURRENT)).toBeUndefined();
    const after = statSync(CURRENT);
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(readdirSync(hashStoreDir(ws)).some((name) => name.includes(".tmp-"))).toBe(false);
  });

  it("adopts a valid source when a crashed open left an old zero-length destination", async () => {
    const ws = makeWorkspace("store-adopt-zero-");
    withHome(ws);
    seedCandidate(join(hashStoreDir(ws), storeFileNameFor(10)), 10, "v10");
    writeFileSync(CURRENT, "");
    const oldSeconds = (Date.now() - 10_000) / 1000;
    await utimes(CURRENT, oldSeconds, oldSeconds);

    const store = await loadHashStore(ws);
    expect(store.getSnapshot("/none.ts", "x\n")).toBeUndefined();
    shutdownHashStore();
    expect(readMarker(CURRENT)).toBe("v10");
    expect(statSync(CURRENT).size).toBeGreaterThan(0);
  });

  it("removes an old zero-length destination with no source and opens a fresh store", async () => {
    const ws = makeWorkspace("store-adopt-zero-empty-");
    withHome(ws);
    writeFileSync(CURRENT, "");
    const oldSeconds = (Date.now() - 10_000) / 1000;
    await utimes(CURRENT, oldSeconds, oldSeconds);

    const store = await loadHashStore(ws);
    expect(store.getSnapshot("/none.ts", "x\n")).toBeUndefined();
    shutdownHashStore();
    expect(statSync(CURRENT).size).toBeGreaterThan(0);
    expect(readStamp(CURRENT)).toBe(HASH_STORE_VERSION);
  });

  it("skips a source whose snapshot cannot be written and never fails the open", () => {
    const ws = makeWorkspace("store-adopt-snapshot-fail-");
    withHome(ws);
    seedCandidate(join(hashStoreDir(ws), storeFileNameFor(10)), 10, "v10");
    const blocked = `${CURRENT}.tmp-${process.pid}`;
    mkdirSync(blocked);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(adoptIfNeeded(CURRENT)).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not snapshot store"));
      expect(existsSync(CURRENT)).toBe(false);
    } finally {
      warn.mockRestore();
      rmSync(blocked, { recursive: true, force: true });
    }
  });

  it("recovers an upgrade copy after quarantining a corrupt current file", async () => {
    const ws = makeWorkspace("store-adopt-quarantine-");
    withHome(ws);
    writeFileSync(CURRENT, "garbage, not a database");
    seedCandidate(join(hashStoreDir(ws), storeFileNameFor(10)), 10, "v10");

    const store = await loadHashStore(ws);
    expect(store.getSnapshot("/none.ts", "x\n")).toBeUndefined();
    shutdownHashStore();

    expect(readMarker(CURRENT)).toBe("v10");
    expect(readdirSync(hashStoreDir(ws)).some((name) => name.includes(".corrupt-"))).toBe(true);
  });
});
