/**
 * The version flap, end to end: a v11 store → a simulated v10 build → v11 again.
 *
 * Two builds no longer share a file, so a rollback opens its own generation and the newer
 * generation is left byte-identical for the next upgrade. The simulated older build only
 * changes `HASH_STORE_VERSION`; every other module is the real production code.
 *
 * Ref: docs/adr/0062-versioned-store-files.md
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";

import { initHasher } from "../../src/hashline/hash-assign.js";
import { sha256 } from "../support/store-seed.js";

const SESSION = "flap-session";

let home: string | undefined;

beforeAll(async () => {
  await initHasher();
});

afterEach(() => {
  vi.doUnmock("../../src/constants.js");
  vi.resetModules();
  vi.unstubAllEnvs();
  if (home !== undefined) rmSync(home, { recursive: true, force: true });
  home = undefined;
});

function restamp(path: string, stamp: number): void {
  const db = new DatabaseSync(path);
  try {
    db.prepare("UPDATE meta SET value = ? WHERE key = 'version'").run(String(stamp));
  } finally {
    db.close();
  }
}

describe("version flap — v11 → v10 → v11", () => {
  it("lets each generation keep its own file and never rewrites the other", async () => {
    home = mkdtempSync(join(tmpdir(), "store-flap-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("DSH_HOME", join(home, ".dsh"));
    vi.stubEnv("XDG_CONFIG_HOME", "");
    vi.stubEnv("DSH_BETTER_EDIT_STORE_DIR", undefined);

    const filePath = join(home, "f.ts");
    writeFileSync(filePath, "a\n");

    const v11 = await import("../../src/hash-store.js");
    const tenancy = await import("../../src/store-tenancy.js");
    const currentPath = tenancy.hashStorePath();
    const currentDir = tenancy.hashStoreDir();

    const store = await v11.loadHashStore();
    store.writeUndo(filePath, {
      content: "a\n",
      bom: "",
      ending: "\n",
      hashes: ["a001"],
      resultContent: "b\n",
      snapshotHash: null,
      sessionId: SESSION,
    });
    await (await v11.loadServedStore()).upsertServed(SESSION, filePath, JSON.stringify(["a001"]));
    v11.shutdownHashStore();

    const previousPath = join(currentDir, tenancy.storeFileNameFor(10));
    renameSync(currentPath, previousPath);
    restamp(previousPath, 10);
    const previousBefore = sha256(previousPath);

    const upgraded = await v11.loadHashStore();
    expect(upgraded.getFileUndo(filePath, SESSION)?.content).toBe("a\n");
    expect((await v11.loadServedStore()).getServed(SESSION, filePath)).toEqual(["a001"]);
    v11.shutdownHashStore();
    expect(existsSync(previousPath)).toBe(true);
    expect(sha256(previousPath)).toBe(previousBefore);
    const currentBefore = sha256(currentPath);

    vi.doMock("../../src/constants.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../../src/constants.js")>();
      return { ...actual, HASH_STORE_VERSION: 10 };
    });
    vi.resetModules();
    const v10 = await import("../../src/hash-store.js");
    const downgraded = await v10.loadHashStore();
    expect(downgraded.getFileUndo(filePath, SESSION)?.content).toBe("a\n");
    v10.shutdownHashStore();
    expect(sha256(currentPath)).toBe(currentBefore);

    vi.doUnmock("../../src/constants.js");
    vi.resetModules();
    const v11Again = await import("../../src/hash-store.js");
    const reopened = await v11Again.loadHashStore();
    expect(reopened.getFileUndo(filePath, SESSION)?.content).toBe("a\n");
    expect((await v11Again.loadServedStore()).getServed(SESSION, filePath)).toEqual(["a001"]);
    v11Again.shutdownHashStore();

    expect(sha256(previousPath)).toBe(previousBefore);
    expect(sha256(currentPath)).toBe(currentBefore);
  });
});
