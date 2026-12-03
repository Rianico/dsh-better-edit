import { readFile, writeFile } from "node:fs/promises";
import { beforeAll, describe, expect, it } from "vitest";

import { editRequestFrom } from "../../src/contract.js";
import { initHasher } from "../../src/hashline/index.js";
import { PRESENTATION_META_VERSION, narrowEditPresentation } from "../../src/presentation-meta.js";
import { buildEditTool } from "../../src/tool-edit.js";
import { localIO } from "../../src/fs-bridge.js";
import { DomainError } from "../../src/domain-errors.js";
import {
  getText,
  makeExec,
  makeTestSandbox,
  setupIntegrationTest,
  withTempBytes,
  withTempFile,
} from "../support/fixtures.js";

/**
 * E2 (#262, spec #260): `text_ref` copy against the edit's own file.
 *
 * Wire arms are pure; engine arms drive the real read/edit tools over temp files
 * so the byte result and the refusal envelope are observed, not mocked.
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

function anchorFor(text: string, content: string): string {
  const row = text.split("\n").find((line) => line.includes("│") && line.split("│")[1] === content);
  if (row === undefined) throw new Error(`no served row for ${JSON.stringify(content)}`);
  return row.split("│")[0]!;
}

async function anchorsOf(
  harness: ReturnType<typeof setupIntegrationTest>,
  name: string,
): Promise<string[]> {
  const text = getText(await harness.readTool.execute("read", { path: name }));
  return rowAnchors(text);
}

function contextAnchorFor(message: string, content: string): string {
  const row = message.split("\n").find((line) => line.endsWith(`│${content}`));
  if (row === undefined) throw new Error(`no echo row for ${JSON.stringify(content)}`);
  return row.split("│")[0]!.split(":").pop()!.trim();
}

describe("text_ref wire — exactly one payload", () => {
  it("folds a same-file copy reference", () => {
    expect(
      editRequestFrom({
        file: "a.txt",
        edits: [
          {
            anchor_from: "h1",
            anchor_to: "h2",
            text_ref: { anchor_from: "r1", anchor_to: "r2", mode: "copy" },
          },
        ],
      })?.edits,
    ).toEqual([
      {
        anchor_from: "h1",
        anchor_to: "h2",
        text_ref: { anchor_from: "r1", anchor_to: "r2", mode: "copy" },
      },
    ]);
  });

  it("keeps an explicit same-file reference", () => {
    expect(
      editRequestFrom({
        file: "a.txt",
        edits: [
          {
            anchor_from: "h1",
            anchor_to: "h2",
            text_ref: { anchor_from: "r1", anchor_to: "r2", file: "a.txt", mode: "copy" },
          },
        ],
      })?.edits,
    ).toEqual([
      {
        anchor_from: "h1",
        anchor_to: "h2",
        text_ref: { anchor_from: "r1", anchor_to: "r2", file: "a.txt", mode: "copy" },
      },
    ]);
  });

  it("refuses both payloads, neither payload, and malformed references", () => {
    const both = {
      file: "a.txt",
      edits: [
        {
          anchor_from: "h1",
          anchor_to: "h2",
          text: "x",
          text_ref: { anchor_from: "r1", anchor_to: "r2", mode: "copy" },
        },
      ],
    };
    expect(editRequestFrom(both)).toBeUndefined();
    const neither = {
      file: "a.txt",
      edits: [{ anchor_from: "h1", anchor_to: "h2" }],
    };
    expect(editRequestFrom(neither)).toBeUndefined();
    for (const text_ref of [
      { anchor_from: "r1", anchor_to: "r2" },
      { anchor_from: "r1", anchor_to: "r2", mode: "move" },
      { anchor_from: "r1", anchor_to: "r2", mode: "copy", file: "" },
      { anchor_from: "r1", anchor_to: "r2", mode: "copy", extra: 1 },
      { anchor_from: "r1", anchor_to: "r2", mode: "copy", file: null },
      "copy",
    ]) {
      expect(
        editRequestFrom({
          file: "a.txt",
          edits: [{ anchor_from: "h1", anchor_to: "h2", text_ref }],
        }),
        JSON.stringify(text_ref),
      ).toBeUndefined();
    }
  });

  it("refuses a null text_ref without folding it to absent", () => {
    expect(
      editRequestFrom({
        file: "a.txt",
        edits: [{ anchor_from: "h1", anchor_to: "h2", text_ref: null }],
      }),
    ).toBeUndefined();
  });
});

describe("text_ref engine — same-file copy", () => {
  it("round-trips the referenced bytes through the target", async () => {
    await withTempFile("copy-basic.txt", "a1\na2\na3\na4\n", async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const anchors = await anchorsOf(harness, "copy-basic.txt");
      await harness.editTool.execute("copy", {
        file: "copy-basic.txt",
        edits: [
          {
            anchor_from: anchors[3]!,
            anchor_to: anchors[3]!,
            text_ref: { anchor_from: anchors[0]!, anchor_to: anchors[1]!, mode: "copy" },
          },
        ],
      });
      expect(await readFile(path, "utf-8")).toBe("a1\na2\na3\na1\na2\n");
    });
  });

  it("splices a copy with at before", async () => {
    await withTempFile("copy-before.txt", "a\nb\nc\n", async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const anchors = await anchorsOf(harness, "copy-before.txt");
      await harness.editTool.execute("copy", {
        file: "copy-before.txt",
        edits: [
          {
            anchor_from: anchors[2]!,
            anchor_to: anchors[2]!,
            at: "before",
            text_ref: { anchor_from: anchors[0]!, anchor_to: anchors[0]!, mode: "copy" },
          },
        ],
      });
      expect(await readFile(path, "utf-8")).toBe("a\nb\na\nc\n");
    });
  });

  it("is byte-exact over CRLF with no trailing newline", async () => {
    const before = Buffer.from("a\r\nb\r\nc", "utf-8");
    await withTempBytes("copy-crlf.txt", before, async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const anchors = await anchorsOf(harness, "copy-crlf.txt");
      await harness.editTool.execute("copy", {
        file: "copy-crlf.txt",
        edits: [
          {
            anchor_from: anchors[2]!,
            anchor_to: anchors[2]!,
            text_ref: { anchor_from: anchors[0]!, anchor_to: anchors[0]!, mode: "copy" },
          },
        ],
      });
      expect(await readFile(path)).toEqual(Buffer.from("a\r\nb\r\na", "utf-8"));
    });
  });

  it("copies an all-blank span without losing a line", async () => {
    await withTempFile("copy-blank.txt", "x\n\n\ny\n", async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const anchors = await anchorsOf(harness, "copy-blank.txt");
      await harness.editTool.execute("copy", {
        file: "copy-blank.txt",
        edits: [
          {
            anchor_from: anchors[3]!,
            anchor_to: anchors[3]!,
            text_ref: { anchor_from: anchors[1]!, anchor_to: anchors[2]!, mode: "copy" },
          },
        ],
      });
      expect(await readFile(path, "utf-8")).toBe("x\n\n\n\n\n");
    });
  });

  it("a stale reference refuses with rows and the retry works without a re-read", async () => {
    await withTempFile("copy-stale.txt", "left\nmiddle\nright\ntail\n", async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const first = getText(await harness.readTool.execute("read", { path: "copy-stale.txt" }));
      const target = anchorFor(first, "tail");
      const refFrom = anchorFor(first, "left");
      const refTo = anchorFor(first, "right");

      await writeFile(path, "left\nexternal\nright\ntail\n", "utf-8");

      let message = "";
      try {
        await harness.editTool.execute("copy", {
          file: "copy-stale.txt",
          edits: [
            {
              anchor_from: target,
              anchor_to: target,
              text_ref: { anchor_from: refFrom, anchor_to: refTo, mode: "copy" },
            },
          ],
        });
        expect.unreachable();
      } catch (error) {
        message = String((error as Error).message);
      }
      expect(message).toContain("[E_STALE_RANGE]");
      expect(message).toContain("│");
      expect(await readFile(path, "utf-8")).toBe("left\nexternal\nright\ntail\n");

      const echoLeft = anchorFor(message, "left");
      const echoExternal = anchorFor(message, "external");
      await harness.editTool.execute("retry", {
        file: "copy-stale.txt",
        edits: [
          {
            anchor_from: target,
            anchor_to: target,
            text_ref: { anchor_from: echoLeft, anchor_to: echoExternal, mode: "copy" },
          },
        ],
      });
      expect(await readFile(path, "utf-8")).toBe("left\nexternal\nright\nleft\nexternal\n");
    });
  });

  it("naming another file refuses with E_BAD_PAYLOAD and writes nothing", async () => {
    await withTempFile("copy-main.txt", "a\nb\n", async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      await writeFile(`${cwd}/copy-other.txt`, "x\ny\n", "utf-8");
      const anchors = await anchorsOf(harness, "copy-main.txt");
      const other = await anchorsOf(harness, "copy-other.txt");
      let message = "";
      try {
        await harness.editTool.execute("copy", {
          file: "copy-main.txt",
          edits: [
            {
              anchor_from: anchors[1]!,
              anchor_to: anchors[1]!,
              text_ref: {
                anchor_from: other[0]!,
                anchor_to: other[0]!,
                file: "copy-other.txt",
                mode: "copy",
              },
            },
          ],
        });
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(DomainError);
        expect((error as DomainError).code).toBe("E_BAD_PAYLOAD");
        message = String((error as Error).message);
      }
      expect(message).toContain("[E_BAD_PAYLOAD]");
      expect(message).toContain("text_ref");
      expect(await readFile(path, "utf-8")).toBe("a\nb\n");
      expect(await readFile(`${cwd}/copy-other.txt`, "utf-8")).toBe("x\ny\n");
    });
  });

  it("mode cut refuses with E_BAD_PAYLOAD and writes nothing", async () => {
    await withTempFile("copy-cut.txt", "a\nb\nc\n", async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const anchors = await anchorsOf(harness, "copy-cut.txt");
      let message = "";
      try {
        await harness.editTool.execute("copy", {
          file: "copy-cut.txt",
          edits: [
            {
              anchor_from: anchors[2]!,
              anchor_to: anchors[2]!,
              text_ref: { anchor_from: anchors[0]!, anchor_to: anchors[0]!, mode: "cut" },
            },
          ],
        });
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(DomainError);
        expect((error as DomainError).code).toBe("E_BAD_PAYLOAD");
        message = String((error as Error).message);
      }
      expect(message).toContain("[E_BAD_PAYLOAD]");
      expect(message).toContain('"cut"');
      expect(await readFile(path, "utf-8")).toBe("a\nb\nc\n");
    });
  });

  it("carries one diff hunk and replays the same card cold", async () => {
    await withTempFile("copy-card.txt", "a\nb\nc\n", async ({ cwd }) => {
      const harness = setupIntegrationTest(cwd);
      const anchors = await anchorsOf(harness, "copy-card.txt");
      const io = localIO();
      const edit = buildEditTool(io, makeTestSandbox()) as unknown as {
        execute(args: unknown, exec: unknown): Promise<{ text: string; presentation: unknown }>;
        output: { presentationMeta(args: unknown, value: unknown): unknown };
      };
      const execFor = makeExec(cwd, "test-session");
      const args = {
        file: "copy-card.txt",
        edits: [
          {
            anchor_from: anchors[2]!,
            anchor_to: anchors[2]!,
            text_ref: { anchor_from: anchors[0]!, anchor_to: anchors[1]!, mode: "copy" },
          },
        ],
      };
      const value = await edit.execute(args, execFor(args));
      const projected = edit.output.presentationMeta(args, value);
      expect(narrowEditPresentation(projected)).toEqual({
        diffs: [{ path: "copy-card.txt", oldText: "a\nb\nc\n", newText: "a\nb\na\nb\n" }],
        presentationMeta: { version: PRESENTATION_META_VERSION, kind: "diff" },
      });
      expect(PRESENTATION_META_VERSION).toBe(1);
      const replayed = JSON.parse(JSON.stringify(projected));
      expect(narrowEditPresentation(replayed)).toEqual(narrowEditPresentation(projected));
    });
  });

  it("copies a whole-file span without inserting a blank line", async () => {
    await withTempFile("copy-whole-ref.txt", "a\nb\nc\n", async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const anchors = await anchorsOf(harness, "copy-whole-ref.txt");
      await harness.editTool.execute("copy", {
        file: "copy-whole-ref.txt",
        edits: [
          {
            anchor_from: anchors[0]!,
            anchor_to: anchors[0]!,
            text_ref: { anchor_from: anchors[0]!, anchor_to: anchors[2]!, mode: "copy" },
          },
        ],
      });
      expect(await readFile(path, "utf-8")).toBe("a\nb\nc\nb\nc\n");
    });
  });

  it("copies onto a whole-file target instead of refusing E_EMPTY_RANGE", async () => {
    await withTempFile("copy-whole-target.txt", "a\nb\nc\n", async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const anchors = await anchorsOf(harness, "copy-whole-target.txt");
      await harness.editTool.execute("whole", {
        file: "copy-whole-target.txt",
        edits: [
          {
            anchor_from: anchors[0]!,
            anchor_to: anchors[2]!,
            text_ref: { anchor_from: anchors[0]!, anchor_to: anchors[0]!, mode: "copy" },
          },
        ],
      });
      expect(await readFile(path, "utf-8")).toBe("a\n");
    });
    await withTempFile("copy-whole-target-text.txt", "a\nb\nc\n", async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const anchors = await anchorsOf(harness, "copy-whole-target-text.txt");
      await harness.editTool.execute("whole", {
        file: "copy-whole-target-text.txt",
        edits: [{ anchor_from: anchors[0]!, anchor_to: anchors[2]!, text: "z" }],
      });
      expect(await readFile(path, "utf-8")).toBe("z\n");
    });
  });

  it("copies a multi-line span byte-exact over CRLF", async () => {
    const before = Buffer.from("a\r\nb\r\nc\r\n", "utf-8");
    await withTempBytes("copy-crlf-multi.txt", before, async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const anchors = await anchorsOf(harness, "copy-crlf-multi.txt");
      await harness.editTool.execute("copy", {
        file: "copy-crlf-multi.txt",
        edits: [
          {
            anchor_from: anchors[2]!,
            anchor_to: anchors[2]!,
            text_ref: { anchor_from: anchors[0]!, anchor_to: anchors[1]!, mode: "copy" },
          },
        ],
      });
      expect(await readFile(path)).toEqual(Buffer.from("a\r\nb\r\na\r\nb\r\n", "utf-8"));
    });
  });

  it("renders one diff hunk for a two-item same-file call", async () => {
    await withTempFile("copy-two.txt", "a\nb\nc\nd\n", async ({ cwd }) => {
      const harness = setupIntegrationTest(cwd);
      const anchors = await anchorsOf(harness, "copy-two.txt");
      const io = localIO();
      const edit = buildEditTool(io, makeTestSandbox()) as unknown as {
        execute(args: unknown, exec: unknown): Promise<{ text: string; presentation: unknown }>;
        output: { presentationMeta(args: unknown, value: unknown): unknown };
      };
      const execFor = makeExec(cwd, "test-session");
      const args = {
        file: "copy-two.txt",
        edits: [
          {
            anchor_from: anchors[3]!,
            anchor_to: anchors[3]!,
            text_ref: { anchor_from: anchors[0]!, anchor_to: anchors[0]!, mode: "copy" },
          },
          {
            anchor_from: anchors[2]!,
            anchor_to: anchors[2]!,
            text_ref: { anchor_from: anchors[1]!, anchor_to: anchors[1]!, mode: "copy" },
          },
        ],
      };
      const value = await edit.execute(args, execFor(args));
      const projected = edit.output.presentationMeta(args, value);
      const narrowed = narrowEditPresentation(projected);
      expect(narrowed?.diffs).toHaveLength(1);
      expect(narrowed?.diffs[0]).toEqual({
        path: "copy-two.txt",
        oldText: "a\nb\nc\nd\n",
        newText: "a\nb\nb\na\n",
      });
    });
  });

  it("a malformed text_ref anchor rejects the batch envelope with item attribution and writes nothing", async () => {
    await withTempFile("copy-batch-malformed.txt", "a\nb\nc\nd\n", async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const anchors = await anchorsOf(harness, "copy-batch-malformed.txt");
      let message = "";
      try {
        await harness.editTool.execute("copy", {
          file: "copy-batch-malformed.txt",
          edits: [
            {
              anchor_from: anchors[3]!,
              anchor_to: anchors[3]!,
              text_ref: { anchor_from: anchors[0]!, anchor_to: anchors[0]!, mode: "copy" },
            },
            {
              anchor_from: anchors[2]!,
              anchor_to: anchors[2]!,
              text_ref: { anchor_from: "not a hash!!", anchor_to: anchors[1]!, mode: "copy" },
            },
          ],
        });
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(DomainError);
        expect((error as DomainError).code).toBe("E_BATCH_ABORT");
        message = String((error as Error).message);
      }
      expect(message).toMatch(
        /^\[TO MODEL\] \[E_BATCH_ABORT\] Batch rejected: 1 of 2 edits failed; nothing was written\.$/m,
      );
      expect(message).toContain("- edits[1] (copy-batch-malformed.txt) [E_MALFORMED_ANCHOR]:");
      expect(await readFile(path, "utf-8")).toBe("a\nb\nc\nd\n");
    });
  });

  it("a stale target refuses with rows and the retry works without a re-read", async () => {
    await withTempFile("copy-stale-target.txt", "a\nb\nc\nd\n", async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const first = getText(
        await harness.readTool.execute("read", { path: "copy-stale-target.txt" }),
      );
      const targetFrom = anchorFor(first, "c");
      const targetTo = anchorFor(first, "d");
      const refFrom = anchorFor(first, "a");
      const refTo = anchorFor(first, "b");
      await writeFile(path, "a\nb\nc\nzzz\n", "utf-8");

      let message = "";
      try {
        await harness.editTool.execute("copy", {
          file: "copy-stale-target.txt",
          edits: [
            {
              anchor_from: targetFrom,
              anchor_to: targetTo,
              text_ref: { anchor_from: refFrom, anchor_to: refTo, mode: "copy" },
            },
          ],
        });
        expect.unreachable();
      } catch (error) {
        message = String((error as Error).message);
      }
      expect(message).toContain("[E_STALE_ANCHOR]");
      expect(message).toContain("│");
      expect(await readFile(path, "utf-8")).toBe("a\nb\nc\nzzz\n");

      const echoTargetFrom = contextAnchorFor(message, "c");
      const echoTargetTo = contextAnchorFor(message, "zzz");
      await harness.editTool.execute("retry", {
        file: "copy-stale-target.txt",
        edits: [
          {
            anchor_from: echoTargetFrom,
            anchor_to: echoTargetTo,
            text_ref: { anchor_from: refFrom, anchor_to: refTo, mode: "copy" },
          },
        ],
      });
      expect(await readFile(path, "utf-8")).toBe("a\nb\na\nb\n");
    });
  });
});
