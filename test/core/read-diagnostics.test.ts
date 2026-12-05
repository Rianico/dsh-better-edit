import { describe, expect, it, vi } from "vitest";
import type { Context } from "@deepseek-ai/cordis";
import { ctxFsIO, mapFsError } from "../../src/fs-bridge.js";
import { setupReadTest, useTestHome, withTempSubdir } from "../support/fixtures.js";

/**
 * #277 pin — a directory read names the directory, and a non-regular path never
 * inherits the text-encoding advice.
 *
 * `FS_NOT_TEXT` and `FS_NOT_REGULAR_FILE` shared one mapping, so reading a
 * directory reported "binary, try read({encoding: "gbk"})"; `localIO` let a raw
 * `EISDIR` escape. The applied advice is only useful when the bytes may be
 * decodable text, never for a FIFO, socket, device or directory.
 */

useTestHome();

function fakeFs(overrides: Record<string, unknown> = {}) {
  return {
    resolve: vi.fn(async (p: string) => ({ targetKey: `tk:${p}`, displayPath: p })),
    stat: vi.fn(async () => ({ version: "v1", type: "file" })),
    readText: vi.fn(async () => "hello"),
    readBytes: vi.fn(async () => Buffer.from("hello")),
    ...overrides,
  } as never;
}

function fakeCtx(): Context {
  return { waterfall: vi.fn(async () => undefined), emit: vi.fn() } as unknown as Context;
}

async function readFailure(io: ReturnType<typeof ctxFsIO>, path: string): Promise<string> {
  return io.readText(path).then(
    () => expect.unreachable("the read must refuse"),
    (error: unknown) => String((error as Error).message),
  );
}

describe("directory reads through the read tool", () => {
  it("refuses a directory as a directory, without encoding advice", async () => {
    await withTempSubdir("folder", async ({ cwd }) => {
      const { readTool, ctx } = setupReadTest(cwd);
      const message = await readTool
        .execute("r1", { path: "folder" }, undefined, undefined, ctx)
        .then(
          () => expect.unreachable("a directory read must refuse"),
          (error: unknown) => String((error as Error).message),
        );
      expect(message).toMatch(/Path is a directory: .*folder\./);
      expect(message).toContain("(a file, never a directory)");
      expect(message).not.toContain("try read({encoding");
    });
  });

  it("refuses a hinted directory read through the read tool", async () => {
    await withTempSubdir("folder", async ({ cwd }) => {
      const { readTool, ctx } = setupReadTest(cwd);
      const message = await readTool
        .execute("r1", { path: "folder", encoding: "gbk" }, undefined, undefined, ctx)
        .then(
          () => expect.unreachable("a hinted directory read must refuse"),
          (error: unknown) => String((error as Error).message),
        );
      expect(message).toMatch(/Path is a directory: .*folder\./);
      expect(message).not.toContain("EISDIR");
      expect(message).not.toContain("try read({encoding");
    });
  });
});

describe("mapFsError splits the non-text arm by real path kind", () => {
  it("maps FS_NOT_TEXT to binary with the encoding advice", () => {
    const error = Object.assign(new Error("x"), { code: "FS_NOT_TEXT" });
    let caught: Error | undefined;
    try {
      mapFsError(error, "a.txt");
    } catch (e) {
      caught = e as Error;
    }
    expect(caught!.message).toContain("Path is a binary file: a.txt");
    expect(caught!.message).toContain('try read({encoding: "gbk"})');
  });

  it("maps FS_NOT_REGULAR_FILE to the directory arm when the path is a directory", () => {
    const error = Object.assign(new Error("x"), { code: "FS_NOT_REGULAR_FILE" });
    let caught: Error | undefined;
    try {
      mapFsError(error, "a.txt", "directory");
    } catch (e) {
      caught = e as Error;
    }
    expect(caught!.message).toContain("Path is a directory: a.txt.");
    expect(caught!.message).not.toContain("try read({encoding");
  });

  it("maps FS_NOT_REGULAR_FILE without a directory kind to the generic non-regular arm", () => {
    const error = Object.assign(new Error("x"), { code: "FS_NOT_REGULAR_FILE" });
    let caught: Error | undefined;
    try {
      mapFsError(error, "a.txt", "other");
    } catch (e) {
      caught = e as Error;
    }
    expect(caught!.message).toContain("Path is a binary file: a.txt");
    expect(caught!.message).toContain("not a regular file (e.g. FIFO, socket or device)");
    expect(caught!.message).not.toContain("try read({encoding");
  });
});

describe("ctxFsIO probes the real path kind for FS_NOT_REGULAR_FILE", () => {
  const notRegular = () => Object.assign(new Error("x"), { code: "FS_NOT_REGULAR_FILE" });

  it("reports a directory target as a directory", async () => {
    const fs = fakeFs({
      readText: vi.fn(async () => {
        throw notRegular();
      }),
      stat: vi.fn(async () => ({ version: "v1", type: "directory" })),
    });
    const message = await readFailure(ctxFsIO(fs, fakeCtx()), "/tmp/folder");
    expect(message).toContain("Path is a directory: /tmp/folder.");
    expect(message).not.toContain("try read({encoding");
  });

  it("reports a FIFO/socket/device target as a non-regular binary", async () => {
    const fs = fakeFs({
      readText: vi.fn(async () => {
        throw notRegular();
      }),
      stat: vi.fn(async () => ({ version: "v1", type: "other" })),
    });
    const message = await readFailure(ctxFsIO(fs, fakeCtx()), "/tmp/pipe");
    expect(message).toContain("Path is a binary file: /tmp/pipe");
    expect(message).toContain("not a regular file (e.g. FIFO, socket or device)");
    expect(message).not.toContain("try read({encoding");
  });

  it("maps FS_NOT_REGULAR_FILE in the encoding-hint branch too", async () => {
    const fs = fakeFs({
      readBytes: vi.fn(async () => {
        throw notRegular();
      }),
      stat: vi.fn(async () => ({ version: "v1", type: "directory" })),
    });
    const message = await ctxFsIO(fs, fakeCtx())
      .readText("/tmp/folder", undefined, "gbk")
      .then(
        () => expect.unreachable("the read must refuse"),
        (error: unknown) => String((error as Error).message),
      );
    expect(message).toContain("Path is a directory: /tmp/folder.");
    expect(message).not.toContain("try read({encoding");
  });
});
