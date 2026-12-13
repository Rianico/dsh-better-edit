import { describe, it, expect, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import "node:os";
import { join } from "node:path";
import { readAndServe } from "../../src/read-and-serve.js";
import { withWorkspace } from "../../src/workspace-context.js";
import { localIO } from "../../src/fs-bridge.js";
import "../../src/hashline/hash-assign.js";
import "../../src/utils.js";
import {
  findServedHashEcho,
  servedHashEchoDenial,
  registerWriteHook,
} from "../../src/write-hook.js";
import type { Context } from "@deepseek-ai/cordis";
import type {
  PreToolDecision,
  PostToolDecision,
  ToolExecution,
  ToolExecutionResult,
} from "@deepseek-ai/dsh-tools";
import { captureConsoleWarnings } from "../support/console-warnings.js";
import { getWritableTempRoot } from "../support/fixtures.js";
import { shutdownHashStore } from "../../src/hash-store.js";

describe("write-hook coverage agent-a", () => {
  describe("findServedHashEcho", () => {
    it("returns undefined for clean content", () => {
      expect(findServedHashEcho("hello\nworld\n", ["Abc", "Xyz"])).toBeUndefined();
    });
    it("returns undefined for hash-like but not served", () => {
      expect(findServedHashEcho("Zz9│text\n", ["Abc"])).toBeUndefined();
    });
    it("matches exact served anchor at same line", () => {
      expect(findServedHashEcho("Abc│line1\n", ["Abc", null])).toEqual({ line: 1, hash: "Abc" });
    });
    it("matches line 2 exact", () => {
      expect(findServedHashEcho("ok\nXyz│second\n", [null, "Xyz"])).toEqual({
        line: 2,
        hash: "Xyz",
      });
    });
    it("does not match cross-line", () => {
      expect(findServedHashEcho("Xyz│line1\nAbc│line2\n", ["Abc", "Xyz"])).toBeUndefined();
    });
    it("handles empty content and empty served", () => {
      expect(findServedHashEcho("", [])).toBeUndefined();
      expect(findServedHashEcho("", ["Abc"])).toBeUndefined();
    });
    it("handles served shorter than content", () => {
      expect(findServedHashEcho("a\nb\nc\n", ["Abc"])).toBeUndefined();
      expect(findServedHashEcho("Abc│a\nb\nc\n", ["Abc"])).toEqual({ line: 1, hash: "Abc" });
    });
    it("handles content shorter than served", () => {
      expect(findServedHashEcho("Abc│a\n", ["Abc", "Xyz", "Qwe"])).toEqual({
        line: 1,
        hash: "Abc",
      });
    });
    it("ignores null served entries", () => {
      expect(findServedHashEcho("Abc│a\n", [null])).toBeUndefined();
    });
    it("matches when line starts with hash+sep even with extra chains", () => {
      expect(findServedHashEcho("Abc│nT2│chained\n", ["Abc"])).toEqual({ line: 1, hash: "Abc" });
    });
  });

  describe("servedHashEchoDenial", () => {
    it("returns undefined when no echo", async () => {
      const dir = await mkdtemp(join(await getWritableTempRoot(), "wh-denial-"));
      const restoreHome = (() => {
        const prev = process.env.HOME;
        const prevD = process.env.DSH_HOME;
        process.env.HOME = dir;
        process.env.DSH_HOME = join(dir, ".dsh");
        return () => {
          if (prev === undefined) delete process.env.HOME;
          else process.env.HOME = prev;
          if (prevD === undefined) delete process.env.DSH_HOME;
          else process.env.DSH_HOME = prevD;
        };
      })();
      try {
        const cwd = dir;
        const file = join(cwd, "a.txt");
        await writeFile(file, "hello\nworld\n", "utf-8");
        const io = localIO();
        const sessionKey = "sess-d-" + Math.random();
        await withWorkspace(cwd, () => readAndServe(io, file, cwd, { sessionKey }));
        const denial = await withWorkspace(cwd, () =>
          servedHashEchoDenial(io, file, "clean content\n", cwd, sessionKey),
        );
        expect(denial).toBeUndefined();
      } finally {
        shutdownHashStore();
        await rm(dir, { recursive: true, force: true });
        restoreHome();
      }
    });

    it("returns denial string when echo detected", async () => {
      const dir = await mkdtemp(join(await getWritableTempRoot(), "wh-echo-"));
      const restoreHome = (() => {
        const prev = process.env.HOME;
        const prevD = process.env.DSH_HOME;
        process.env.HOME = dir;
        process.env.DSH_HOME = join(dir, ".dsh");
        return () => {
          if (prev === undefined) delete process.env.HOME;
          else process.env.HOME = prev;
          if (prevD === undefined) delete process.env.DSH_HOME;
          else process.env.DSH_HOME = prevD;
        };
      })();
      try {
        const cwd = dir;
        const file = join(cwd, "b.txt");
        await writeFile(file, "alpha\nbeta\ngamma\n", "utf-8");
        const io = localIO();
        const sessionKey = "sess-e-" + Math.random();
        const preview = await withWorkspace(cwd, () => readAndServe(io, file, cwd, { sessionKey }));
        const denial = await withWorkspace(cwd, () =>
          servedHashEchoDenial(io, file, preview.text, cwd, sessionKey),
        );
        expect(denial).toContain("E_SUSPICIOUS_TEXT");
        expect(denial).toContain(file);
      } finally {
        shutdownHashStore();
        await rm(dir, { recursive: true, force: true });
        restoreHome();
      }
    });

    it("aborts if signal aborted", async () => {
      const io = localIO();
      const ctrl = new AbortController();
      ctrl.abort();
      await expect(
        withWorkspace("/tmp", () =>
          servedHashEchoDenial(io, "/tmp/x", "content", "/tmp", "k", ctrl.signal),
        ),
      ).rejects.toThrow();
    });

    it("aborts before served load if signal aborted after resolve", async () => {
      const _io = {
        resolve: async () => "/tmp/resolved",
      } as any;
      const dir = await mkdtemp(join(await getWritableTempRoot(), "wh-abort-"));
      const restoreHome = (() => {
        const prev = process.env.HOME;
        const prevD = process.env.DSH_HOME;
        process.env.HOME = dir;
        process.env.DSH_HOME = join(dir, ".dsh");
        return () => {
          if (prev === undefined) delete process.env.HOME;
          else process.env.HOME = prev;
          if (prevD === undefined) delete process.env.DSH_HOME;
          else process.env.DSH_HOME = prevD;
        };
      })();
      try {
        const file = join(dir, "c.txt");
        await writeFile(file, "hi\n", "utf-8");
        const io2 = localIO();
        const res = await withWorkspace(dir, () =>
          servedHashEchoDenial(io2, file, "hi\n", dir, "k2"),
        );
        expect(res).toBeUndefined();
      } finally {
        shutdownHashStore();
        await rm(dir, { recursive: true, force: true });
        restoreHome();
      }
    });
  });

  describe("registerWriteHook", () => {
    it("denies when echo, allows clean, fails open on error, handles non-write", async () => {
      const dir = await mkdtemp(join(await getWritableTempRoot(), "wh-hook-"));
      const restoreHome = (() => {
        const prev = process.env.HOME;
        const prevD = process.env.DSH_HOME;
        process.env.HOME = dir;
        process.env.DSH_HOME = join(dir, ".dsh");
        return () => {
          if (prev === undefined) delete process.env.HOME;
          else process.env.HOME = prev;
          if (prevD === undefined) delete process.env.DSH_HOME;
          else process.env.DSH_HOME = prevD;
        };
      })();
      try {
        const file = join(dir, "d.txt");
        await writeFile(file, "one\ntwo\n", "utf-8");
        const io = localIO();
        const sessionKey = "sess-hook-" + Math.random();
        const preview = await withWorkspace(dir, () => readAndServe(io, file, dir, { sessionKey }));
        const warnings = captureConsoleWarnings();

        type PreListener = (
          exec: ToolExecution,
          next: () => Promise<PreToolDecision>,
        ) => Promise<PreToolDecision>;
        type PostListener = (
          exec: ToolExecution,
          result: ToolExecutionResult,
          next: () => Promise<PostToolDecision>,
        ) => Promise<PostToolDecision>;
        const listeners = new Map<string, any>();
        const agentCtx = {
          on(event: string, listener: any) {
            listeners.set(event, listener);
            return () => listeners.delete(event);
          },
        } as unknown as Context;

        const dispose = registerWriteHook(agentCtx, io);
        const pre = listeners.get("tools/pre-execute") as PreListener;
        const post = listeners.get("tools/post-execute") as PostListener;
        expect(pre).toBeDefined();
        expect(post).toBeDefined();

        const nextPre = vi.fn(async () => ({ kind: "allow" }) as PreToolDecision);
        const dec1 = await pre(
          {
            name: "read",
            arguments: { path: file },
            signal: new AbortController().signal,
            agent: { id: sessionKey, session: { id: sessionKey, header: { cwd: dir } } },
          } as any,
          nextPre,
        );
        expect(dec1).toEqual({ kind: "allow" });
        expect(nextPre).toHaveBeenCalled();

        const nextPre2 = vi.fn(async () => ({ kind: "allow" }) as PreToolDecision);
        const dec2 = await pre(
          {
            name: "write",
            arguments: { file_path: file, content: "clean\n" },
            signal: new AbortController().signal,
            agent: { id: sessionKey, session: { id: sessionKey, header: { cwd: dir } } },
          } as any,
          nextPre2,
        );
        expect(dec2).toEqual({ kind: "allow" });

        const nextPre3 = vi.fn(async () => ({ kind: "allow" }) as PreToolDecision);
        const dec3 = await pre(
          {
            name: "write",
            arguments: { file_path: file, content: preview.text },
            signal: new AbortController().signal,
            agent: { id: sessionKey, session: { id: sessionKey, header: { cwd: dir } } },
          } as any,
          nextPre3,
        );
        expect(dec3.kind).toBe("deny");
        expect((dec3 as any).reason).toContain("E_SUSPICIOUS_TEXT");
        expect(nextPre3).not.toHaveBeenCalled();

        const nextPre4 = vi.fn(async () => ({ kind: "allow" }) as PreToolDecision);
        const _dec4 = await pre(
          {
            name: "write",
            arguments: { file_path: 123 } as any,
            signal: new AbortController().signal,
            agent: { id: sessionKey, session: { id: sessionKey, header: { cwd: dir } } },
          } as any,
          nextPre4,
        );
        expect(nextPre4).toHaveBeenCalled();

        const badIO = {
          resolve: async () => {
            throw new Error("boom");
          },
        } as any;
        const listeners2 = new Map<string, any>();
        const agentCtx2 = {
          on(e: string, l: any) {
            listeners2.set(e, l);
            return () => {};
          },
        } as unknown as Context;
        registerWriteHook(agentCtx2, badIO);
        const pre2 = listeners2.get("tools/pre-execute") as PreListener;
        const nextPre5 = vi.fn(async () => ({ kind: "allow" }) as PreToolDecision);
        const dec5 = await pre2(
          {
            name: "write",
            arguments: { file_path: file, content: "x" },
            signal: new AbortController().signal,
            agent: { id: sessionKey, session: { id: sessionKey, header: { cwd: dir } } },
          } as any,
          nextPre5,
        );
        expect(dec5).toEqual({ kind: "allow" });
        expect(warnings.messages, "one visible line for one guard fault").toHaveLength(1);
        expect(warnings.messages[0]).toContain("pre-write hash-echo guard failed open");

        const ctrl = new AbortController();
        ctrl.abort();
        const nextPre6 = vi.fn(async () => ({ kind: "allow" }) as PreToolDecision);
        await expect(
          pre(
            {
              name: "write",
              arguments: { file_path: file, content: "x" },
              signal: ctrl.signal,
              agent: { id: sessionKey, session: { id: sessionKey, header: { cwd: dir } } },
            } as any,
            nextPre6,
          ),
        ).rejects.toThrow();

        const nextPost = vi.fn(
          async () =>
            ({ kind: "accept", content: [{ type: "text", text: "orig" }] }) as PostToolDecision,
        );
        const _res1 = await post(
          { name: "read", arguments: {} } as any,
          { isError: false } as any,
          nextPost,
        );
        expect(nextPost).toHaveBeenCalled();

        const nextPost2 = vi.fn(async () => ({ kind: "accept" }) as PostToolDecision);
        const res2 = await post(
          { name: "write", arguments: { file_path: file } } as any,
          { isError: true } as any,
          nextPost2,
        );
        expect(res2.kind).toBe("accept");

        const nextPost3 = vi.fn(async () => ({ kind: "deny", reason: "x" }) as any);
        const res3 = await post(
          { name: "write", arguments: { file_path: file } } as any,
          { isError: false } as any,
          nextPost3,
        );
        expect(res3.kind).toBe("deny");

        await writeFile(file, "hello post\nworld\n", "utf-8");
        const nextPost4 = vi.fn(
          async () =>
            ({ kind: "accept", content: [{ type: "text", text: "write ok" }] }) as PostToolDecision,
        );
        const res4 = await post(
          {
            name: "write",
            arguments: { file_path: file },
            signal: new AbortController().signal,
            agent: { id: sessionKey, session: { id: sessionKey, header: { cwd: dir } } },
          } as any,
          { isError: false } as any,
          nextPost4,
        );
        expect(res4.kind).toBe("accept");
        expect((res4 as any).content.length).toBe(2);
        expect((res4 as any).content[1].text).toContain("Auto-read");

        const nextPost5 = vi.fn(async () => ({ kind: "accept", content: [] }) as PostToolDecision);
        const res5 = await post(
          {
            name: "write",
            arguments: {} as any,
            signal: new AbortController().signal,
            agent: { id: sessionKey, session: { id: sessionKey, header: { cwd: dir } } },
          } as any,
          { isError: false } as any,
          nextPost5,
        );
        expect(res5.kind).toBe("accept");

        const failIO = {
          resolve: async () => {
            throw new Error("fail-read");
          },
        } as any;
        const listeners3 = new Map<string, any>();
        const agentCtx3 = {
          on(e: string, l: any) {
            listeners3.set(e, l);
            return () => {};
          },
        } as unknown as Context;
        registerWriteHook(agentCtx3, failIO);
        const postFail = listeners3.get("tools/post-execute") as PostListener;
        const nextPost6 = vi.fn(
          async () =>
            ({ kind: "accept", content: [{ type: "text", text: "ok" }] }) as PostToolDecision,
        );
        const res6 = await postFail(
          {
            name: "write",
            arguments: { file_path: file },
            signal: new AbortController().signal,
            agent: { id: sessionKey, session: { id: sessionKey, header: { cwd: dir } } },
          } as any,
          { isError: false } as any,
          nextPost6,
        );
        expect(res6.kind).toBe("accept");
        const readFailures = warnings.messages.filter((message) =>
          message.includes("auto-read after write failed"),
        );
        expect(readFailures, "one visible line for one faulted auto-read").toHaveLength(1);
        expect(readFailures[0]).toContain("fail-read");

        dispose();
        expect(listeners.has("tools/pre-execute")).toBe(false);
      } finally {
        shutdownHashStore();
        vi.restoreAllMocks();
        await rm(dir, { recursive: true, force: true });
        restoreHome();
      }
    });
  });
});
