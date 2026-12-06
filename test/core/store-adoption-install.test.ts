/**
 * The copy-forward install fallback on a filesystem without hardlinks.
 *
 * `link` is attempted first; without hard links an exclusive lock directory plus an atomic
 * rename installs the complete snapshot, so a destination is never visible half-written and
 * another adopter's file is never replaced.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { utimes } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

vi.mock("node:fs", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    linkSync: () => {
      const error = new Error("operation not supported") as NodeJS.ErrnoException;
      error.code = "ENOTSUP";
      throw error;
    },
  };
});

import { installSnapshotNoClobber } from "../../src/store-adoption.js";

let dir: string | undefined;

afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("installSnapshotNoClobber without hardlink support", () => {
  it("keeps a destination installed by another adopter and discards the loser's temp", () => {
    dir = mkdtempSync(join(tmpdir(), "store-install-existing-"));
    const temp = join(dir, "hash-store-v11.sqlite.tmp-2");
    const destination = join(dir, "hash-store-v11.sqlite");
    writeFileSync(temp, "loser snapshot");
    writeFileSync(destination, "winner snapshot");

    expect(installSnapshotNoClobber(temp, destination)).toBe(false);
    expect(readFileSync(destination, "utf-8")).toBe("winner snapshot");
    expect(existsSync(temp)).toBe(false);
  });

  it("installs a complete destination and removes the lock when nothing exists yet", () => {
    dir = mkdtempSync(join(tmpdir(), "store-install-new-"));
    const temp = join(dir, "hash-store-v11.sqlite.tmp-3");
    const destination = join(dir, "hash-store-v11.sqlite");
    writeFileSync(temp, "adopted snapshot");

    expect(installSnapshotNoClobber(temp, destination)).toBe(true);
    expect(readFileSync(destination, "utf-8")).toBe("adopted snapshot");
    expect(existsSync(`${destination}.install-lock`)).toBe(false);
  });

  it("leaves another adopter's live lock and destination untouched", () => {
    dir = mkdtempSync(join(tmpdir(), "store-install-lock-"));
    const temp = join(dir, "hash-store-v11.sqlite.tmp-4");
    const destination = join(dir, "hash-store-v11.sqlite");
    const lock = `${destination}.install-lock`;
    writeFileSync(temp, "loser snapshot");
    writeFileSync(destination, "winner snapshot");
    mkdirSync(lock);

    expect(installSnapshotNoClobber(temp, destination)).toBe(false);
    expect(readFileSync(destination, "utf-8")).toBe("winner snapshot");
    expect(existsSync(lock)).toBe(true);
    expect(existsSync(temp)).toBe(false);
  });

  it("reclaims a stale lock and installs the snapshot", async () => {
    dir = mkdtempSync(join(tmpdir(), "store-install-stale-"));
    const temp = join(dir, "hash-store-v11.sqlite.tmp-5");
    const destination = join(dir, "hash-store-v11.sqlite");
    const lock = `${destination}.install-lock`;
    writeFileSync(temp, "adopted snapshot");
    mkdirSync(lock);
    const staleSeconds = (Date.now() - 10_000) / 1000;
    await utimes(lock, staleSeconds, staleSeconds);

    expect(installSnapshotNoClobber(temp, destination)).toBe(true);
    expect(readFileSync(destination, "utf-8")).toBe("adopted snapshot");
    expect(existsSync(lock)).toBe(false);
  });
});
