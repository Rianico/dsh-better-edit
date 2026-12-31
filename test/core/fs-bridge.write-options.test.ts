import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "@deepseek-ai/cordis";
import type { ToolExecution } from "@deepseek-ai/dsh-tools";
import { clearEncodingState, ctxFsIO, type FileIO } from "../../src/fs-bridge.js";

const MODERN_VALIDATION_MESSAGE =
  "set createMode to an integer from 0o000 through 0o777 and put the write guard in options.expected";

beforeEach(() => {
  clearEncodingState();
});

function makeModernFs() {
  const writeText = vi.fn(async (...args: unknown[]) => {
    const target = args[0] as { displayPath: string };
    const options = args[2];
    if (
      typeof options !== "object" ||
      options === null ||
      !("createMode" in options) ||
      typeof (options as { createMode?: unknown }).createMode !== "number"
    ) {
      throw Object.assign(
        new Error(`cannot write "${target.displayPath}": ${MODERN_VALIDATION_MESSAGE}`),
        { code: "FS_INVALID_ARGUMENT" },
      );
    }
    return { version: "v2", operation: "update", before: "", after: "" };
  });
  const fs = {
    resolve: vi.fn(async () => ({ targetKey: "tk-1", displayPath: "/abs/file.txt" })),
    processPath: vi.fn(() => "/abs/file.txt"),
    readText: vi.fn(async () => ""),
    readBytes: vi.fn(async () => new Uint8Array()),
    stat: vi.fn(async () => ({ version: "v1" })),
    writeText,
  };
  return { fs, writeText };
}

function makeLegacyFs() {
  const writeText = vi.fn(async (...args: unknown[]) => {
    void args;
    return {
      version: "v2",
      operation: "update",
      before: "",
      after: "",
    };
  });
  const fs = {
    resolve: vi.fn(async () => ({ targetKey: "tk-1", displayPath: "/abs/file.txt" })),
    processPath: vi.fn(() => "/abs/file.txt"),
    readText: vi.fn(async () => ""),
    readBytes: vi.fn(async () => new Uint8Array()),
    stat: vi.fn(async () => ({ version: "v1" })),
    writeText,
  };
  return { fs, writeText };
}

function makeCtx(intent: unknown) {
  const events: Array<{ name: string; args: unknown[] }> = [];
  const ctx = {
    waterfall: vi.fn(async () => intent),
    emit: vi.fn((name: string, ...args: unknown[]) => {
      events.push({ name, args });
    }),
  };
  return { ctx: ctx as unknown as Context, events };
}

const exec = { agent: { session: { id: "sess-1" } } } as ToolExecution;

describe("ctxFsIO writeText host contracts", () => {
  it("retries with FsWriteOptions after a dsh 0.4.1 createMode refusal and keeps the intent guard", async () => {
    const { fs, writeText } = makeModernFs();
    const { ctx, events } = makeCtx({ kind: "replaceIfVersion", version: "v1" });
    const io: FileIO = ctxFsIO(fs as never, ctx);

    await io.writeText("/abs/file.txt", "content", undefined, exec);

    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText.mock.calls[0]![2]).toEqual({ kind: "replaceIfVersion", version: "v1" });
    expect(writeText.mock.calls[1]![2]).toEqual({
      createMode: 0o644,
      expected: { kind: "replaceIfVersion", version: "v1" },
    });
    expect(writeText.mock.calls[1]![3]).toBeUndefined();
    expect(writeText.mock.calls[1]![4]).toBeUndefined();
    const observed = events.find((event) => event.name === "fs/observed");
    expect(observed?.args[1]).toEqual({ kind: "present", version: "v2" });
  });

  it("carries the createIfAbsent guard into options.expected on a dsh 0.4.1 host", async () => {
    const { fs, writeText } = makeModernFs();
    const { ctx } = makeCtx(undefined);
    const io: FileIO = ctxFsIO(fs as never, ctx);

    await io.writeText("/abs/file.txt", "content", undefined, exec, undefined, {
      createIfAbsent: true,
    });

    expect(writeText.mock.calls.at(-1)![2]).toEqual({
      createMode: 0o644,
      expected: { kind: "createIfAbsent" },
    });
  });

  it("omits expected for an unconditional write on a dsh 0.4.1 host", async () => {
    const { fs, writeText } = makeModernFs();
    const { ctx } = makeCtx(undefined);
    const io: FileIO = ctxFsIO(fs as never, ctx);

    await io.writeText("/abs/file.txt", "content");

    const accepted = writeText.mock.calls.at(-1)![2] as Record<string, unknown>;
    expect(accepted).toEqual({ createMode: 0o644 });
    expect(Object.keys(accepted)).toEqual(["createMode"]);
  });

  it("remembers the dsh 0.4.1 contract after the first refusal", async () => {
    const { fs, writeText } = makeModernFs();
    const { ctx } = makeCtx(undefined);
    const io: FileIO = ctxFsIO(fs as never, ctx);

    await io.writeText("/abs/file.txt", "one");
    await io.writeText("/abs/file.txt", "two");

    expect(writeText).toHaveBeenCalledTimes(3);
    expect(writeText.mock.calls[0]![2]).toBeUndefined();
    expect(writeText.mock.calls[1]![2]).toEqual({ createMode: 0o644 });
    expect(writeText.mock.calls[2]![2]).toEqual({ createMode: 0o644 });
  });

  it("keeps the bare intent third argument for a pre-0.4.1 host", async () => {
    const { fs, writeText } = makeLegacyFs();
    const { ctx } = makeCtx({ kind: "replaceIfVersion", version: "v1" });
    const io: FileIO = ctxFsIO(fs as never, ctx);

    await io.writeText("/abs/file.txt", "one");
    await io.writeText("/abs/file.txt", "two");

    expect(writeText).toHaveBeenCalledTimes(2);
    for (const call of writeText.mock.calls) {
      expect(call[2]).toEqual({ kind: "replaceIfVersion", version: "v1" });
    }
  });

  it("does not retry an unrelated FS_INVALID_ARGUMENT", async () => {
    const refusal = Object.assign(new Error("cannot write: unrelated refusal"), {
      code: "FS_INVALID_ARGUMENT",
    });
    const { fs, writeText } = makeLegacyFs();
    writeText.mockRejectedValueOnce(refusal);
    const { ctx } = makeCtx(undefined);
    const io: FileIO = ctxFsIO(fs as never, ctx);

    await expect(io.writeText("/abs/file.txt", "content")).rejects.toBe(refusal);
    expect(writeText).toHaveBeenCalledTimes(1);
  });
});
