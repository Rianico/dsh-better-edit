import { beforeAll, describe, expect, it, vi } from "vitest";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { getText, setupIntegrationTest, withTempDir, withTempFile } from "../support/fixtures.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import {
  anchorSeedForPath,
  contentChecksum,
  hashAt,
  lineBaseIndex,
} from "../../src/hashline/hash-assign.js";
import { lineHashes } from "../../src/hashline/hash.js";
import { snapshotHashFor } from "../../src/snapshot-store/lineage-store.js";
import { loadHashStore, upsertSnapshotFor } from "../../src/hash-store.js";
import { canonicalSync } from "../../src/canonical-path.js";
import { localIO } from "../../src/fs-bridge.js";
import { withWorkspace } from "../../src/workspace-context.js";

const control = vi.hoisted(() => ({ stablePasses: 0 }));

vi.mock("../../src/hashline/hash.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/hashline/hash.js")>();
  return {
    ...actual,
    lineHashes: async (...args: Parameters<typeof actual.lineHashes>) => {
      if (args[2] !== undefined) control.stablePasses += 1;
      return actual.lineHashes(...args);
    },
  };
});

beforeAll(async () => {
  await initHasher();
});

async function seedSnapshot(path: string, content: string, hashes: string[]): Promise<void> {
  await upsertSnapshotFor(
    path,
    contentChecksum(content),
    content.split("\n").length - (content.endsWith("\n") ? 1 : 0),
    hashes,
    content,
  );
}

describe("edit finalize anchor reuse (#406)", () => {
  it("reuses the mutate loop's working-buffer anchors instead of re-running the stable-anchor pass", async () => {
    await withTempFile("reuse.txt", "a\nb\nc\n", async ({ cwd }) => {
      const harness = setupIntegrationTest(cwd);
      const read = await harness.readTool.execute("r1", { path: "reuse.txt" });
      const row = getText(read)
        .split("\n")
        .find((line) => line.endsWith("│b"))!;
      const anchorB = row.slice(0, 4);
      control.stablePasses = 0;
      const edited = await harness.editTool.execute("e1", {
        file: "reuse.txt",
        edits: [{ anchor_from: anchorB, anchor_to: anchorB, text: "B" }],
      });
      expect(getText(edited)).toContain("Successfully edited");
      expect(control.stablePasses).toBe(1);
    });
  });

  it("keeps collision-adjusted anchors byte-identical when removed hashes fence a fresh allocation", async () => {
    await withTempDir("finalize-collision-", async (cwd) => {
      const previous = "a\nb\nc\n";
      const filePath = join(cwd, "sample.ts");
      await writeFile(filePath, previous, "utf-8");
      const absolutePath = await localIO().resolve("sample.ts", cwd);
      const pathSeed = anchorSeedForPath(canonicalSync(absolutePath));
      let freshLine = "fresh";
      let freshIndex = lineBaseIndex(freshLine, pathSeed);
      for (let attempt = 0; attempt < 200 && freshIndex < 1_000_000; attempt++) {
        freshLine = `fresh-${attempt}`;
        freshIndex = lineBaseIndex(freshLine, pathSeed);
      }
      expect(freshIndex).toBeGreaterThanOrEqual(1_000_000);

      const previousHashes = [hashAt(10), hashAt(freshIndex), hashAt(20)];
      const removed = new Set([previousHashes[1]!]);
      await withWorkspace(cwd, () => seedSnapshot(absolutePath, previous, previousHashes));

      const { readTool, editTool } = setupIntegrationTest(cwd);
      const read = await readTool.execute("r1", { path: "sample.ts" });
      expect(getText(read)).toContain(`${previousHashes[1]}│b`);

      const editResult = await editTool.execute("e1", {
        path: "sample.ts",
        edits: [
          { anchor_from: previousHashes[1]!, anchor_to: previousHashes[1]!, text: freshLine },
        ],
      });

      const result = `a\n${freshLine}\nc\n`;
      const expected = await lineHashes(
        result,
        absolutePath,
        { content: previous, hashes: previousHashes, removedHashes: removed },
        undefined,
        false,
      );
      expect(expected[0]).toBe(previousHashes[0]);
      expect(expected[2]).toBe(previousHashes[2]);
      expect(expected[1]).not.toBe(previousHashes[1]);
      expect(expected[1]).not.toBe(hashAt(freshIndex));

      const readBack = await readTool.execute("r2", { path: "sample.ts" });
      const freshRow = getText(readBack)
        .split("\n")
        .find((line) => line.includes(`│${freshLine}`));
      expect(getText(editResult)).toContain("Successfully edited");
      expect(await readFile(filePath, "utf-8")).toBe(result);
      expect(freshRow?.slice(0, 4)).toBe(expected[1]);
    });
  });

  it("keeps duplicate-line identity and removed anchors frozen in the applied working buffer", async () => {
    await withTempDir("finalize-dup-removed-", async (cwd) => {
      const previous = "dup\nkeep\ndup\n";
      const filePath = join(cwd, "dups.ts");
      await writeFile(filePath, previous, "utf-8");
      const absolutePath = await localIO().resolve("dups.ts", cwd);
      const previousHashes = [hashAt(30), hashAt(40), hashAt(50)];
      const removed = new Set([previousHashes[0]!]);
      await withWorkspace(cwd, () => seedSnapshot(absolutePath, previous, previousHashes));

      const { readTool, editTool } = setupIntegrationTest(cwd);
      await readTool.execute("r1", { path: "dups.ts" });
      const editResult = await editTool.execute("e1", {
        path: "dups.ts",
        edits: [{ anchor_from: previousHashes[0]!, anchor_to: previousHashes[0]!, text: "" }],
      });
      expect(getText(editResult)).toContain("Successfully edited");
      expect(await readFile(filePath, "utf-8")).toBe("keep\ndup\n");
      const expected = await lineHashes(
        "keep\ndup\n",
        absolutePath,
        { content: previous, hashes: previousHashes, removedHashes: removed },
        undefined,
        false,
      );
      const readBack = await readTool.execute("r2", { path: "dups.ts" });
      const rows = getText(readBack)
        .split("\n")
        .filter((line) => /^[A-Za-z0-9]{4}│/.test(line));
      expect(rows.map((row) => row.slice(0, 4))).toEqual(expected);
      expect(expected).not.toContain(previousHashes[0]);
    });
  });

  it("keeps dry-run anchor preview identical without persisting the result snapshot", async () => {
    await withTempFile("preview.txt", "a\nb\nc\n", async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const read = await harness.readTool.execute("r1", { path: "preview.txt" });
      const anchorB = getText(read)
        .split("\n")
        .find((line) => line.endsWith("│b"))!
        .slice(0, 4);
      const edited = await harness.editTool.execute("e1", {
        file: "preview.txt",
        dry_run: true,
        edits: [{ anchor_from: anchorB, anchor_to: anchorB, text: "B" }],
      });
      expect(getText(edited)).toContain("B");
      const lineage = await withWorkspace(cwd, async () => {
        const store = (await loadHashStore()) as unknown as {
          lineageFor(path: string, hash: string): unknown[];
        };
        return store.lineageFor(path, snapshotHashFor("a\nB\nc\n"));
      });
      expect(lineage).toEqual([]);
    });
  });
});
