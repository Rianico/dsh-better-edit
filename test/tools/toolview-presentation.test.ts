/**
 * #246: the persisted presentation contract. `edit` and `read` carry their semantic payload on the
 * canonical output value, so `output.presentationMeta(args, value)` can project a lossless card
 * source with no filesystem access. These tests pin that projection, then pin that the narrowers a
 * slot view runs on COLD REPLAY decline anything unrecognised instead of throwing.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { type JsonSchemaNode, validateJsonSchemaValue } from "@deepseek-ai/dsh-tools";
import { buildEditTool } from "../../src/tool-edit.js";
import { buildReadTool } from "../../src/tool-read.js";
import { localIO } from "../../src/fs-bridge.js";
import { initHasher } from "../../src/hashline/index.js";
import {
  PRESENTATION_META_VERSION,
  capReadLine,
  narrowEditPresentation,
  narrowReadPresentation,
} from "../../src/presentation-meta.js";
import { makeExec, makeTestSandbox, withTempFile } from "../support/fixtures.js";

beforeAll(async () => {
  await initHasher();
});

const HASH_SEP = "│";

/** The one anchor each rendered row carries, keyed by the row's content. */
function anchorsIn(text: string): Map<string, string> {
  const anchors = new Map<string, string>();
  for (const line of text.split("\n")) {
    const sep = line.indexOf(HASH_SEP);
    if (sep === -1) continue;
    anchors.set(line.slice(sep + 1), line.slice(0, sep));
  }
  return anchors;
}

/**
 * `defineTool` hands back the erased `ToolDefinition` (`execute` returns `unknown`), so the canonical
 * value is read through this local view of the declared output contract.
 */
interface CardTool {
  execute(args: unknown, exec: unknown): Promise<Card>;
  output: {
    schema: JsonSchemaNode;
    presentationMeta(args: unknown, value: Card): unknown;
  };
}

interface Card {
  text: string;
  presentation: unknown;
}

/** Call the tool's own projector, as the harness does once per successful call. */
function projectMeta(tool: CardTool, args: unknown, value: Card): unknown {
  return tool.output.presentationMeta(args, value);
}

function anchorOf(anchors: Map<string, string>, content: string): string {
  const anchor = anchors.get(content);
  if (anchor === undefined) throw new Error(`no served row for ${JSON.stringify(content)}`);
  return anchor;
}

describe("toolview presentation — the canonical value carries the card source", () => {
  it("an edit projects its per-file diff and the versioned meta", async () => {
    await withTempFile("t.txt", "a\nb\nc\n", async ({ cwd }) => {
      const io = localIO();
      const read = buildReadTool(io) as unknown as CardTool;
      const edit = buildEditTool(io, makeTestSandbox()) as unknown as CardTool;
      const execFor = makeExec(cwd, "test-session");

      const readValue = await read.execute({ path: "t.txt" }, execFor({ path: "t.txt" }));
      const anchors = anchorsIn(readValue.text);
      const middle = anchorOf(anchors, "b");
      const args = {
        file: "t.txt",
        edits: [{ anchor_from: middle, anchor_to: middle, replace_with: "X" }],
      };

      const value = await edit.execute(args, execFor(args));
      expect(
        validateJsonSchemaValue(edit.output.schema, value, "value"),
        "the real canonical edit value passes the tool's declared output schema",
      ).toEqual([]);
      expect(narrowEditPresentation(projectMeta(edit, args, value))).toEqual({
        diffs: [{ path: "t.txt", oldText: "a\nb\nc\n", newText: "a\nX\nc\n" }],
        presentationMeta: { version: 1, kind: "diff" },
      });
    });
  });

  it("an all-noop edit projects an empty diff list rather than nothing", async () => {
    await withTempFile("t.txt", "a\nb\nc\n", async ({ cwd }) => {
      const io = localIO();
      const read = buildReadTool(io) as unknown as CardTool;
      const edit = buildEditTool(io, makeTestSandbox()) as unknown as CardTool;
      const execFor = makeExec(cwd, "test-session");

      const readValue = await read.execute({ path: "t.txt" }, execFor({ path: "t.txt" }));
      const middle = anchorOf(anchorsIn(readValue.text), "b");
      const args = {
        file: "t.txt",
        edits: [{ anchor_from: middle, anchor_to: middle, replace_with: "b" }],
      };

      const value = await edit.execute(args, execFor(args));
      expect(narrowEditPresentation(projectMeta(edit, args, value))).toEqual({
        diffs: [],
        presentationMeta: { version: 1, kind: "diff" },
      });
    });
  });

  it("a read projects its label, numbered rows and total line count", async () => {
    await withTempFile("t.txt", "a\nb\nc\n", async ({ cwd }) => {
      const io = localIO();
      const read = buildReadTool(io) as unknown as CardTool;
      const args = { path: "t.txt" };

      const value = await read.execute(args, makeExec(cwd, "test-session")(args));
      expect(
        validateJsonSchemaValue(read.output.schema, value, "value"),
        "the real canonical read value passes the tool's declared output schema",
      ).toEqual([]);
      expect(narrowReadPresentation(projectMeta(read, args, value))).toEqual({
        label: "t.txt",
        lines: [
          { number: 1, text: "a" },
          { number: 2, text: "b" },
          { number: 3, text: "c" },
        ],
        totalLines: 3,
        presentationMeta: { version: 1, kind: "read" },
      });
    });
  });

  it("a read derives the language from the file extension", async () => {
    await withTempFile("t.ts", "const a = 1;\n", async ({ cwd }) => {
      const io = localIO();
      const read = buildReadTool(io) as unknown as CardTool;
      const args = { path: "t.ts" };

      const value = await read.execute(args, makeExec(cwd, "test-session")(args));
      expect(
        validateJsonSchemaValue(read.output.schema, value, "value"),
        "the real canonical read value passes the tool's declared output schema",
      ).toEqual([]);
      expect(narrowReadPresentation(projectMeta(read, args, value))).toEqual({
        label: "t.ts",
        lines: [{ number: 1, text: "const a = 1;" }],
        totalLines: 1,
        lang: "ts",
        presentationMeta: { version: 1, kind: "read" },
      });
    });
  });

  it("a read derives yaml from the yaml extension", async () => {
    await withTempFile("t.yaml", "a: 1\n", async ({ cwd }) => {
      const io = localIO();
      const read = buildReadTool(io) as unknown as CardTool;
      const args = { path: "t.yaml" };

      const value = await read.execute(args, makeExec(cwd, "test-session")(args));
      expect(narrowReadPresentation(projectMeta(read, args, value))).toEqual({
        label: "t.yaml",
        lines: [{ number: 1, text: "a: 1" }],
        totalLines: 1,
        lang: "yaml",
        presentationMeta: { version: 1, kind: "read" },
      });
    });
  });

  it("an empty file projects no content rows", async () => {
    await withTempFile("empty.txt", "", async ({ cwd }) => {
      const io = localIO();
      const read = buildReadTool(io) as unknown as CardTool;
      const args = { path: "empty.txt" };

      const value = await read.execute(args, makeExec(cwd, "test-session")(args));
      expect(narrowReadPresentation(projectMeta(read, args, value))).toEqual({
        label: "empty.txt",
        lines: [],
        totalLines: 0,
        presentationMeta: { version: 1, kind: "read" },
      });
    });
  });

  it("the enforced output schema admits the canonical value and demands the card source", () => {
    const read = buildReadTool(localIO()) as unknown as CardTool;
    const edit = buildEditTool(localIO(), makeTestSandbox()) as unknown as CardTool;
    const readValue = {
      text: "row",
      presentation: {
        label: "t.txt",
        totalLines: 1,
        lines: [{ number: 1, text: "a" }],
        presentationMeta: { version: 1, kind: "read" },
      },
    };
    const editValue = {
      text: "diff",
      presentation: {
        diffs: [{ path: "t.txt", oldText: "a\n", newText: "b\n" }],
        presentationMeta: { version: 1, kind: "diff" },
      },
    };
    const createValue = {
      text: "diff",
      presentation: {
        diffs: [{ path: "t.txt", oldText: null, newText: "x\n" }],
        presentationMeta: { version: 1, kind: "diff" },
      },
    };

    expect(validateJsonSchemaValue(read.output.schema, readValue, "value")).toEqual([]);
    expect(validateJsonSchemaValue(edit.output.schema, editValue, "value")).toEqual([]);
    expect(
      validateJsonSchemaValue(edit.output.schema, createValue, "value"),
      "the create arm (oldText null) is admitted too",
    ).toEqual([]);
    expect(
      validateJsonSchemaValue(read.output.schema, { text: "row" }, "value").length,
    ).toBeGreaterThan(0);
    expect(
      validateJsonSchemaValue(edit.output.schema, { text: "diff" }, "value").length,
    ).toBeGreaterThan(0);
  });

  it("replayed metadata round-trips through JSON and still narrows", async () => {
    await withTempFile("t.txt", "a\nb\nc\n", async ({ cwd }) => {
      const io = localIO();
      const read = buildReadTool(io) as unknown as CardTool;
      const edit = buildEditTool(io, makeTestSandbox()) as unknown as CardTool;
      const execFor = makeExec(cwd, "test-session");

      const readArgs = { path: "t.txt" };
      const readValue = await read.execute(readArgs, execFor(readArgs));
      const readMeta = projectMeta(read, readArgs, readValue);
      const replayedRead = JSON.parse(JSON.stringify(readMeta));
      expect(replayedRead, "the read card source survives a JSON round trip").toEqual(readMeta);
      expect(narrowReadPresentation(replayedRead), "the replayed read card narrows").toEqual(
        narrowReadPresentation(readMeta),
      );

      const middle = anchorOf(anchorsIn(readValue.text), "b");
      const editArgs = {
        file: "t.txt",
        edits: [{ anchor_from: middle, anchor_to: middle, replace_with: "X" }],
      };
      const editMeta = projectMeta(edit, editArgs, await edit.execute(editArgs, execFor(editArgs)));
      const replayedEdit = JSON.parse(JSON.stringify(editMeta));
      expect(replayedEdit, "the edit card source survives a JSON round trip").toEqual(editMeta);
      expect(narrowEditPresentation(replayedEdit), "the replayed edit card narrows").toEqual(
        narrowEditPresentation(editMeta),
      );
    });
  });
});

describe("toolview presentation — the cold-replay narrowers decline, never throw", () => {
  const editCard = {
    diffs: [{ path: "t.txt", oldText: "a\n", newText: "b\n" }],
    presentationMeta: { version: 1, kind: "diff" as const },
  };
  const readCard = {
    label: "t.txt",
    lines: [{ number: 1, text: "a" }],
    totalLines: 1,
    presentationMeta: { version: 1, kind: "read" as const },
  };

  it("declares version 1 as the one known version", () => {
    expect(PRESENTATION_META_VERSION).toBe(1);
  });

  it("caps an over-long row on a code-point boundary", () => {
    expect(capReadLine("abc", 3)).toBe("abc");
    expect(capReadLine("abc", 2)).toBe("ab");
    expect(capReadLine("ééé", 5), "a 2-byte code point is either whole or absent").toBe("éé");
    expect(capReadLine("a😀b", 5), "a surrogate pair is never split").toBe("a😀");
    expect(capReadLine("😀", 3), "a code point wider than the cap yields nothing").toBe("");
  });

  it("accepts the two known shapes", () => {
    expect(narrowEditPresentation(editCard)).toEqual(editCard);
    expect(narrowReadPresentation(readCard)).toEqual(readCard);
  });

  it("accepts the null-oldText create arm", () => {
    const createCard = {
      diffs: [{ path: "t.txt", oldText: null, newText: "x\n" }],
      presentationMeta: { version: 1, kind: "diff" as const },
    };
    expect(narrowEditPresentation(createCard)).toEqual(createCard);
  });

  it("declines non-records and wrong kinds without throwing", () => {
    for (const input of [null, undefined, 42, "card", [], true]) {
      expect(narrowEditPresentation(input)).toBeUndefined();
      expect(narrowReadPresentation(input)).toBeUndefined();
    }
    expect(narrowEditPresentation({ ...editCard, presentationMeta: undefined })).toBeUndefined();
    expect(narrowReadPresentation({ ...readCard, presentationMeta: "read" })).toBeUndefined();
    expect(
      narrowEditPresentation({ ...editCard, presentationMeta: { version: 1, kind: "read" } }),
    ).toBeUndefined();
    expect(
      narrowReadPresentation({ ...readCard, presentationMeta: { version: 1, kind: "diff" } }),
    ).toBeUndefined();
  });

  it("declines an unknown or future version instead of guessing", () => {
    for (const version of [0, 2, 99, "1", null]) {
      expect(
        narrowEditPresentation({ ...editCard, presentationMeta: { version, kind: "diff" } }),
      ).toBeUndefined();
      expect(
        narrowReadPresentation({ ...readCard, presentationMeta: { version, kind: "read" } }),
      ).toBeUndefined();
    }
  });

  it("declines malformed content fields", () => {
    expect(narrowEditPresentation({ ...editCard, diffs: "no" })).toBeUndefined();
    expect(
      narrowEditPresentation({ ...editCard, diffs: [{ path: 1, oldText: "", newText: "" }] }),
    ).toBeUndefined();
    expect(
      narrowEditPresentation({ ...editCard, diffs: [{ path: "t", oldText: 2, newText: "" }] }),
    ).toBeUndefined();
    expect(
      narrowEditPresentation({ ...editCard, diffs: [{ path: "t", oldText: null, newText: 3 }] }),
    ).toBeUndefined();

    expect(narrowReadPresentation({ ...readCard, lines: null })).toBeUndefined();
    expect(narrowReadPresentation({ ...readCard, label: 7 })).toBeUndefined();
    expect(narrowReadPresentation({ ...readCard, totalLines: -1 })).toBeUndefined();
    expect(narrowReadPresentation({ ...readCard, totalLines: 1.5 })).toBeUndefined();
    expect(narrowReadPresentation({ ...readCard, lang: 3 })).toBeUndefined();
    expect(
      narrowReadPresentation({ ...readCard, lines: [{ number: 0, text: "a" }] }),
    ).toBeUndefined();
    expect(
      narrowReadPresentation({ ...readCard, lines: [{ number: 1, text: 2 }] }),
    ).toBeUndefined();
  });

  it("contains a throwing getter instead of letting it escape", () => {
    const hostileEdit = {
      get diffs() {
        throw new Error("boom");
      },
      presentationMeta: { version: 1, kind: "diff" },
    };
    expect(() => narrowEditPresentation(hostileEdit)).not.toThrow();
    expect(narrowEditPresentation(hostileEdit)).toBeUndefined();

    const hostileRead = {
      label: "t.txt",
      get lines() {
        throw new Error("boom");
      },
      totalLines: 1,
      presentationMeta: { version: 1, kind: "read" },
    };
    expect(() => narrowReadPresentation(hostileRead)).not.toThrow();
    expect(narrowReadPresentation(hostileRead)).toBeUndefined();
  });

  it("declines a card whose content fields are missing entirely", () => {
    expect(narrowEditPresentation({ diffs: [], presentationMeta: undefined })).toBeUndefined();
    expect(narrowReadPresentation({ presentationMeta: readCard.presentationMeta })).toBeUndefined();
  });
});
