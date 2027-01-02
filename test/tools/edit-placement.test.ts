import { readFile } from "node:fs/promises";
import { beforeAll, describe, expect, it } from "vitest";

import { assertEditRequest, editRequestFrom, normalizeRequest } from "../../src/contract.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import { getText, setupIntegrationTest, withTempFile } from "../support/fixtures.js";

/**
 * E1 (#261): the flat item contract and `at` placement.
 *
 * Wire arms are pure; placement arms drive the real read/edit tools over a temp
 * file so the byte result and the refusal envelope are observed, not mocked.
 */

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
  const text = getText(
    await harness.readTool.execute("read", { path: name, offset: 1, limit: 50 }),
  );
  return rowAnchors(text);
}

describe("flat item contract — wire", () => {
  it("folds a named item's text and its optional at", () => {
    expect(
      editRequestFrom({
        file: "a.txt",
        edits: [{ anchor_from: "h1", anchor_to: "h2", text: "x" }],
      })?.edits,
    ).toEqual([{ anchor_from: "h1", anchor_to: "h2", text: "x" }]);

    expect(
      editRequestFrom({
        file: "a.txt",
        edits: [{ anchor_from: "h1", anchor_to: "h2", text: "x", at: "before" }],
      })?.edits,
    ).toEqual([{ anchor_from: "h1", anchor_to: "h2", text: "x", at: "before" }]);
  });

  it("folds a tuple's third position to text", () => {
    expect(editRequestFrom({ file: "a.txt", edits: [["h1", "h2", "x"]] })?.edits).toEqual([
      { anchor_from: "h1", anchor_to: "h2", text: "x" },
    ]);
  });

  it("folds the legacy triple to text", () => {
    expect(
      editRequestFrom({
        file: "a.txt",
        edits: [{ remove_from: "h1", remove_to: "h2", replacement_text: "x" }],
      })?.edits,
    ).toEqual([{ anchor_from: "h1", anchor_to: "h2", text: "x" }]);
  });

  it("refuses a replace_with item and names the admitted shape", () => {
    const shape =
      "Edit payload: { file, edits: [{ anchor_from, anchor_to, text|text_ref, at? }], mode?, dry_run?, allow_encoding_migration? }";
    const request = {
      file: "a.txt",
      edits: [{ anchor_from: "h1", anchor_to: "h2", replace_with: "x" }],
    };
    expect(editRequestFrom(request)).toBeUndefined();
    expect(() => assertEditRequest(normalizeRequest(request))).toThrow(shape);
  });

  it("refuses an at value outside the three placements", () => {
    expect(
      editRequestFrom({
        file: "a.txt",
        edits: [{ anchor_from: "h1", anchor_to: "h2", text: "x", at: "sideways" }],
      }),
    ).toBeUndefined();
    expect(
      editRequestFrom({
        file: "a.txt",
        edits: [{ anchor_from: "h1", anchor_to: "h2", text: "x", at: null }],
      }),
    ).toBeUndefined();
  });
});

describe("flat item contract — placement", () => {
  it("before and after splice at a single-line target without replacing it", async () => {
    await withTempFile("place-single.txt", "alpha\nbeta\ngamma\n", async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const anchors = await anchorsOf(harness, "place-single.txt");

      await harness.editTool.execute("e1", {
        file: "place-single.txt",
        edits: [{ anchor_from: anchors[1]!, anchor_to: anchors[1]!, text: "BEFORE", at: "before" }],
      });
      expect(await readFile(path, "utf-8")).toBe("alpha\nBEFORE\nbeta\ngamma\n");

      const afterBefore = await anchorsOf(harness, "place-single.txt");
      expect(afterBefore).toContain(anchors[1]!);
      const beta = afterBefore[2]!;
      await harness.editTool.execute("e2", {
        file: "place-single.txt",
        edits: [{ anchor_from: beta, anchor_to: beta, text: "AFTER", at: "after" }],
      });
      expect(await readFile(path, "utf-8")).toBe("alpha\nBEFORE\nbeta\nAFTER\ngamma\n");
    });
  });

  it("refuses a multi-line placement target with E_BAD_PAYLOAD and writes nothing", async () => {
    await withTempFile("place-multi.txt", "a\nb\nc\n", async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const anchors = await anchorsOf(harness, "place-multi.txt");
      let message = "";
      try {
        await harness.editTool.execute("e", {
          file: "place-multi.txt",
          edits: [{ anchor_from: anchors[0]!, anchor_to: anchors[1]!, text: "X", at: "before" }],
        });
        expect.unreachable();
      } catch (error) {
        message = String((error as Error).message);
      }
      expect(message).toContain("[E_BAD_PAYLOAD]");
      expect(message).toContain("single-line target span");
      expect(await readFile(path, "utf-8")).toBe("a\nb\nc\n");
    });
  });

  it("treats empty text with a placement as a noop that writes nothing", async () => {
    await withTempFile("place-empty.txt", "a\nb\n", async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const anchors = await anchorsOf(harness, "place-empty.txt");
      const text = getText(
        await harness.editTool.execute("e", {
          file: "place-empty.txt",
          edits: [{ anchor_from: anchors[1]!, anchor_to: anchors[1]!, text: "", at: "after" }],
        }),
      );
      expect(text).toMatch(/was a noop/);
      expect(await readFile(path, "utf-8")).toBe("a\nb\n");
    });
  });

  it("keeps byte-exact newlines at line 1 and EOF", async () => {
    const cases = [
      {
        name: "line1-eol.txt",
        initial: "one\ntwo\n",
        at: "before",
        text: "HEAD",
        want: "HEAD\none\ntwo\n",
        line: 0,
      },
      {
        name: "line1-eof.txt",
        initial: "one\ntwo",
        at: "before",
        text: "HEAD",
        want: "HEAD\none\ntwo",
        line: 0,
      },
      {
        name: "eof-eol.txt",
        initial: "one\ntwo\n",
        at: "after",
        text: "TAIL",
        want: "one\ntwo\nTAIL\n",
        line: 1,
      },
      {
        name: "eof-noeol.txt",
        initial: "one\ntwo",
        at: "after",
        text: "TAIL",
        want: "one\ntwo\nTAIL",
        line: 1,
      },
    ] as const;
    for (const one of cases) {
      await withTempFile(one.name, one.initial, async ({ cwd, path }) => {
        const harness = setupIntegrationTest(cwd);
        const anchors = await anchorsOf(harness, one.name);
        await harness.editTool.execute("e", {
          file: one.name,
          edits: [
            {
              anchor_from: anchors[one.line]!,
              anchor_to: anchors[one.line]!,
              text: one.text,
              at: one.at,
            },
          ],
        });
        expect(await readFile(path, "utf-8"), one.name).toBe(one.want);
      });
    }
  });

  it("keeps a mixed-at batch atomic when one placement target is multi-line", async () => {
    await withTempFile("place-atomic.txt", "a\nb\nc\n", async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const anchors = await anchorsOf(harness, "place-atomic.txt");
      let message = "";
      try {
        await harness.editTool.execute("e", {
          file: "place-atomic.txt",
          edits: [
            { anchor_from: anchors[0]!, anchor_to: anchors[0]!, text: "OK", at: "before" },
            { anchor_from: anchors[1]!, anchor_to: anchors[2]!, text: "BAD", at: "after" },
          ],
        });
        expect.unreachable();
      } catch (error) {
        message = String((error as Error).message);
      }
      expect(message).toContain("single-line target span");
      expect(await readFile(path, "utf-8")).toBe("a\nb\nc\n");
    });
  });
});
