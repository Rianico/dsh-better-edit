import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import { DomainError } from "../../src/domain-errors.js";
import { initHasher } from "../../src/hashline/index.js";
import { PRESENTATION_META_VERSION, narrowEditPresentation } from "../../src/presentation-meta.js";
import { buildEditTool } from "../../src/tool-edit.js";
import { loadHashStore } from "../../src/hash-store.js";
import { localIO, type FileIO } from "../../src/fs-bridge.js";
import {
  getText,
  makeExec,
  makeTestSandbox,
  servedDiffBlocks,
  setupIntegrationTest,
  setupIntegrationTestForSession,
  withTempFile,
} from "../support/fixtures.js";

beforeAll(async () => {
  await initHasher();
});

function rowAnchors(text: string): string[] {
  return text
    .split("\n")
    .filter((line) => line.includes("│"))
    .map((line) => line.split("│")[0]!);
}

async function anchorsOf(
  harness: ReturnType<typeof setupIntegrationTest>,
  name: string,
): Promise<string[]> {
  const text = getText(await harness.readTool.execute("read", { path: name }));
  return rowAnchors(text);
}

function recordingIO(calls: string[]): FileIO {
  const base = localIO();
  return {
    ...base,
    async writeText(absolutePath, content, signal, exec, sandboxPolicy, guard, options) {
      calls.push(absolutePath);
      return base.writeText(absolutePath, content, signal, exec, sandboxPolicy, guard, options);
    },
  };
}

describe("text_ref foreign source — copy and cut (E3, #263)", () => {
  it("copies a foreign span byte-exact and touches only the target", async () => {
    await withTempFile("copy-target.txt", "a\nb\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "copy-source.txt");
      await writeFile(sourcePath, "x\ny\n", "utf-8");
      const harness = setupIntegrationTest(cwd);
      const target = await anchorsOf(harness, "copy-target.txt");
      const foreign = await anchorsOf(harness, "copy-source.txt");
      await harness.editTool.execute("copy", {
        file: "copy-target.txt",
        edits: [
          {
            anchor_from: target[1]!,
            anchor_to: target[1]!,
            text_ref: {
              anchor_from: foreign[0]!,
              anchor_to: foreign[1]!,
              file: "copy-source.txt",
              mode: "copy",
            },
          },
        ],
      });
      expect(await readFile(path, "utf-8")).toBe("a\nx\ny\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("x\ny\n");
      const store = await loadHashStore(cwd);
      expect(store.getFileUndo(sourcePath, "test-session")).toBeUndefined();
      const targetUndo = store.getFileUndo(path, "test-session");
      expect(targetUndo).toBeDefined();
      expect(targetUndo?.transactionId).toBeUndefined();
      expect(store.listCutIntents()).toEqual([]);
    });
  });

  it("normalises a foreign copy to the target ending in both directions", async () => {
    await withTempFile("eol-target.txt", "a\nb\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "eol-source.txt");
      await writeFile(sourcePath, "x\r\ny\r\n", "utf-8");
      const harness = setupIntegrationTest(cwd);
      const target = await anchorsOf(harness, "eol-target.txt");
      const foreign = await anchorsOf(harness, "eol-source.txt");
      await harness.editTool.execute("copy", {
        file: "eol-target.txt",
        edits: [
          {
            anchor_from: target[1]!,
            anchor_to: target[1]!,
            text_ref: {
              anchor_from: foreign[0]!,
              anchor_to: foreign[1]!,
              file: "eol-source.txt",
              mode: "copy",
            },
          },
        ],
      });
      expect(await readFile(path, "utf-8")).toBe("a\nx\ny\n");
    });
    await withTempFile("eol-target-crlf.txt", "a\r\nb\r\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "eol-source-lf.txt");
      await writeFile(sourcePath, "x\ny\n", "utf-8");
      const harness = setupIntegrationTest(cwd);
      const target = await anchorsOf(harness, "eol-target-crlf.txt");
      const foreign = await anchorsOf(harness, "eol-source-lf.txt");
      await harness.editTool.execute("copy", {
        file: "eol-target-crlf.txt",
        edits: [
          {
            anchor_from: target[1]!,
            anchor_to: target[1]!,
            text_ref: {
              anchor_from: foreign[0]!,
              anchor_to: foreign[1]!,
              file: "eol-source-lf.txt",
              mode: "copy",
            },
          },
        ],
      });
      expect(await readFile(path)).toEqual(Buffer.from("a\r\nx\r\ny\r\n", "utf-8"));
    });
  });

  it("cuts a foreign span: target gains, source retires, one shared transaction", async () => {
    await withTempFile("cut-target.txt", "a\nb\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "cut-source.txt");
      await writeFile(sourcePath, "x\ny\nz\n", "utf-8");
      const harness = setupIntegrationTest(cwd);
      const target = await anchorsOf(harness, "cut-target.txt");
      const foreign = await anchorsOf(harness, "cut-source.txt");
      await harness.editTool.execute("cut", {
        file: "cut-target.txt",
        edits: [
          {
            anchor_from: target[1]!,
            anchor_to: target[1]!,
            text_ref: {
              anchor_from: foreign[0]!,
              anchor_to: foreign[1]!,
              file: "cut-source.txt",
              mode: "cut",
            },
          },
        ],
      });
      expect(await readFile(path, "utf-8")).toBe("a\nx\ny\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("z\n");
      const store = await loadHashStore(cwd);
      const targetUndo = store.getFileUndo(path, "test-session");
      const sourceUndo = store.getFileUndo(sourcePath, "test-session");
      expect(targetUndo?.transactionId).toBeDefined();
      expect(sourceUndo?.transactionId).toBe(targetUndo?.transactionId);
      expect(store.listCutIntents()).toEqual([]);
    });
  });

  it("renames the target before retiring the source", async () => {
    await withTempFile("order-target.txt", "a\nb\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "order-source.txt");
      await writeFile(sourcePath, "x\ny\n", "utf-8");
      const calls: string[] = [];
      const harness = setupIntegrationTest(cwd, recordingIO(calls));
      const target = await anchorsOf(harness, "order-target.txt");
      const foreign = await anchorsOf(harness, "order-source.txt");
      await harness.editTool.execute("cut", {
        file: "order-target.txt",
        edits: [
          {
            anchor_from: target[1]!,
            anchor_to: target[1]!,
            text_ref: {
              anchor_from: foreign[0]!,
              anchor_to: foreign[0]!,
              file: "order-source.txt",
              mode: "cut",
            },
          },
        ],
      });
      expect(calls).toEqual([path, sourcePath]);
      expect(await readFile(path, "utf-8")).toBe("a\nx\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("y\n");
    });
  });

  it("holds the intent and both member rows before the first rename", async () => {
    await withTempFile("intent-target.txt", "a\nb\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "intent-source.txt");
      await writeFile(sourcePath, "x\ny\n", "utf-8");
      const seen: {
        intents: { txnId: string; targetPath: string }[];
        txns: (string | null | undefined)[];
      }[] = [];
      const base = localIO();
      const spying: FileIO = {
        ...base,
        async writeText(absolutePath, content, signal, exec, sandboxPolicy, guard, options) {
          if (seen.length === 0) {
            const store = await loadHashStore(cwd);
            seen.push({
              intents: store.listCutIntents(),
              txns: [
                store.getFileUndo(path, "test-session")?.transactionId,
                store.getFileUndo(sourcePath, "test-session")?.transactionId,
              ],
            });
          }
          return base.writeText(absolutePath, content, signal, exec, sandboxPolicy, guard, options);
        },
      };
      const harness = setupIntegrationTest(cwd, spying);
      const target = await anchorsOf(harness, "intent-target.txt");
      const foreign = await anchorsOf(harness, "intent-source.txt");
      await harness.editTool.execute("cut", {
        file: "intent-target.txt",
        edits: [
          {
            anchor_from: target[1]!,
            anchor_to: target[1]!,
            text_ref: {
              anchor_from: foreign[0]!,
              anchor_to: foreign[0]!,
              file: "intent-source.txt",
              mode: "cut",
            },
          },
        ],
      });
      expect(seen).toHaveLength(1);
      const first = seen[0]!;
      expect(first.intents).toHaveLength(1);
      expect(first.intents[0]!.targetPath).toBe(path);
      expect(first.txns[0]).toBeDefined();
      expect(first.txns[1]).toBe(first.txns[0]);
      expect(first.intents[0]!.txnId).toBe(first.txns[0]);
      const store = await loadHashStore(cwd);
      expect(store.listCutIntents()).toEqual([]);
    });
  });

  it("a crash between the renames reports failure and leaves duplication, never loss", async () => {
    await withTempFile("crash-target.txt", "a\nb\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "crash-source.txt");
      await writeFile(sourcePath, "x\ny\n", "utf-8");
      const base = localIO();
      const crashing: FileIO = {
        ...base,
        async writeText(absolutePath, content, signal, exec, sandboxPolicy, guard, options) {
          if (absolutePath === sourcePath) throw new Error("simulated crash between renames");
          return base.writeText(absolutePath, content, signal, exec, sandboxPolicy, guard, options);
        },
      };
      const harness = setupIntegrationTest(cwd, crashing);
      const target = await anchorsOf(harness, "crash-target.txt");
      const foreign = await anchorsOf(harness, "crash-source.txt");
      let message = "";
      try {
        await harness.editTool.execute("cut", {
          file: "crash-target.txt",
          edits: [
            {
              anchor_from: target[1]!,
              anchor_to: target[1]!,
              text_ref: {
                anchor_from: foreign[0]!,
                anchor_to: foreign[0]!,
                file: "crash-source.txt",
                mode: "cut",
              },
            },
          ],
        });
        expect.unreachable("a half-applied cut must never report success");
      } catch (error) {
        message = String((error as Error).message);
      }
      expect(message).not.toBe("");
      expect(await readFile(path, "utf-8")).toBe("a\nx\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("x\ny\n");
      const store = await loadHashStore(cwd);
      const intents = store.listCutIntents();
      expect(intents).toHaveLength(1);
      const targetUndo = store.getFileUndo(path, "test-session");
      const sourceUndo = store.getFileUndo(sourcePath, "test-session");
      expect(targetUndo?.transactionId).toBe(intents[0]!.txnId);
      expect(sourceUndo?.transactionId).toBe(intents[0]!.txnId);
    });
  });

  it("cuts nothing on dry_run: no bytes, no undo, no intent", async () => {
    await withTempFile("dry-target.txt", "a\nb\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "dry-source.txt");
      await writeFile(sourcePath, "x\ny\n", "utf-8");
      const harness = setupIntegrationTest(cwd);
      const target = await anchorsOf(harness, "dry-target.txt");
      const foreign = await anchorsOf(harness, "dry-source.txt");
      await harness.editTool.execute("dry", {
        file: "dry-target.txt",
        dry_run: true,
        edits: [
          {
            anchor_from: target[1]!,
            anchor_to: target[1]!,
            text_ref: {
              anchor_from: foreign[0]!,
              anchor_to: foreign[0]!,
              file: "dry-source.txt",
              mode: "cut",
            },
          },
        ],
      });
      expect(await readFile(path, "utf-8")).toBe("a\nb\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("x\ny\n");
      const store = await loadHashStore(cwd);
      expect(store.getFileUndo(path, "test-session")).toBeUndefined();
      expect(store.getFileUndo(sourcePath, "test-session")).toBeUndefined();
      expect(store.listCutIntents()).toEqual([]);
    });
  });

  it("renders one diff hunk per touched file with the version unchanged", async () => {
    await withTempFile("card-target.txt", "a\nb\n", async ({ cwd }) => {
      const sourcePath = join(cwd, "card-source.txt");
      await writeFile(sourcePath, "x\ny\n", "utf-8");
      const harness = setupIntegrationTest(cwd);
      const target = await anchorsOf(harness, "card-target.txt");
      const foreign = await anchorsOf(harness, "card-source.txt");
      const io = localIO();
      const edit = buildEditTool(io, makeTestSandbox()) as unknown as {
        execute(args: unknown, exec: unknown): Promise<{ text: string; presentation: unknown }>;
        output: { presentationMeta(args: unknown, value: unknown): unknown };
      };
      const execFor = makeExec(cwd, "test-session");
      const args = {
        file: "card-target.txt",
        edits: [
          {
            anchor_from: target[1]!,
            anchor_to: target[1]!,
            text_ref: {
              anchor_from: foreign[0]!,
              anchor_to: foreign[0]!,
              file: "card-source.txt",
              mode: "cut",
            },
          },
        ],
      };
      const value = await edit.execute(args, execFor(args));
      const projected = edit.output.presentationMeta(args, value);
      const blocks = servedDiffBlocks(value.text);
      expect(blocks.map((block) => block.path)).toEqual(["card-target.txt", "card-source.txt"]);
      expect(narrowEditPresentation(projected)).toEqual({
        diffs: [
          {
            path: "card-target.txt",
            absolutePath: expect.stringMatching(/\/card-target\.txt$/),
            oldText: "a\nb\n",
            newText: "a\nx\n",
            rows: blocks[0]!.rows,
            added: 1,
            removed: 1,
          },
          {
            path: "card-source.txt",
            absolutePath: expect.stringMatching(/\/card-source\.txt$/),
            oldText: "x\ny\n",
            newText: "y\n",
            rows: blocks[1]!.rows,
            added: 0,
            removed: 1,
          },
        ],
        presentationMeta: {
          version: PRESENTATION_META_VERSION,
          kind: "diff",
          dryRun: false,
          warnings: { count: 0, codes: [] },
        },
      });
    });
  });
});

describe("text_ref foreign source — refusals keep error.code (E3, #263)", () => {
  it("refuses E_UNKNOWN_ANCHOR when the source was never served in this session", async () => {
    await withTempFile("refuse-target.txt", "a\nb\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "refuse-source.txt");
      await writeFile(sourcePath, "x\ny\n", "utf-8");
      const foreign = await anchorsOf(
        setupIntegrationTestForSession(cwd, "other-session"),
        "refuse-source.txt",
      );
      const harness = setupIntegrationTest(cwd);
      const target = await anchorsOf(harness, "refuse-target.txt");
      let code: unknown;
      try {
        await harness.editTool.execute("copy", {
          file: "refuse-target.txt",
          edits: [
            {
              anchor_from: target[1]!,
              anchor_to: target[1]!,
              text_ref: {
                anchor_from: foreign[0]!,
                anchor_to: foreign[0]!,
                file: "refuse-source.txt",
                mode: "copy",
              },
            },
          ],
        });
        expect.unreachable();
      } catch (error) {
        code = (error as DomainError).code;
      }
      expect(code).toBe("E_UNKNOWN_ANCHOR");
      expect(await readFile(path, "utf-8")).toBe("a\nb\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("x\ny\n");
      const store = await loadHashStore(cwd);
      expect(store.listCutIntents()).toEqual([]);
    });
  });

  it("refuses E_STALE_ANCHOR when the source anchors went stale", async () => {
    await withTempFile("stale-src-target.txt", "a\nb\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "stale-src-source.txt");
      await writeFile(sourcePath, "x\ny\n", "utf-8");
      const harness = setupIntegrationTest(cwd);
      const target = await anchorsOf(harness, "stale-src-target.txt");
      const foreign = await anchorsOf(harness, "stale-src-source.txt");
      await writeFile(sourcePath, "x\nCHANGED\n", "utf-8");
      let code: unknown;
      try {
        await harness.editTool.execute("copy", {
          file: "stale-src-target.txt",
          edits: [
            {
              anchor_from: target[1]!,
              anchor_to: target[1]!,
              text_ref: {
                anchor_from: foreign[0]!,
                anchor_to: foreign[1]!,
                file: "stale-src-source.txt",
                mode: "copy",
              },
            },
          ],
        });
        expect.unreachable();
      } catch (error) {
        code = (error as DomainError).code;
      }
      expect(code).toBe("E_STALE_ANCHOR");
      expect(await readFile(path, "utf-8")).toBe("a\nb\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("x\nCHANGED\n");
      const store = await loadHashStore(cwd);
      expect(store.listCutIntents()).toEqual([]);
    });
  });

  it("refuses E_STALE_ANCHOR when the target moved under a foreign copy", async () => {
    await withTempFile("stale-tgt.txt", "a\nb\nc\nd\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "stale-tgt-source.txt");
      await writeFile(sourcePath, "x\ny\n", "utf-8");
      const harness = setupIntegrationTest(cwd);
      const target = await anchorsOf(harness, "stale-tgt.txt");
      const foreign = await anchorsOf(harness, "stale-tgt-source.txt");
      await writeFile(path, "a\nb\nc\nzzz\n", "utf-8");
      let code: unknown;
      try {
        await harness.editTool.execute("copy", {
          file: "stale-tgt.txt",
          edits: [
            {
              anchor_from: target[2]!,
              anchor_to: target[3]!,
              text_ref: {
                anchor_from: foreign[0]!,
                anchor_to: foreign[0]!,
                file: "stale-tgt-source.txt",
                mode: "copy",
              },
            },
          ],
        });
        expect.unreachable();
      } catch (error) {
        code = (error as DomainError).code;
      }
      expect(code).toBe("E_STALE_ANCHOR");
      expect(await readFile(path, "utf-8")).toBe("a\nb\nc\nzzz\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("x\ny\n");
    });
  });

  it("refuses with error.code when the anchors belong to another session", async () => {
    await withTempFile("leased-target.txt", "a\nb\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "leased-source.txt");
      await writeFile(sourcePath, "x\ny\n", "utf-8");
      const served = setupIntegrationTestForSession(cwd, "session-a");
      const target = await anchorsOf(served, "leased-target.txt");
      const foreign = await anchorsOf(served, "leased-source.txt");
      const harness = setupIntegrationTestForSession(cwd, "session-b");
      let code: unknown;
      try {
        await harness.editTool.execute("copy", {
          file: "leased-target.txt",
          edits: [
            {
              anchor_from: target[1]!,
              anchor_to: target[1]!,
              text_ref: {
                anchor_from: foreign[0]!,
                anchor_to: foreign[0]!,
                file: "leased-source.txt",
                mode: "copy",
              },
            },
          ],
        });
        expect.unreachable();
      } catch (error) {
        code = (error as DomainError).code;
      }
      expect(code).toBe("E_UNKNOWN_ANCHOR");
      expect(await readFile(path, "utf-8")).toBe("a\nb\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("x\ny\n");
    });
  });

  it("fails with error.code and writes nothing when the named source file does not exist", async () => {
    await withTempFile("missing-target.txt", "a\nb\n", async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const target = await anchorsOf(harness, "missing-target.txt");
      let code: unknown;
      let message = "";
      try {
        await harness.editTool.execute("copy", {
          file: "missing-target.txt",
          edits: [
            {
              anchor_from: target[1]!,
              anchor_to: target[1]!,
              text_ref: {
                anchor_from: target[0]!,
                anchor_to: target[0]!,
                file: "nope-missing.txt",
                mode: "copy",
              },
            },
          ],
        });
        expect.unreachable();
      } catch (error) {
        code = (error as { code?: unknown }).code;
        message = error instanceof Error ? error.message : String(error);
      }
      expect(code).toBe("E_NOT_FOUND");
      expect(message).toContain("[TO MODEL]");
      expect(message).toContain("nope-missing.txt");
      expect(await readFile(path, "utf-8")).toBe("a\nb\n");
    });
  });
});
