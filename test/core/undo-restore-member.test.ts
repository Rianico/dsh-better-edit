import { readFile } from "node:fs/promises";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { ToolExecution } from "@deepseek-ai/dsh-tools";
import { initHasher } from "../../src/hashline/hash-assign.js";
import { lineHashes } from "../../src/hashline/hash.js";
import { localIO, type FileIO } from "../../src/fs-bridge.js";
import type { FsSandboxController } from "../../src/sandbox.js";
import { restoreUndoMember, type UndoRestoreMember } from "../../src/undo-restore.js";
import { withTempFile } from "../support/fixtures.js";

/**
 * Focused pins for the shared undo member-restore seam (`restoreUndoMember`):
 * both the single-file tool body and the correlated cut transaction delegate
 * here, so writer/finalizer/error semantics are pinned once.
 */

const SESSION_KEY = "undo-restore-member-test";

beforeAll(async () => {
  await initHasher();
});

async function memberFor(absolutePath: string, currentRaw: string): Promise<UndoRestoreMember> {
  const content = "alpha\nbeta\n";
  return {
    absolutePath,
    displayPath: absolutePath,
    currentRaw,
    content,
    bom: "",
    originalEnding: "\n",
    hashes: await lineHashes(content, absolutePath),
    resultContent: currentRaw,
  };
}

function sandboxFake(mapError: (error: unknown, policy: unknown) => unknown): FsSandboxController {
  return { mapError } as unknown as FsSandboxController;
}

const exec = undefined as unknown as ToolExecution;

describe("restoreUndoMember", () => {
  it("rewrites the validated current bytes to the restored content and reports the delta", async () => {
    await withTempFile("member.txt", "alpha\nBETA\nnext line\n", async ({ path }) => {
      const finalizeInStore = vi.fn(() => {});
      const report = await restoreUndoMember({
        io: localIO(),
        exec,
        sandbox: sandboxFake((error) => error),
        sandboxPolicy: undefined,
        signal: undefined,
        sessionKey: SESSION_KEY,
        member: await memberFor(path, "alpha\nBETA\nnext line\n"),
        finalizeInStore,
      });
      expect(await readFile(path, "utf-8")).toBe("alpha\nbeta\n");
      expect(report.linesAddedByEdit).toBe(2);
      expect(report.linesRemovedByEdit).toBe(1);
      expect(report.diff).toContain("beta");
      expect(report.serveLanded).toBe(true);
      expect(finalizeInStore).toHaveBeenCalledTimes(1);
    });
  });

  it("maps a write failure through the sandbox and never reaches the store finalizer", async () => {
    await withTempFile("member.txt", "alpha\nBETA\n", async ({ path }) => {
      const boom = new Error("write refused");
      const mapped = new Error("mapped refusal");
      const mapError = vi.fn(() => mapped);
      const failingIO: FileIO = {
        ...localIO(),
        async writeText() {
          throw boom;
        },
      };
      const finalizeInStore = vi.fn(() => {});
      await expect(
        restoreUndoMember({
          io: failingIO,
          exec,
          sandbox: sandboxFake(mapError),
          sandboxPolicy: undefined,
          signal: undefined,
          sessionKey: SESSION_KEY,
          member: await memberFor(path, "alpha\nBETA\n"),
          finalizeInStore,
        }),
      ).rejects.toBe(mapped);
      expect(mapError).toHaveBeenCalledWith(boom, undefined);
      expect(finalizeInStore).not.toHaveBeenCalled();
      expect(await readFile(path, "utf-8")).toBe("alpha\nBETA\n");
    });
  });

  it("refuses E_UNDO_NOT_RECORDED when the in-store finalizer fails after the write lands", async () => {
    await withTempFile("member.txt", "alpha\nBETA\n", async ({ path }) => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await expect(
          restoreUndoMember({
            io: localIO(),
            exec,
            sandbox: sandboxFake((error) => error),
            sandboxPolicy: undefined,
            signal: undefined,
            sessionKey: SESSION_KEY,
            member: await memberFor(path, "alpha\nBETA\n"),
            finalizeInStore: () => {
              throw new Error("store fault");
            },
          }),
        ).rejects.toMatchObject({ code: "E_UNDO_NOT_RECORDED" });
      } finally {
        errors.mockRestore();
      }
      expect(await readFile(path, "utf-8")).toBe("alpha\nbeta\n");
    });
  });
});
