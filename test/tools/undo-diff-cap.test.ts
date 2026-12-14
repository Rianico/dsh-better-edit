/**
 * The undo revert's diff body answers to the same cap as the edit card. It used to be emitted whole,
 * so a large revert could spend the answer's budget on rows the edit path would have folded. The cap
 * is a presentation decision: the file on disk is restored either way.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { ANCHOR_LEN, HASH_SEP, initHasher } from "../../src/hashline/index.js";
import { getText, setupIntegrationTest, withTempFile } from "../support/fixtures.js";

beforeAll(async () => {
  await initHasher();
});

const GUTTER = " ".repeat(ANCHOR_LEN + 1) + HASH_SEP;

/** Anchors of every served read row, keyed by the row's content. */
function anchorsIn(text: string): Map<string, string> {
  const anchors = new Map<string, string>();
  for (const line of text.split("\n")) {
    const sep = line.indexOf(HASH_SEP);
    if (sep === -1) continue;
    anchors.set(line.slice(sep + 1), line.slice(0, sep));
  }
  return anchors;
}

function body(content: string): string {
  return (
    content
      .split("\n")
      .map((line, i) => `${line}-${i}`)
      .join("\n") + "\n"
  );
}

describe("undo revert diff cap", () => {
  it("truncates a long revert diff and says so, restoring the file anyway", async () => {
    const lines = Array.from({ length: 600 }, (_, i) => `l${i}`);
    const original = lines.join("\n") + "\n";
    await withTempFile("big.txt", original, async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const anchors = anchorsIn(
        getText(await harness.readTool.execute("read", { path: "big.txt" })),
      );
      const first = anchors.get("l0");
      const last = anchors.get("l599");
      expect(first).toBeDefined();
      expect(last).toBeDefined();

      const edited = await harness.editTool.execute("edit", {
        path: "big.txt",
        edits: [[first!, last!, body(lines.join("\n"))]],
      });
      expect(getText(edited)).toContain("Successfully edited");

      const undoText = getText(await harness.undoTool.execute("undo", { path: "big.txt" }));
      expect(undoText).toContain("Diff of the revert:");
      expect(undoText).toContain("[Diff truncated: showing");
      expect(undoText).toContain("re-read file to see full content");
      expect(undoText.split("\n").length).toBeLessThan(450);
      expect(await readFile(path, "utf-8")).toBe(original);
    });
  }, 60_000);

  it("leaves a short revert diff uncapped and keeps every restored row anchored", async () => {
    await withTempFile("small.txt", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const harness = setupIntegrationTest(cwd);
      const anchors = anchorsIn(
        getText(await harness.readTool.execute("read", { path: "small.txt" })),
      );
      await harness.editTool.execute("edit", {
        path: "small.txt",
        edits: [[anchors.get("bbb")!, anchors.get("bbb")!, "BBB"]],
      });

      const undoText = getText(await harness.undoTool.execute("undo", { path: "small.txt" }));
      expect(undoText).toContain("Diff of the revert:");
      expect(undoText).not.toContain("[Diff truncated");
      expect(undoText).toContain(`+${anchors.get("bbb")!}${HASH_SEP}bbb`);
      expect(undoText).not.toContain(GUTTER + " ▲");
    });
  });
});
