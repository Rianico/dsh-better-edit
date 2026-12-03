import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import { initHasher } from "../../src/hashline/index.js";
import { commitCutTransaction } from "../../src/mutation.js";
import { loadHashStore } from "../../src/hash-store.js";
import { localIO, type FileIO } from "../../src/fs-bridge.js";
import { saveUndo } from "../../src/undo-edit.js";
import { withWorkspace } from "../../src/workspace-context.js";
import {
  getText,
  makeExec,
  makeTestSandbox,
  setupIntegrationTest,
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

async function saveCutRows(args: {
  cwd: string;
  targetPath: string;
  sourcePath: string;
  txn: string;
  targetPre: string;
  targetPost: string;
  sourcePre: string;
  sourcePost: string;
}): Promise<void> {
  await withWorkspace(args.cwd, async () => {
    await saveUndo(
      args.targetPath,
      {
        content: args.targetPre,
        bom: "",
        originalEnding: "\n",
        hashes: [],
        resultContent: args.targetPost,
        effectiveEnding: "\n",
        preImageMixed: false,
        transactionId: args.txn,
      },
      "test-session",
    );
    await saveUndo(
      args.sourcePath,
      {
        content: args.sourcePre,
        bom: "",
        originalEnding: "\n",
        hashes: [],
        resultContent: args.sourcePost,
        effectiveEnding: "\n",
        preImageMixed: false,
        transactionId: args.txn,
      },
      "test-session",
    );
  });
}

describe("text_ref foreign cut — repair on the next live apply (E3, #263)", () => {
  it("converges the crash window: target landed, source not yet retired, intent open", async () => {
    await withTempFile("repair-target.txt", "a\nb\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "repair-source.txt");
      await writeFile(sourcePath, "x\ny\n", "utf-8");
      const otherPath = join(cwd, "repair-other.txt");
      await writeFile(otherPath, "p\nq\n", "utf-8");
      const harness = setupIntegrationTest(cwd);
      const exec = makeExec(cwd)("repair");
      const sandbox = makeTestSandbox();
      let message = "";
      await withWorkspace(cwd, async () => {
        try {
          await commitCutTransaction({
            io: localIO(),
            files: [
              {
                absolutePath: path,
                displayPath: "repair-target.txt",
                originalNormalized: "a\nb\n",
                bom: "",
                originalEnding: "\n",
                effectiveEnding: "\n",
                preImageMixed: false,
                originalHashes: [],
                result: "a\nx\n",
              },
              {
                absolutePath: sourcePath,
                displayPath: "repair-source.txt",
                originalNormalized: "x\ny\n",
                bom: "",
                originalEnding: "\n",
                effectiveEnding: "\n",
                preImageMixed: false,
                originalHashes: [],
                result: "y\n",
              },
            ],
            exec,
            sandbox,
            sandboxPolicy: undefined,
            sessionKey: "test-session",
            intentTargetPath: path,
            undoUnavailableMessage: (displayPath) => `no undo for ${displayPath}`,
            hooks: {
              onCutBetweenWrites: async () => {
                throw new Error("simulated crash in the window");
              },
            },
          });
          expect.unreachable("a crash between the renames must fail the commit");
        } catch (error) {
          message = String((error as Error).message);
        }
      });
      expect(message).toContain("simulated crash in the window");
      expect(await readFile(path, "utf-8")).toBe("a\nx\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("x\ny\n");
      const store = await loadHashStore(cwd);
      const intents = store.listCutIntents();
      expect(intents).toHaveLength(1);
      expect(intents[0]!.targetPath).toBe(path);
      expect(store.getFileUndo(path, "test-session")?.transactionId).toBe(intents[0]!.txnId);
      expect(store.getFileUndo(sourcePath, "test-session")?.transactionId).toBe(intents[0]!.txnId);
      const other = await anchorsOf(harness, "repair-other.txt");
      await harness.editTool.execute("converge", {
        file: "repair-other.txt",
        edits: [[other[0]!, other[0]!, "P"]],
      });
      expect(await readFile(otherPath, "utf-8")).toBe("P\nq\n");
      expect(await readFile(path, "utf-8")).toBe("a\nx\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("y\n");
      expect(store.listCutIntents()).toEqual([]);
      expect(store.getFileUndo(path, "test-session")?.transactionId).toBe(intents[0]!.txnId);
      expect(store.getFileUndo(sourcePath, "test-session")?.transactionId).toBe(intents[0]!.txnId);
      const second = await anchorsOf(harness, "repair-other.txt");
      await harness.editTool.execute("converge-again", {
        file: "repair-other.txt",
        edits: [[second[1]!, second[1]!, "Q"]],
      });
      expect(await readFile(otherPath, "utf-8")).toBe("P\nQ\n");
      expect(await readFile(path, "utf-8")).toBe("a\nx\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("y\n");
      expect(store.listCutIntents()).toEqual([]);
    });
  });

  it("drops a stale intent whose transaction already landed and writes no member bytes", async () => {
    await withTempFile("stale-target.txt", "a\nx\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "stale-source.txt");
      await writeFile(sourcePath, "y\n", "utf-8");
      const otherPath = join(cwd, "stale-other.txt");
      await writeFile(otherPath, "p\nq\n", "utf-8");
      const txn = "stale-txn-1";
      await saveCutRows({
        cwd,
        targetPath: path,
        sourcePath,
        txn,
        targetPre: "a\nb\n",
        targetPost: "a\nx\n",
        sourcePre: "x\ny\n",
        sourcePost: "y\n",
      });
      const store = await loadHashStore(cwd);
      store.writeCutIntent(txn, path, null);
      const calls: string[] = [];
      const harness = setupIntegrationTest(cwd, recordingIO(calls));
      const other = await anchorsOf(harness, "stale-other.txt");
      await harness.editTool.execute("stale", {
        file: "stale-other.txt",
        edits: [[other[0]!, other[0]!, "P"]],
      });
      expect(await readFile(otherPath, "utf-8")).toBe("P\nq\n");
      expect(await readFile(path, "utf-8")).toBe("a\nx\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("y\n");
      expect(store.listCutIntents()).toEqual([]);
      expect(calls).toEqual([otherPath]);
      expect(store.getFileUndo(path, "test-session")?.transactionId).toBe(txn);
      expect(store.getFileUndo(sourcePath, "test-session")?.transactionId).toBe(txn);
    });
  });

  it("restores both members when the target is still at PRE", async () => {
    await withTempFile("restore-target.txt", "a\nb\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "restore-source.txt");
      await writeFile(sourcePath, "y\n", "utf-8");
      const otherPath = join(cwd, "restore-other.txt");
      await writeFile(otherPath, "p\nq\n", "utf-8");
      const txn = "restore-txn-1";
      await saveCutRows({
        cwd,
        targetPath: path,
        sourcePath,
        txn,
        targetPre: "a\nb\n",
        targetPost: "a\nx\n",
        sourcePre: "x\ny\n",
        sourcePost: "y\n",
      });
      const store = await loadHashStore(cwd);
      store.writeCutIntent(txn, path, null);
      const harness = setupIntegrationTest(cwd);
      const other = await anchorsOf(harness, "restore-other.txt");
      await harness.editTool.execute("restore", {
        file: "restore-other.txt",
        edits: [[other[0]!, other[0]!, "P"]],
      });
      expect(await readFile(otherPath, "utf-8")).toBe("P\nq\n");
      expect(await readFile(path, "utf-8")).toBe("a\nb\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("x\ny\n");
      expect(store.listCutIntents()).toEqual([]);
      const again = await anchorsOf(harness, "restore-other.txt");
      await harness.editTool.execute("restore-again", {
        file: "restore-other.txt",
        edits: [[again[1]!, again[1]!, "Q"]],
      });
      expect(await readFile(otherPath, "utf-8")).toBe("P\nQ\n");
      expect(await readFile(path, "utf-8")).toBe("a\nb\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("x\ny\n");
      expect(store.listCutIntents()).toEqual([]);
    });
  });

  it("converges a CRLF crash window at each member's own ending", async () => {
    await withTempFile("repair-crlf-target.txt", "a\r\nx\r\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "repair-crlf-source.txt");
      await writeFile(sourcePath, "x\r\ny\r\n", "utf-8");
      const otherPath = join(cwd, "repair-crlf-other.txt");
      await writeFile(otherPath, "p\nq\n", "utf-8");
      const txn = "repair-crlf-txn-1";
      await withWorkspace(cwd, async () => {
        await saveUndo(
          path,
          {
            content: "a\nb\n",
            bom: "",
            originalEnding: "\r\n",
            hashes: [],
            resultContent: "a\nx\n",
            preImageMixed: false,
            transactionId: txn,
          },
          "test-session",
        );
        await saveUndo(
          sourcePath,
          {
            content: "x\ny\n",
            bom: "",
            originalEnding: "\r\n",
            hashes: [],
            resultContent: "y\n",
            effectiveEnding: "\r\n",
            preImageMixed: false,
            transactionId: txn,
          },
          "test-session",
        );
      });
      const store = await loadHashStore(cwd);
      store.writeCutIntent(txn, path, null);
      const harness = setupIntegrationTest(cwd);
      const other = await anchorsOf(harness, "repair-crlf-other.txt");
      await harness.editTool.execute("crlf", {
        file: "repair-crlf-other.txt",
        edits: [[other[0]!, other[0]!, "P"]],
      });
      expect(await readFile(path)).toEqual(Buffer.from("a\r\nx\r\n", "utf-8"));
      expect(await readFile(sourcePath)).toEqual(Buffer.from("y\r\n", "utf-8"));
      expect(store.listCutIntents()).toEqual([]);
    });
  });

  it("drops an intent whose target row is absent and writes nothing", async () => {
    await withTempFile("absent-target.txt", "a\nx\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "absent-source.txt");
      await writeFile(sourcePath, "y\n", "utf-8");
      const otherPath = join(cwd, "absent-other.txt");
      await writeFile(otherPath, "p\nq\n", "utf-8");
      const txn = "absent-txn-1";
      await saveCutRows({
        cwd,
        targetPath: path,
        sourcePath,
        txn,
        targetPre: "a\nb\n",
        targetPost: "a\nx\n",
        sourcePre: "x\ny\n",
        sourcePost: "y\n",
      });
      const store = await loadHashStore(cwd);
      store.writeCutIntent(txn, otherPath, null);
      const calls: string[] = [];
      const harness = setupIntegrationTest(cwd, recordingIO(calls));
      const other = await anchorsOf(harness, "absent-other.txt");
      await harness.editTool.execute("absent", {
        file: "absent-other.txt",
        edits: [[other[0]!, other[0]!, "P"]],
      });
      expect(await readFile(otherPath, "utf-8")).toBe("P\nq\n");
      expect(await readFile(path, "utf-8")).toBe("a\nx\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("y\n");
      expect(store.listCutIntents()).toEqual([]);
      expect(calls).toEqual([otherPath]);
      expect(store.getUndoTransaction(txn)).toHaveLength(2);
    });
  });

  it("drops an aborted cut's rows with its intent, so the next undo reports no history", async () => {
    await withTempFile("aborted-target.txt", "a\nb\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "aborted-source.txt");
      await writeFile(sourcePath, "x\ny\n", "utf-8");
      const otherPath = join(cwd, "aborted-other.txt");
      await writeFile(otherPath, "p\nq\n", "utf-8");
      const txn = "aborted-txn-1";
      await saveCutRows({
        cwd,
        targetPath: path,
        sourcePath,
        txn,
        targetPre: "a\nb\n",
        targetPost: "a\nx\n",
        sourcePre: "x\ny\n",
        sourcePost: "y\n",
      });
      const store = await loadHashStore(cwd);
      store.writeCutIntent(txn, path, null);
      const harness = setupIntegrationTest(cwd);
      const other = await anchorsOf(harness, "aborted-other.txt");
      await harness.editTool.execute("abort", {
        file: "aborted-other.txt",
        edits: [[other[0]!, other[0]!, "P"]],
      });
      expect(await readFile(otherPath, "utf-8")).toBe("P\nq\n");
      expect(await readFile(path, "utf-8")).toBe("a\nb\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("x\ny\n");
      expect(store.listCutIntents()).toEqual([]);
      expect(store.getUndoTransaction(txn)).toEqual([]);
      const text = getText(await harness.undoTool.execute("undo", { path: "aborted-target.txt" }));
      expect(text).toContain("No undo history");
      expect(text).not.toContain("[E_UNDO_STALE]");
      expect(await readFile(path, "utf-8")).toBe("a\nb\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("x\ny\n");
    });
  });

  it("leaves an empty transaction's intent dropped and writes nothing", async () => {
    await withTempFile("empty-target.txt", "a\nx\n", async ({ cwd, path }) => {
      const otherPath = join(cwd, "empty-other.txt");
      await writeFile(otherPath, "p\nq\n", "utf-8");
      const store = await loadHashStore(cwd);
      store.writeCutIntent("empty-txn-1", path, null);
      const harness = setupIntegrationTest(cwd);
      const other = await anchorsOf(harness, "empty-other.txt");
      await harness.editTool.execute("empty", {
        file: "empty-other.txt",
        edits: [[other[0]!, other[0]!, "P"]],
      });
      expect(await readFile(otherPath, "utf-8")).toBe("P\nq\n");
      expect(await readFile(path, "utf-8")).toBe("a\nx\n");
      expect(store.listCutIntents()).toEqual([]);
    });
  });

  it("never repairs during preview: the intent stays and no byte moves", async () => {
    await withTempFile("preview-target.txt", "a\nx\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "preview-source.txt");
      await writeFile(sourcePath, "y\n", "utf-8");
      const txn = "preview-txn-1";
      await saveCutRows({
        cwd,
        targetPath: path,
        sourcePath,
        txn,
        targetPre: "a\nb\n",
        targetPost: "a\nx\n",
        sourcePre: "x\ny\n",
        sourcePost: "y\n",
      });
      const store = await loadHashStore(cwd);
      store.writeCutIntent(txn, path, null);
      const harness = setupIntegrationTest(cwd);
      const other = await anchorsOf(harness, "preview-target.txt");
      await harness.editTool.execute("dry", {
        file: "preview-target.txt",
        dry_run: true,
        edits: [{ anchor_from: other[0]!, anchor_to: other[0]!, text: "z" }],
      });
      expect(await readFile(path, "utf-8")).toBe("a\nx\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("y\n");
      expect(store.listCutIntents()).toHaveLength(1);
    });
  });

  it("keeps the intent when a member was modified outside the transaction", async () => {
    await withTempFile("other-target.txt", "a\nx\ntampered\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "outside-source.txt");
      await writeFile(sourcePath, "y\n", "utf-8");
      const otherPath = join(cwd, "outside-other.txt");
      await writeFile(otherPath, "p\nq\n", "utf-8");
      const txn = "outside-txn-1";
      await saveCutRows({
        cwd,
        targetPath: path,
        sourcePath,
        txn,
        targetPre: "a\nb\n",
        targetPost: "a\nx\n",
        sourcePre: "x\ny\n",
        sourcePost: "y\n",
      });
      const store = await loadHashStore(cwd);
      store.writeCutIntent(txn, path, null);
      const harness = setupIntegrationTest(cwd);
      const other = await anchorsOf(harness, "outside-other.txt");
      await harness.editTool.execute("outside", {
        file: "outside-other.txt",
        edits: [[other[0]!, other[0]!, "P"]],
      });
      expect(await readFile(otherPath, "utf-8")).toBe("P\nq\n");
      expect(await readFile(path, "utf-8")).toBe("a\nx\ntampered\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("y\n");
      expect(store.listCutIntents()).toHaveLength(1);
    });
  });
});
