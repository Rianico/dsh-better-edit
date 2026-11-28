/**
 * Cross-file anchors at the tool seam (generation 3): the anchor seed is the file's canonical
 * path, so identical bytes in two files must never share a spelling.
 *
 * Two cells: reading both files shows every per-line anchor diverging, and pasting one file's
 * anchor onto the other is refused as a STALE anchor — the target's derived set does not hold
 * it — never as a foreign-lease error, with neither file written.
 */
import { describe, expect, it } from "vitest";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getText, setupIntegrationTest, withTempDir } from "../support/fixtures.js";
import { seededHashes } from "../support/anchors.js";
import { codeOf } from "../../src/utils.js";

type Harness = ReturnType<typeof setupIntegrationTest>;

type Rows = Array<{ hash: string; content: string }>;

/** Parse every `HASH│content` row out of a read's text. */
async function servedRows(harness: Harness, path: string): Promise<Rows> {
  const res = await harness.readTool.execute("read", { path });
  const rows: Rows = [];
  for (const line of getText(res).split("\n")) {
    const sep = line.indexOf("│");
    if (sep === -1) continue;
    rows.push({ hash: line.slice(0, sep), content: line.slice(sep + 1) });
  }
  return rows;
}

function anchorFor(rows: Rows, target: string): string {
  const row = rows.find((r) => r.content === target);
  expect(row, `served rows did not contain ${JSON.stringify(target)}`).toBeDefined();
  return row!.hash;
}

/** Apply one named-object edit through the tool path; returns its code and message on rejection. */
async function editOne(
  harness: Harness,
  file: string,
  anchor: string,
  replacement: string,
): Promise<{ error?: unknown; code?: string; message: string }> {
  try {
    await harness.editTool.execute("edit", {
      file,
      edits: [{ anchor_from: anchor, anchor_to: anchor, replace_with: replacement }],
    });
    return { message: "" };
  } catch (error) {
    return {
      error,
      code: codeOf(error),
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

const CONTENT = "const shared = 0;\nconst tail = 1;\n";

describe("cross-file anchors at the tool seam", () => {
  it("identical content in two files yields different anchors", async () => {
    await withTempDir("anchor-cross-file-identical-", async (dir) => {
      await writeFile(join(dir, "a.txt"), CONTENT, "utf-8");
      await writeFile(join(dir, "b.txt"), CONTENT, "utf-8");
      const harness = setupIntegrationTest(dir);

      const aRows = await servedRows(harness, "a.txt");
      const bRows = await servedRows(harness, "b.txt");

      expect(aRows.map((row) => row.content)).toEqual(bRows.map((row) => row.content));
      expect(aRows.map((row) => row.hash)).toEqual(await seededHashes(CONTENT, join(dir, "a.txt")));
      expect(bRows.map((row) => row.hash)).toEqual(await seededHashes(CONTENT, join(dir, "b.txt")));
      for (let i = 0; i < aRows.length; i++) {
        expect(aRows[i]!.hash).not.toBe(bRows[i]!.hash);
      }
    });
  });

  it("a cross-file paste is refused as stale, not foreign", async () => {
    await withTempDir("anchor-cross-file-paste-", async (dir) => {
      const aPath = join(dir, "a.txt");
      const bPath = join(dir, "b.txt");
      await writeFile(aPath, CONTENT, "utf-8");
      await writeFile(bPath, CONTENT, "utf-8");
      const harness = setupIntegrationTest(dir);

      const aRows = await servedRows(harness, "a.txt");
      await servedRows(harness, "b.txt");
      const pasted = anchorFor(aRows, "const shared = 0;");

      const refused = await editOne(harness, "b.txt", pasted, "const shared = 9;");
      expect(
        refused.error,
        "a foreign file's anchor must not resolve in the target file",
      ).toBeDefined();
      expect(refused.code).toBe("E_STALE_ANCHOR");
      expect(refused.message).toContain("[E_STALE_ANCHOR]");
      expect(refused.message).toContain(pasted);

      expect(await readFile(aPath, "utf-8")).toBe(CONTENT);
      expect(await readFile(bPath, "utf-8")).toBe(CONTENT);

      const bRows = await servedRows(harness, "b.txt");
      const applied = await editOne(
        harness,
        "b.txt",
        anchorFor(bRows, "const shared = 0;"),
        "const shared = 9;",
      );
      expect(
        applied.error,
        `seeded edit must apply (${applied.code ?? "no code"})`,
      ).toBeUndefined();
      expect(await readFile(bPath, "utf-8")).toBe("const shared = 9;\nconst tail = 1;\n");
      expect(await readFile(aPath, "utf-8")).toBe(CONTENT);
    });
  });
});
