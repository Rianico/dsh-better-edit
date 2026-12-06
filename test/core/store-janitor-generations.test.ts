/**
 * Janitor accounting and retention for versioned store files.
 *
 * The janitor measures every `hash-store*.sqlite` generation (plus WAL/SHM siblings and
 * `.wsPath`), checkpoints each SQLite file before removing it, keeps the current and the
 * previous generation inside a live or recent directory, and never prunes the current one.
 *
 * Ref: docs/adr/0062-versioned-store-files.md
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { utimes } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { HASH_STORE_VERSION } from "../../src/constants.js";
import { storeFileNameFor } from "../../src/store-tenancy.js";
import { storeFileSiblings } from "../../src/store-tenancy.js";
import { _resetConfigCache } from "../../src/store-config.js";
import {
  runCentralJanitorIfDue,
  setStoresGetter,
  _resetLifecycleForTests,
} from "../../src/store-lifecycle.js";
import { seedStoreAt } from "../support/store-seed.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const CURRENT = storeFileNameFor(HASH_STORE_VERSION);
const PREVIOUS = storeFileNameFor(HASH_STORE_VERSION - 1);

let home: string;
let runtimeDir: string;
let configDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "store-janitor-gen-"));
  runtimeDir = join(home, ".dsh", "plugins", "dsh-better-edit", "runtime");
  configDir = join(home, ".dsh", "plugins", "dsh-better-edit");
  mkdirSync(runtimeDir, { recursive: true });
  vi.stubEnv("HOME", home);
  vi.stubEnv("DSH_HOME", join(home, ".dsh"));
  vi.stubEnv("XDG_CONFIG_HOME", "");
  vi.stubEnv("DSH_BETTER_EDIT_STORE_DIR", undefined);
  _resetConfigCache();
  _resetLifecycleForTests();
});

afterEach(() => {
  setStoresGetter(
    () => new Map(),
    () => new Map(),
  );
  _resetLifecycleForTests();
  vi.unstubAllEnvs();
  _resetConfigCache();
  rmSync(home, { recursive: true, force: true });
});

function writeConfig(yaml: string): void {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config.yaml"), yaml, "utf-8");
  _resetConfigCache();
}

function makeDir(name: string, files: Record<string, string | number>): string {
  const dir = join(runtimeDir, name);
  mkdirSync(dir, { recursive: true });
  for (const [file, payload] of Object.entries(files)) {
    if (typeof payload === "number") seedStoreAt(join(dir, file), payload);
    else writeFileSync(join(dir, file), payload);
  }
  return dir;
}

function markLive(name: string): void {
  const path = join(runtimeDir, name, CURRENT);
  setStoresGetter(
    () => new Map([[path, { path }]]),
    () => new Map(),
  );
}

async function ageDir(dir: string, ageMs: number): Promise<void> {
  const seconds = (Date.now() - ageMs) / 1000;
  await utimes(dir, seconds, seconds);
}

describe("janitor — every generation counts", () => {
  it("counts older generations and their siblings against the byte cap", async () => {
    writeConfig("storeDir: central\nstoreMaxAgeS: 2592000\nstoreMaxTotalBytes: 6000\n");
    const dir = join(runtimeDir, "recent-workspace-deadbeef");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, CURRENT), "x".repeat(2000));
    writeFileSync(join(dir, "hash-store-v9.sqlite"), "x".repeat(4000));
    writeFileSync(join(dir, "hash-store-v9.sqlite-wal"), "x".repeat(2000));
    writeFileSync(join(dir, "hash-store-v9.sqlite-shm"), "x".repeat(2000));

    await runCentralJanitorIfDue();

    expect(existsSync(dir)).toBe(false);
  });

  it("keeps a recent directory under the cap when only the current file is counted", async () => {
    writeConfig("storeDir: central\nstoreMaxAgeS: 2592000\nstoreMaxTotalBytes: 6000\n");
    const dir = join(runtimeDir, "recent-workspace-deadbeef");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, CURRENT), "x".repeat(2000));

    await runCentralJanitorIfDue();

    expect(existsSync(join(dir, CURRENT))).toBe(true);
  });
});

describe("janitor — generation retention", () => {
  it("prunes a third generation past age while keeping current, previous, and legacy", async () => {
    writeConfig("storeDir: central\nstoreMaxAgeS: 1\nstoreMaxTotalBytes: 524288000\n");
    const dir = makeDir("live-workspace-cafebabe", {
      "hash-store-v9.sqlite": 9,
      [PREVIOUS]: HASH_STORE_VERSION - 1,
      [CURRENT]: HASH_STORE_VERSION,
      "hash-store.sqlite": 9,
    });
    markLive("live-workspace-cafebabe");
    await ageDir(dir, 60_000);

    await runCentralJanitorIfDue();

    expect(existsSync(join(dir, "hash-store-v9.sqlite"))).toBe(false);
    expect(existsSync(join(dir, PREVIOUS))).toBe(true);
    expect(existsSync(join(dir, CURRENT))).toBe(true);
    expect(existsSync(join(dir, "hash-store.sqlite"))).toBe(true);
  });

  it("never prunes the current generation under pressure", async () => {
    writeConfig("storeDir: central\nstoreMaxAgeS: 1\nstoreMaxTotalBytes: 0\n");
    const dir = makeDir("live-workspace-0badf00d", {
      "hash-store-v8.sqlite": 8,
      "hash-store-v9.sqlite": 9,
      "hash-store-v10.sqlite": 10,
      [CURRENT]: HASH_STORE_VERSION,
    });
    markLive("live-workspace-0badf00d");
    await ageDir(dir, 60_000);

    await runCentralJanitorIfDue();

    expect(existsSync(join(dir, CURRENT))).toBe(true);
    expect(existsSync(join(dir, "hash-store-v10.sqlite"))).toBe(true);
    expect(existsSync(join(dir, "hash-store-v9.sqlite"))).toBe(false);
    expect(existsSync(join(dir, "hash-store-v8.sqlite"))).toBe(false);
  });

  it("keeps every recent generation when there is no age or byte pressure", async () => {
    writeConfig("storeDir: central\nstoreMaxAgeS: 2592000\nstoreMaxTotalBytes: 524288000\n");
    const dir = makeDir("recent-workspace-12345678", {
      "hash-store-v9.sqlite": 9,
      [PREVIOUS]: HASH_STORE_VERSION - 1,
      [CURRENT]: HASH_STORE_VERSION,
    });

    await runCentralJanitorIfDue();

    expect(readdirSync(dir).sort()).toEqual(["hash-store-v9.sqlite", PREVIOUS, CURRENT].sort());
  });

  it("checkpoints and removes the pruned file's WAL and SHM siblings", async () => {
    writeConfig("storeDir: central\nstoreMaxAgeS: 1\nstoreMaxTotalBytes: 524288000\n");
    const dir = makeDir("live-workspace-abcdef01", {
      "hash-store-v9.sqlite": 9,
      [PREVIOUS]: HASH_STORE_VERSION - 1,
      [CURRENT]: HASH_STORE_VERSION,
    });
    const pruned = join(dir, "hash-store-v9.sqlite");
    for (const sibling of storeFileSiblings(pruned).slice(1)) {
      writeFileSync(sibling, "sidecar");
    }
    markLive("live-workspace-abcdef01");
    await ageDir(dir, 60_000);

    await runCentralJanitorIfDue();

    expect(existsSync(pruned)).toBe(false);
    for (const sibling of storeFileSiblings(pruned).slice(1)) {
      expect(existsSync(sibling)).toBe(false);
    }
    expect(existsSync(join(dir, CURRENT))).toBe(true);
  });

  it("never prunes a generation newer than the current one", async () => {
    writeConfig("storeDir: central\nstoreMaxAgeS: 1\nstoreMaxTotalBytes: 0\n");
    const dir = makeDir("live-workspace-feedface", {
      [CURRENT]: HASH_STORE_VERSION,
      [storeFileNameFor(HASH_STORE_VERSION + 1)]: HASH_STORE_VERSION + 1,
      [storeFileNameFor(HASH_STORE_VERSION + 2)]: HASH_STORE_VERSION + 2,
    });
    markLive("live-workspace-feedface");
    await ageDir(dir, 60_000);

    await runCentralJanitorIfDue();

    expect(existsSync(join(dir, CURRENT))).toBe(true);
    expect(existsSync(join(dir, storeFileNameFor(HASH_STORE_VERSION + 1)))).toBe(true);
    expect(existsSync(join(dir, storeFileNameFor(HASH_STORE_VERSION + 2)))).toBe(true);
  });

  it("keeps the true previous generation when a newer one is present", async () => {
    writeConfig("storeDir: central\nstoreMaxAgeS: 1\nstoreMaxTotalBytes: 0\n");
    const dir = makeDir("live-workspace-feedbeef", {
      [PREVIOUS]: HASH_STORE_VERSION - 1,
      [CURRENT]: HASH_STORE_VERSION,
      [storeFileNameFor(HASH_STORE_VERSION + 2)]: HASH_STORE_VERSION + 2,
    });
    markLive("live-workspace-feedbeef");
    await ageDir(dir, 60_000);

    await runCentralJanitorIfDue();

    expect(existsSync(join(dir, PREVIOUS))).toBe(true);
    expect(existsSync(join(dir, storeFileNameFor(HASH_STORE_VERSION + 2)))).toBe(true);
    expect(existsSync(join(dir, CURRENT))).toBe(true);
  });

  it("whole-directory eviction removes .wsPath and every generation together", async () => {
    writeConfig("storeDir: central\nstoreMaxAgeS: 1\nstoreMaxTotalBytes: 524288000\n");
    const dir = makeDir("stale-workspace-87654321", {
      ".wsPath": "/old/workspace",
      "hash-store-v9.sqlite": 9,
      [PREVIOUS]: HASH_STORE_VERSION - 1,
      [CURRENT]: HASH_STORE_VERSION,
      "hash-store.sqlite": 9,
    });
    await ageDir(dir, 60 * DAY_MS);

    await runCentralJanitorIfDue();

    expect(existsSync(dir)).toBe(false);
  });
});
