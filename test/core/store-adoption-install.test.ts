/**
 * The copy-forward install fallback on a filesystem without hardlinks.
 *
 * `link` is attempted first; when it is unsupported the exclusive-create copy must never
 * replace a destination another adopter already installed, and the loser's temp is discarded.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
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

  it("creates the destination exclusively when nothing exists yet", () => {
    dir = mkdtempSync(join(tmpdir(), "store-install-new-"));
    const temp = join(dir, "hash-store-v11.sqlite.tmp-3");
    const destination = join(dir, "hash-store-v11.sqlite");
    writeFileSync(temp, "adopted snapshot");

    expect(installSnapshotNoClobber(temp, destination)).toBe(true);
    expect(readFileSync(destination, "utf-8")).toBe("adopted snapshot");
  });
});
