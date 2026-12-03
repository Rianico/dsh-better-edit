import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import { initHasher, lineHashes } from "../../src/hashline/index.js";
import { PRESENTATION_META_VERSION, narrowEditPresentation } from "../../src/presentation-meta.js";
import { buildEditTool } from "../../src/tool-edit.js";
import { commitCutTransaction } from "../../src/mutation.js";
import { loadHashStore } from "../../src/hash-store.js";
import { localIO, type FileIO } from "../../src/fs-bridge.js";
import { saveUndo } from "../../src/undo-edit.js";
import { withWorkspace } from "../../src/workspace-context.js";
import {
  getText,
  makeExec,
  makeTestSandbox,
  servedDiffBlocks,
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

async function undoText(
  harness: ReturnType<typeof setupIntegrationTest>,
  path: string,
): Promise<string> {
  return getText(await harness.undoTool.execute("undo", { path }));
}

interface SeedMember {
  pre: string;
  post: string;
  ending: "\n" | "\r\n";
}

async function seedCutRows(args: {
  cwd: string;
  targetPath: string;
  sourcePath: string;
  txn: string;
  target: SeedMember;
  source: SeedMember;
}): Promise<void> {
  await withWorkspace(args.cwd, async () => {
    await saveUndo(
      args.targetPath,
      {
        content: args.target.pre,
        bom: "",
        originalEnding: args.target.ending,
        hashes: await lineHashes(args.target.pre, args.targetPath),
        resultContent: args.target.post,
        effectiveEnding: args.target.ending,
        preImageMixed: false,
        transactionId: args.txn,
      },
      "test-session",
    );
    await saveUndo(
      args.sourcePath,
      {
        content: args.source.pre,
        bom: "",
        originalEnding: args.source.ending,
        hashes: await lineHashes(args.source.pre, args.sourcePath),
        resultContent: args.source.post,
        effectiveEnding: args.source.ending,
        preImageMixed: false,
        transactionId: args.txn,
      },
      "test-session",
    );
  });
}

async function cutFirstLine(
  harness: ReturnType<typeof setupIntegrationTest>,
  targetName: string,
  sourceName: string,
): Promise<void> {
  const target = await anchorsOf(harness, targetName);
  const foreign = await anchorsOf(harness, sourceName);
  await harness.editTool.execute("cut", {
    file: targetName,
    edits: [
      {
        anchor_from: target[1]!,
        anchor_to: target[1]!,
        text_ref: {
          anchor_from: foreign[0]!,
          anchor_to: foreign[0]!,
          file: sourceName,
          mode: "cut",
        },
      },
    ],
  });
}

describe("text_ref foreign cut — correlated undo (E3, #263)", () => {
  it("restores both members byte-exact when undoing via the target", async () => {
    await withTempFile("undo-target.txt", "a\nb\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "undo-source.txt");
      await writeFile(sourcePath, "x\ny\nz\n", "utf-8");
      const harness = setupIntegrationTest(cwd);
      await cutFirstLine(harness, "undo-target.txt", "undo-source.txt");
      expect(await readFile(path, "utf-8")).toBe("a\nx\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("y\nz\n");
      const text = await undoText(harness, "undo-target.txt");
      expect(text).toContain("Undone last edit on");
      expect(text).toContain("undo-target.txt");
      expect(text).toContain("undo-source.txt");
      expect(await readFile(path, "utf-8")).toBe("a\nb\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("x\ny\nz\n");
      const store = await loadHashStore(cwd);
      expect(store.getFileUndo(path, "test-session")).toBeUndefined();
      expect(store.getFileUndo(sourcePath, "test-session")).toBeUndefined();
      expect(store.listCutIntents()).toEqual([]);
      const again = await undoText(harness, "undo-target.txt");
      expect(again).toContain("No undo history");
    });
  });

  it("restores both members byte-exact when undoing via the source", async () => {
    await withTempFile("undo-via-source-target.txt", "a\nb\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "undo-via-source-source.txt");
      await writeFile(sourcePath, "x\ny\n", "utf-8");
      const harness = setupIntegrationTest(cwd);
      await cutFirstLine(harness, "undo-via-source-target.txt", "undo-via-source-source.txt");
      expect(await readFile(path, "utf-8")).toBe("a\nx\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("y\n");
      const text = await undoText(harness, "undo-via-source-source.txt");
      expect(text).toContain("Undone last edit on");
      expect(await readFile(path, "utf-8")).toBe("a\nb\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("x\ny\n");
      const store = await loadHashStore(cwd);
      expect(store.getFileUndo(path, "test-session")).toBeUndefined();
      expect(store.getFileUndo(sourcePath, "test-session")).toBeUndefined();
      expect(store.listCutIntents()).toEqual([]);
    });
  });

  it("refuses while the pair is live, then converges and undoes", async () => {
    await withTempFile("live-target.txt", "a\nb\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "live-source.txt");
      await writeFile(sourcePath, "x\ny\n", "utf-8");
      const otherPath = join(cwd, "live-other.txt");
      await writeFile(otherPath, "p\nq\n", "utf-8");
      const harness = setupIntegrationTest(cwd);
      const targetHashes = await lineHashes("a\nb\n", path);
      const sourceHashes = await lineHashes("x\ny\n", sourcePath);
      const exec = makeExec(cwd)("live");
      const sandbox = makeTestSandbox();
      await withWorkspace(cwd, async () => {
        let message = "";
        try {
          await commitCutTransaction({
            io: localIO(),
            files: [
              {
                absolutePath: path,
                displayPath: "live-target.txt",
                originalNormalized: "a\nb\n",
                bom: "",
                originalEnding: "\n",
                effectiveEnding: "\n",
                preImageMixed: false,
                originalHashes: targetHashes,
                result: "a\nx\n",
              },
              {
                absolutePath: sourcePath,
                displayPath: "live-source.txt",
                originalNormalized: "x\ny\n",
                bom: "",
                originalEnding: "\n",
                effectiveEnding: "\n",
                preImageMixed: false,
                originalHashes: sourceHashes,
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
        expect(message).toContain("simulated crash in the window");
      });
      expect(await readFile(path, "utf-8")).toBe("a\nx\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("x\ny\n");
      const refused = await undoText(harness, "live-target.txt");
      expect(refused).toContain("[E_UNDO_TRANSACTION_OPEN]");
      expect(await readFile(path, "utf-8")).toBe("a\nx\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("x\ny\n");
      const store = await loadHashStore(cwd);
      expect(store.listCutIntents()).toHaveLength(1);
      const other = await anchorsOf(harness, "live-other.txt");
      await harness.editTool.execute("converge", {
        file: "live-other.txt",
        edits: [[other[0]!, other[0]!, "P"]],
      });
      expect(await readFile(sourcePath, "utf-8")).toBe("y\n");
      expect(store.listCutIntents()).toEqual([]);
      const text = await undoText(harness, "live-target.txt");
      expect(text).toContain("Undone last edit on");
      expect(await readFile(path, "utf-8")).toBe("a\nb\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("x\ny\n");
      expect(store.listCutIntents()).toEqual([]);
    });
  });

  it("round-trips an LF target with a CRLF source at each member's own ending", async () => {
    await withTempFile("eol-target.txt", "a\nb\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "eol-source.txt");
      await writeFile(sourcePath, "x\r\ny\r\nz\r\n", "utf-8");
      const harness = setupIntegrationTest(cwd);
      await cutFirstLine(harness, "eol-target.txt", "eol-source.txt");
      expect(await readFile(path, "utf-8")).toBe("a\nx\n");
      expect(await readFile(sourcePath)).toEqual(Buffer.from("y\r\nz\r\n", "utf-8"));
      const text = await undoText(harness, "eol-target.txt");
      expect(text).toContain("Undone last edit on");
      expect(await readFile(path, "utf-8")).toBe("a\nb\n");
      expect(await readFile(sourcePath)).toEqual(Buffer.from("x\r\ny\r\nz\r\n", "utf-8"));
    });
  });

  it("round-trips a CRLF target with an LF source at each member's own ending", async () => {
    await withTempFile("eol-target-crlf.txt", "a\r\nb\r\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "eol-source-lf.txt");
      await writeFile(sourcePath, "x\ny\n", "utf-8");
      const harness = setupIntegrationTest(cwd);
      await cutFirstLine(harness, "eol-target-crlf.txt", "eol-source-lf.txt");
      expect(await readFile(path)).toEqual(Buffer.from("a\r\nx\r\n", "utf-8"));
      expect(await readFile(sourcePath, "utf-8")).toBe("y\n");
      const text = await undoText(harness, "eol-target-crlf.txt");
      expect(text).toContain("Undone last edit on");
      expect(await readFile(path)).toEqual(Buffer.from("a\r\nb\r\n", "utf-8"));
      expect(await readFile(sourcePath, "utf-8")).toBe("x\ny\n");
    });
  });

  it("names the modified member and writes nothing when one member moved", async () => {
    await withTempFile("stale-target.txt", "a\nb\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "stale-source.txt");
      await writeFile(sourcePath, "x\ny\n", "utf-8");
      const harness = setupIntegrationTest(cwd);
      await cutFirstLine(harness, "stale-target.txt", "stale-source.txt");
      await writeFile(sourcePath, "y\ntampered\n", "utf-8");
      const text = await undoText(harness, "stale-target.txt");
      expect(text).toContain("[E_UNDO_STALE]");
      expect(text).toContain("stale-source.txt");
      expect(await readFile(path, "utf-8")).toBe("a\nx\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("y\ntampered\n");
      const store = await loadHashStore(cwd);
      const targetUndo = store.getFileUndo(path, "test-session");
      const sourceUndo = store.getFileUndo(sourcePath, "test-session");
      expect(targetUndo?.transactionId).toBeDefined();
      expect(sourceUndo?.transactionId).toBeDefined();
      expect(targetUndo?.transactionId).toBe(sourceUndo?.transactionId);
      expect(store.listCutIntents()).toEqual([]);
    });
  });

  it("refuses a shrunken cut transaction whose member row is gone", async () => {
    await withTempFile("shrunken-target.txt", "a\nb\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "shrunken-source.txt");
      await writeFile(sourcePath, "x\ny\n", "utf-8");
      const harness = setupIntegrationTest(cwd);
      await cutFirstLine(harness, "shrunken-target.txt", "shrunken-source.txt");
      const targetPost = await readFile(path, "utf-8");
      const sourcePost = await readFile(sourcePath, "utf-8");
      const store = await loadHashStore(cwd);
      store.deleteUndoPair(sourcePath, "test-session");
      const text = await undoText(harness, "shrunken-target.txt");
      expect(text).toContain("[E_UNDO_STALE]");
      expect(text).toContain("the cut transaction is incomplete; nothing was written");
      expect(await readFile(path, "utf-8")).toBe(targetPost);
      expect(await readFile(sourcePath, "utf-8")).toBe(sourcePost);
    });
  });

  it("clears the correlation when an ordinary edit supersedes one member, so undoing the other writes nothing", async () => {
    await withTempFile("supersede-target.txt", "a\nb\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "supersede-source.txt");
      await writeFile(sourcePath, "x\ny\n", "utf-8");
      const harness = setupIntegrationTest(cwd);
      await cutFirstLine(harness, "supersede-target.txt", "supersede-source.txt");
      expect(await readFile(path, "utf-8")).toBe("a\nx\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("y\n");
      const sourceAnchors = await anchorsOf(harness, "supersede-source.txt");
      await harness.editTool.execute("ordinary", {
        file: "supersede-source.txt",
        edits: [[sourceAnchors[0]!, sourceAnchors[0]!, "Y"]],
      });
      expect(await readFile(path, "utf-8")).toBe("a\nx\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("Y\n");
      const text = await undoText(harness, "supersede-target.txt");
      expect(text).toContain("No undo history");
      expect(await readFile(path, "utf-8")).toBe("a\nx\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("Y\n");
      const store = await loadHashStore(cwd);
      expect(store.getFileUndo(path, "test-session")).toBeUndefined();
      const sourceUndo = store.getFileUndo(sourcePath, "test-session");
      expect(sourceUndo).toBeDefined();
      expect(sourceUndo?.transactionId).toBeUndefined();
      expect(store.listCutIntents()).toEqual([]);
    });
  });

  it("names the deleted member and writes nothing when one member is gone", async () => {
    await withTempFile("deleted-target.txt", "a\nb\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "deleted-source.txt");
      await writeFile(sourcePath, "x\ny\n", "utf-8");
      const harness = setupIntegrationTest(cwd);
      await cutFirstLine(harness, "deleted-target.txt", "deleted-source.txt");
      await rm(sourcePath);
      const text = await undoText(harness, "deleted-target.txt");
      expect(text).toContain("[E_UNDO_STALE]");
      expect(text).toContain("deleted-source.txt");
      expect(await readFile(path, "utf-8")).toBe("a\nx\n");
      await expect(readFile(sourcePath, "utf-8")).rejects.toThrow();
      const store = await loadHashStore(cwd);
      const targetUndo = store.getFileUndo(path, "test-session");
      const sourceUndo = store.getFileUndo(sourcePath, "test-session");
      expect(targetUndo?.transactionId).toBeDefined();
      expect(sourceUndo?.transactionId).toBeDefined();
      expect(targetUndo?.transactionId).toBe(sourceUndo?.transactionId);
      expect(store.listCutIntents()).toEqual([]);
    });
  });

  it("keeps rows and intent when the revert cannot complete", async () => {
    await withTempFile("revert-target.txt", "a\nb\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "revert-source.txt");
      await writeFile(sourcePath, "x\ny\n", "utf-8");
      const harness = setupIntegrationTest(cwd);
      await cutFirstLine(harness, "revert-target.txt", "revert-source.txt");
      const store = await loadHashStore(cwd);
      const txnId = store.getFileUndo(path, "test-session")?.transactionId;
      expect(txnId).toBeDefined();
      const base = localIO();
      const crashing: FileIO = {
        ...base,
        async writeText(absolutePath, content, signal, exec, sandboxPolicy, guard, options) {
          if (absolutePath === path || absolutePath === sourcePath) {
            throw new Error("simulated revert crash");
          }
          return base.writeText(absolutePath, content, signal, exec, sandboxPolicy, guard, options);
        },
      };
      const failing = setupIntegrationTest(cwd, crashing);
      const text = await undoText(failing, "revert-target.txt");
      expect(text).toContain("[E_UNDO_REVERT_FAILED]");
      expect(await readFile(path, "utf-8")).toBe("a\nx\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("y\n");
      expect(store.getFileUndo(path, "test-session")?.transactionId).toBe(txnId);
      expect(store.getFileUndo(sourcePath, "test-session")?.transactionId).toBe(txnId);
      const intents = store.listCutIntents();
      expect(intents).toHaveLength(1);
      expect(intents[0]!.txnId).toBe(txnId);
      expect(intents[0]!.direction).toBe("revert");
    });
  });

  it("repairs an open revert intent on the next live apply", async () => {
    await withTempFile("revert-repair-target.txt", "a\nb\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "revert-repair-source.txt");
      await writeFile(sourcePath, "y\n", "utf-8");
      const otherPath = join(cwd, "revert-repair-other.txt");
      await writeFile(otherPath, "p\nq\n", "utf-8");
      const txn = "revert-repair-txn-1";
      await seedCutRows({
        cwd,
        targetPath: path,
        sourcePath,
        txn,
        target: { pre: "a\nb\n", post: "a\nx\n", ending: "\n" },
        source: { pre: "x\ny\n", post: "y\n", ending: "\n" },
      });
      const store = await loadHashStore(cwd);
      store.writeCutIntent(txn, path, "revert");
      const harness = setupIntegrationTest(cwd);
      const other = await anchorsOf(harness, "revert-repair-other.txt");
      await harness.editTool.execute("repair", {
        file: "revert-repair-other.txt",
        edits: [[other[0]!, other[0]!, "P"]],
      });
      expect(await readFile(otherPath, "utf-8")).toBe("P\nq\n");
      expect(await readFile(path, "utf-8")).toBe("a\nb\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("x\ny\n");
      expect(store.listCutIntents()).toEqual([]);
      expect(store.getUndoTransaction(txn)).toEqual([]);
    });
  });

  it("drops an all-PRE revert intent and clears its rows", async () => {
    await withTempFile("revert-done-target.txt", "a\nb\n", async ({ cwd, path }) => {
      const sourcePath = join(cwd, "revert-done-source.txt");
      await writeFile(sourcePath, "x\ny\n", "utf-8");
      const otherPath = join(cwd, "revert-done-other.txt");
      await writeFile(otherPath, "p\nq\n", "utf-8");
      const txn = "revert-done-txn-1";
      await seedCutRows({
        cwd,
        targetPath: path,
        sourcePath,
        txn,
        target: { pre: "a\nb\n", post: "a\nx\n", ending: "\n" },
        source: { pre: "x\ny\n", post: "y\n", ending: "\n" },
      });
      const store = await loadHashStore(cwd);
      store.writeCutIntent(txn, path, "revert");
      const harness = setupIntegrationTest(cwd);
      const other = await anchorsOf(harness, "revert-done-other.txt");
      await harness.editTool.execute("settle", {
        file: "revert-done-other.txt",
        edits: [[other[0]!, other[0]!, "P"]],
      });
      expect(await readFile(otherPath, "utf-8")).toBe("P\nq\n");
      expect(await readFile(path, "utf-8")).toBe("a\nb\n");
      expect(await readFile(sourcePath, "utf-8")).toBe("x\ny\n");
      expect(store.listCutIntents()).toEqual([]);
      expect(store.getUndoTransaction(txn)).toEqual([]);
    });
  });

  it("carries one diff hunk per member of an EOL cut with the meta version unchanged", async () => {
    await withTempFile("card-eol-target.txt", "a\nb\n", async ({ cwd }) => {
      const sourcePath = join(cwd, "card-eol-source.txt");
      await writeFile(sourcePath, "x\r\ny\r\n", "utf-8");
      const harness = setupIntegrationTest(cwd);
      const target = await anchorsOf(harness, "card-eol-target.txt");
      const foreign = await anchorsOf(harness, "card-eol-source.txt");
      const io = localIO();
      const edit = buildEditTool(io, makeTestSandbox()) as unknown as {
        execute(args: unknown, exec: unknown): Promise<{ text: string; presentation: unknown }>;
        output: { presentationMeta(args: unknown, value: unknown): unknown };
      };
      const execFor = makeExec(cwd, "test-session");
      const args = {
        file: "card-eol-target.txt",
        edits: [
          {
            anchor_from: target[1]!,
            anchor_to: target[1]!,
            text_ref: {
              anchor_from: foreign[0]!,
              anchor_to: foreign[0]!,
              file: "card-eol-source.txt",
              mode: "cut",
            },
          },
        ],
      };
      const value = await edit.execute(args, execFor(args));
      const projected = edit.output.presentationMeta(args, value);
      const blocks = servedDiffBlocks(value.text);
      expect(blocks.map((block) => block.path)).toEqual([
        "card-eol-target.txt",
        "card-eol-source.txt",
      ]);
      expect(narrowEditPresentation(projected)).toEqual({
        diffs: [
          {
            path: "card-eol-target.txt",
            absolutePath: expect.stringMatching(/\/card-eol-target\.txt$/),
            oldText: "a\nb\n",
            newText: "a\nx\n",
            rows: blocks[0]!.rows,
            added: 1,
            removed: 1,
          },
          {
            path: "card-eol-source.txt",
            absolutePath: expect.stringMatching(/\/card-eol-source\.txt$/),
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
