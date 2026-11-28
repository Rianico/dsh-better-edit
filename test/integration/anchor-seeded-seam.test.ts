/**
 * Seed-scoped anchors at the tool seam (generation 3): a file's anchors derive from its canonical
 * path, so every serve, diff and undo row spells one line the same way.
 *
 * These cells prove the tool surface uses that one derivation end to end: a read equals the seeded
 * oracle, a diff's context row is a usable anchor with no re-read, undo revives the pre-edit
 * spellings, and a rename re-seeds instead of replaying the old path's rows.
 */
import { describe, expect, it } from "vitest";
import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { getText, setupIntegrationTest, withTempFile } from "../support/fixtures.js";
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

/**
 * The anchor a diff row serves for one written line. Edit and undo diffs prefix each row with its
 * mark (` ` context, `+` added, `-` removed), so the row's anchor sits after exactly one character.
 */
function diffAnchorFor(diffText: string, written: string): string {
  for (const line of diffText.split("\n")) {
    const mark = line[0];
    if (mark !== " " && mark !== "+" && mark !== "-") continue;
    const rest = line.slice(1);
    const sep = rest.indexOf("│");
    if (sep === -1) continue;
    if (rest.slice(sep + 1) !== written) continue;
    return rest.slice(0, sep);
  }
  throw new Error(`diff did not carry a row for ${JSON.stringify(written)}`);
}

/** Apply one named-object edit through the tool path; returns its code and message on rejection. */
async function editOne(
  harness: Harness,
  file: string,
  anchor: string,
  replacement: string,
): Promise<{ error?: unknown; code?: string; message: string; text: string }> {
  try {
    const res = await harness.editTool.execute("edit", {
      file,
      edits: [{ anchor_from: anchor, anchor_to: anchor, replace_with: replacement }],
    });
    return { message: "", text: getText(res) };
  } catch (error) {
    return {
      error,
      code: codeOf(error),
      message: error instanceof Error ? error.message : String(error),
      text: "",
    };
  }
}

const CONTENT = [
  "const one = 1;",
  "const two = 2;",
  "const three = 3;",
  "const four = 4;",
  "const five = 5;",
].join("\n");

describe("seeded anchors at the tool seam", () => {
  it("served anchors equal the seeded derivation", async () => {
    const content = `${CONTENT}\n`;
    await withTempFile("seed.ts", content, async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const rows = await servedRows(harness, "seed.ts");

      expect(rows.map((row) => row.content)).toEqual(CONTENT.split("\n"));
      expect(rows.map((row) => row.hash)).toEqual(await seededHashes(content, path));
    });
  });

  it("a chained edit needs no re-read", async () => {
    await withTempFile("chain.ts", `${CONTENT}\n`, async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const rows = await servedRows(harness, "chain.ts");

      const first = await editOne(
        harness,
        "chain.ts",
        anchorFor(rows, "const two = 2;"),
        "const two = 22;",
      );
      expect(first.error, `first edit must apply (${first.code ?? "no code"})`).toBeUndefined();

      const carried = diffAnchorFor(first.text, "const three = 3;");
      expect(carried).toBe(anchorFor(rows, "const three = 3;"));

      const second = await editOne(harness, "chain.ts", carried, "const three = 33;");
      expect(second.error, `chained edit must apply (${second.code ?? "no code"})`).toBeUndefined();

      const expected = CONTENT.replace("const two = 2;", "const two = 22;").replace(
        "const three = 3;",
        "const three = 33;",
      );
      expect(await readFile(path, "utf-8")).toBe(`${expected}\n`);
    });
  });

  it("undo revives the same anchor strings", async () => {
    await withTempFile("undo.ts", `${CONTENT}\n`, async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const rows = await servedRows(harness, "undo.ts");
      const twoRef = anchorFor(rows, "const two = 2;");

      const edited = await editOne(harness, "undo.ts", twoRef, "const two = 22;");
      expect(edited.error, `edit must apply (${edited.code ?? "no code"})`).toBeUndefined();

      const undoRes = await harness.undoTool.execute("undo_last_edit", { path: "undo.ts" });
      const undoText = getText(undoRes);
      expect(diffAnchorFor(undoText, "const two = 2;")).toBe(twoRef);
      expect(diffAnchorFor(undoText, "const one = 1;")).toBe(anchorFor(rows, "const one = 1;"));
      expect(diffAnchorFor(undoText, "const three = 3;")).toBe(anchorFor(rows, "const three = 3;"));

      const revived = await editOne(harness, "undo.ts", twoRef, "const two = 222;");
      expect(
        revived.error,
        `revived edit must apply (${revived.code ?? "no code"})`,
      ).toBeUndefined();
      expect(await readFile(path, "utf-8")).toBe(
        `${CONTENT.replace("const two = 2;", "const two = 222;")}\n`,
      );
    });
  });

  it("a renamed file re-serves fresh anchors", async () => {
    await withTempFile("before.ts", `${CONTENT}\n`, async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const beforeRows = await servedRows(harness, "before.ts");
      const staleRef = anchorFor(beforeRows, "const two = 2;");

      await rename(path, join(cwd, "after.ts"));

      const afterRows = await servedRows(harness, "after.ts");
      expect(afterRows.map((row) => row.hash)).not.toEqual(beforeRows.map((row) => row.hash));
      for (let i = 0; i < afterRows.length; i++) {
        expect(afterRows[i]!.hash).not.toBe(beforeRows[i]!.hash);
      }

      const refused = await editOne(harness, "after.ts", staleRef, "const two = 22;");
      expect(
        refused.error,
        "the old path's anchor must not name a line in the renamed file",
      ).toBeDefined();
      expect(refused.code).toBe("E_STALE_ANCHOR");
      expect(await readFile(join(cwd, "after.ts"), "utf-8")).toBe(`${CONTENT}\n`);
    });
  });
});
