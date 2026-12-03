/**
 * #246: the persisted presentation contract. `edit` and `read` carry their semantic payload on the
 * canonical output value, so `output.presentationMeta(args, value)` can project a lossless card
 * source with no filesystem access. These tests pin that projection (v2: the rows the model read,
 * the relative and absolute path, the per-file counts, and the coded warnings), then pin that the
 * narrowers a slot view runs on COLD REPLAY decline anything unrecognised instead of throwing.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { isAbsolute } from "node:path";
import { type JsonSchemaNode, validateJsonSchemaValue } from "@deepseek-ai/dsh-tools";
import { buildEditTool } from "../../src/tool-edit.js";
import { buildReadTool } from "../../src/tool-read.js";
import { genDiff } from "../../src/edit-diff.js";
import { localIO } from "../../src/fs-bridge.js";
import { ANCHOR_LEN, HASH_SEP, initHasher } from "../../src/hashline/index.js";
import {
  PRESENTATION_META_VERSION,
  capReadLine,
  narrowEditPresentation,
  narrowReadPresentation,
} from "../../src/presentation-meta.js";
import type { DiffHunk, EditRow } from "../../src/presentation-meta.js";
import { makeExec, makeTestSandbox, withTempFile } from "../support/fixtures.js";

beforeAll(async () => {
  await initHasher();
});

const BLANK_GUTTER = " ".repeat(ANCHOR_LEN);

/** The one anchor each served row carries, keyed by the row's content. */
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
 * Render rows back to the diff text the model read: a `fold` row's `text` IS the whole notice line,
 * and every other row is `marker + (anchor ?? four blanks) + │ + text`.
 */
function renderRows(rows: readonly EditRow[]): string {
  return rows
    .map((row) =>
      row.marker === "fold"
        ? row.text
        : `${row.marker}${row.anchor ?? BLANK_GUTTER}${HASH_SEP}${row.text}`,
    )
    .join("\n");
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

/** A landed two-row hunk: the shape every narrower test below varies one field at a time. */
const HUNK: DiffHunk = {
  path: "t.txt",
  absolutePath: "/tmp/t.txt",
  oldText: "a\n",
  newText: "b\n",
  rows: [
    { marker: "-", anchor: "6Yqm", text: "a" },
    { marker: "+", anchor: "Zq3v", text: "b" },
  ],
  added: 1,
  removed: 1,
};

/** A valid v2 hunk with one field replaced, so a decline test isolates that field. */
function hunkWith(overrides: Record<string, unknown>): unknown {
  return { ...HUNK, ...overrides };
}

describe("toolview presentation — the canonical value carries the card source", () => {
  it("an edit narrows to rows, dryRun, warnings and the per-file counts with a relative path", async () => {
    await withTempFile("t.txt", "a\nb\nc\n", async ({ cwd }) => {
      const io = localIO();
      const read = buildReadTool(io) as unknown as CardTool;
      const edit = buildEditTool(io, makeTestSandbox()) as unknown as CardTool;
      const execFor = makeExec(cwd, "test-session");

      const readValue = await read.execute({ path: "t.txt" }, execFor({ path: "t.txt" }));
      const middle = anchorOf(anchorsIn(readValue.text), "b");
      const args = {
        file: "t.txt",
        edits: [{ anchor_from: middle, anchor_to: middle, text: "X" }],
      };

      const value = await edit.execute(args, execFor(args));
      expect(
        validateJsonSchemaValue(edit.output.schema, value, "value"),
        "the real canonical edit value passes the tool's declared output schema",
      ).toEqual([]);
      const narrowed = narrowEditPresentation(projectMeta(edit, args, value));
      expect(narrowed).toBeDefined();
      const [hunk] = narrowed!.diffs;
      expect(hunk!.path, "the card's chip is workspace-relative").toBe("t.txt");
      expect(isAbsolute(hunk!.absolutePath), "the link target is absolute").toBe(true);
      expect(hunk!.absolutePath.endsWith("/t.txt")).toBe(true);
      expect(hunk!.oldText).toBe("a\nb\nc\n");
      expect(hunk!.newText).toBe("a\nX\nc\n");
      expect(hunk!.added).toBe(1);
      expect(hunk!.removed).toBe(1);
      expect(hunk!.rows.length).toBeGreaterThan(0);
      expect(narrowed!.presentationMeta).toEqual({
        version: PRESENTATION_META_VERSION,
        kind: "diff",
        dryRun: false,
        warnings: { count: 0, codes: [] },
      });
    });
  });

  it("carries genDiff's own rows, which render back to the diff the model read", async () => {
    await withTempFile("t.txt", "a\nb\nc\n", async ({ cwd }) => {
      const io = localIO();
      const read = buildReadTool(io) as unknown as CardTool;
      const edit = buildEditTool(io, makeTestSandbox()) as unknown as CardTool;
      const execFor = makeExec(cwd, "test-session");

      const before = await read.execute({ path: "t.txt" }, execFor({ path: "t.txt" }));
      const middle = anchorOf(anchorsIn(before.text), "b");
      const args = {
        file: "t.txt",
        edits: [{ anchor_from: middle, anchor_to: middle, text: "X" }],
      };
      const value = await edit.execute(args, execFor(args));
      const after = await read.execute({ path: "t.txt" }, execFor({ path: "t.txt" }));

      const oldHashes = ["a", "b", "c"].map((line) => anchorOf(anchorsIn(before.text), line));
      const newHashes = ["a", "X", "c"].map((line) => anchorOf(anchorsIn(after.text), line));
      const expected = genDiff("a\nb\nc\n", "a\nX\nc\n", 1, newHashes, oldHashes);

      const [hunk] = narrowEditPresentation(projectMeta(edit, args, value))!.diffs;
      expect(hunk!.rows, "the card source is the diff projection's own rows").toEqual(
        expected.rows,
      );
      expect(renderRows(hunk!.rows), "the rows rebuild the raw diff string").toBe(expected.diff);
      expect(value.text, "and the rebuilt string is the diff the model actually read").toContain(
        `--- t.txt ---\n${expected.diff}`,
      );
    });
  });

  it("renders a long run as anchorless notice rows instead of per-line rows", async () => {
    const content = Array.from({ length: 12 }, (_, i) => `l${i + 1}`).join("\n") + "\n";
    await withTempFile("t.txt", content, async ({ cwd }) => {
      const io = localIO();
      const read = buildReadTool(io) as unknown as CardTool;
      const edit = buildEditTool(io, makeTestSandbox()) as unknown as CardTool;
      const execFor = makeExec(cwd, "test-session");

      const before = await read.execute({ path: "t.txt" }, execFor({ path: "t.txt" }));
      const anchors = anchorsIn(before.text);
      const args = {
        file: "t.txt",
        edits: [
          {
            anchor_from: anchorOf(anchors, "l3"),
            anchor_to: anchorOf(anchors, "l9"),
            text: "X",
          },
        ],
      };
      const value = await edit.execute(args, execFor(args));

      const [hunk] = narrowEditPresentation(projectMeta(edit, args, value))!.diffs;
      const folds = hunk!.rows.filter((row) => row.marker === "fold");
      expect(
        folds.map((row) => row.text),
        "the edge and the deleted run are each one verbatim notice line",
      ).toEqual([" ...", " - ... [3 lines deleted] ..."]);
      expect(hunk!.rows.length).toBe(9);
      expect(
        hunk!.rows.every((row) => row.marker !== "fold" || row.anchor === undefined),
        "a fold names no line, so it never carries an anchor",
      ).toBe(true);
      expect(hunk!.added).toBe(1);
      expect(hunk!.removed).toBe(7);
      expect(value.text).toContain(`--- t.txt ---\n${renderRows(hunk!.rows)}`);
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
        edits: [{ anchor_from: middle, anchor_to: middle, text: "b" }],
      };

      const value = await edit.execute(args, execFor(args));
      expect(
        narrowEditPresentation(projectMeta(edit, args, value)),
        "the noop notice carries no [W_*] code, but it is still a counted notice line",
      ).toEqual({
        diffs: [],
        presentationMeta: {
          version: PRESENTATION_META_VERSION,
          kind: "diff",
          dryRun: false,
          warnings: { count: 1, codes: [] },
        },
      });
    });
  });

  it("a dry_run edit projects dryRun true and no row anchor at all", async () => {
    await withTempFile("t.txt", "a\nb\nc\n", async ({ cwd }) => {
      const io = localIO();
      const read = buildReadTool(io) as unknown as CardTool;
      const edit = buildEditTool(io, makeTestSandbox()) as unknown as CardTool;
      const execFor = makeExec(cwd, "test-session");

      const before = await read.execute({ path: "t.txt" }, execFor({ path: "t.txt" }));
      const anchors = anchorsIn(before.text);
      const middle = anchorOf(anchors, "b");
      const args = {
        file: "t.txt",
        dry_run: true,
        edits: [{ anchor_from: middle, anchor_to: middle, text: "X" }],
      };

      const value = await edit.execute(args, execFor(args));
      const narrowed = narrowEditPresentation(projectMeta(edit, args, value));
      expect(narrowed, "a dry-run card still narrows").toBeDefined();
      expect(narrowed!.presentationMeta.dryRun).toBe(true);
      const [hunk] = narrowed!.diffs;
      expect(hunk!.rows.length).toBeGreaterThan(0);
      expect(
        hunk!.rows.every((row) => row.anchor === undefined),
        "a preview serves nothing, so no row may claim an anchor",
      ).toBe(true);
      expect(
        value.text,
        "the model-facing text still keeps the context anchors the rows drop",
      ).toContain(` ${anchorOf(anchors, "a")}${HASH_SEP}a`);
    });
  });

  it("counts the coded warnings the result carried without opening the text", async () => {
    await withTempFile("t.txt", "a\nb\nc\nd\ne\nf\n", async ({ cwd }) => {
      const io = localIO();
      const read = buildReadTool(io) as unknown as CardTool;
      const edit = buildEditTool(io, makeTestSandbox()) as unknown as CardTool;
      const execFor = makeExec(cwd, "test-session");

      const head = await read.execute(
        { path: "t.txt", windows: [{ offset: 1, limit: 2 }] },
        execFor({ path: "t.txt" }),
      );
      const tail = await read.execute(
        { path: "t.txt", windows: [{ offset: 5, limit: 2 }] },
        execFor({ path: "t.txt" }),
      );
      const anchors = new Map([...anchorsIn(head.text), ...anchorsIn(tail.text)]);
      const args = {
        file: "t.txt",
        edits: [
          {
            anchor_from: anchorOf(anchors, "a"),
            anchor_to: anchorOf(anchors, "f"),
            text: "X",
          },
        ],
      };

      const value = await edit.execute(args, execFor(args));
      expect(
        value.text,
        "reading only the edges left lines 3-4 unserved, so the applied edit discloses them",
      ).toContain("[W_UNSERVED_INTERIOR]");
      const narrowed = narrowEditPresentation(projectMeta(edit, args, value));
      expect(narrowed!.presentationMeta.warnings).toEqual({
        count: 1,
        codes: ["W_UNSERVED_INTERIOR"],
      });
      const [hunk] = narrowed!.diffs;
      expect(
        hunk!.rows.filter((row) => row.marker === "-" && row.anchor === undefined),
        "the rows replaced unseen carry no anchor",
      ).toHaveLength(2);
      expect(value.text).toContain(`--- t.txt ---\n${renderRows(hunk!.rows)}`);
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
        presentationMeta: { version: PRESENTATION_META_VERSION, kind: "read" },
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
        presentationMeta: { version: PRESENTATION_META_VERSION, kind: "read" },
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
        presentationMeta: { version: PRESENTATION_META_VERSION, kind: "read" },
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
        presentationMeta: { version: PRESENTATION_META_VERSION, kind: "read" },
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
        presentationMeta: { version: PRESENTATION_META_VERSION, kind: "read" },
      },
    };
    const presentationMeta = {
      version: PRESENTATION_META_VERSION,
      kind: "diff",
      dryRun: false,
      warnings: { count: 1, codes: ["W_UNSERVED_INTERIOR"] },
    };
    const editValue = {
      text: "diff",
      presentation: {
        diffs: [HUNK],
        presentationMeta,
      },
    };
    const createValue = {
      text: "diff",
      presentation: {
        diffs: [{ ...HUNK, oldText: null, removed: 0 }],
        presentationMeta,
      },
    };
    const rowslessValue = {
      text: "diff",
      presentation: {
        diffs: [{ path: "t.txt", absolutePath: "/tmp/t.txt", oldText: "a\n", newText: "b\n" }],
        presentationMeta,
      },
    };

    expect(validateJsonSchemaValue(read.output.schema, readValue, "value")).toEqual([]);
    expect(validateJsonSchemaValue(edit.output.schema, editValue, "value")).toEqual([]);
    expect(
      validateJsonSchemaValue(edit.output.schema, createValue, "value"),
      "the create arm (oldText null) is admitted too",
    ).toEqual([]);
    expect(
      validateJsonSchemaValue(edit.output.schema, rowslessValue, "value").length,
      "a hunk without the card's rows is refused",
    ).toBeGreaterThan(0);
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
        edits: [{ anchor_from: middle, anchor_to: middle, text: "X" }],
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
    diffs: [HUNK],
    presentationMeta: {
      version: PRESENTATION_META_VERSION,
      kind: "diff" as const,
      dryRun: false,
      warnings: { count: 0, codes: [] as string[] },
    },
  };
  const readCard = {
    label: "t.txt",
    lines: [{ number: 1, text: "a" }],
    totalLines: 1,
    presentationMeta: { version: PRESENTATION_META_VERSION, kind: "read" as const },
  };

  it("declares version 2 as the one known version", () => {
    expect(PRESENTATION_META_VERSION).toBe(2);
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
      diffs: [hunkWith({ oldText: null, removed: 0 })],
      presentationMeta: editCard.presentationMeta,
    };
    expect(narrowEditPresentation(createCard)).toEqual(createCard);
  });

  it("declines the v1 record even when it carries the v2 hunk fields", () => {
    expect(
      narrowEditPresentation({ diffs: [HUNK], presentationMeta: { version: 1, kind: "diff" } }),
      "the version gate decides alone: the payload is right, the version is not",
    ).toBeUndefined();
    expect(
      narrowReadPresentation({ ...readCard, presentationMeta: { version: 1, kind: "read" } }),
    ).toBeUndefined();
  });

  it("declines non-records and wrong kinds without throwing", () => {
    for (const input of [null, undefined, 42, "card", [], true]) {
      expect(narrowEditPresentation(input)).toBeUndefined();
      expect(narrowReadPresentation(input)).toBeUndefined();
    }
    expect(narrowEditPresentation({ ...editCard, presentationMeta: undefined })).toBeUndefined();
    expect(narrowReadPresentation({ ...readCard, presentationMeta: "read" })).toBeUndefined();
    expect(
      narrowEditPresentation({
        ...editCard,
        presentationMeta: { version: PRESENTATION_META_VERSION, kind: "read" },
      }),
    ).toBeUndefined();
    expect(
      narrowReadPresentation({
        ...readCard,
        presentationMeta: { version: PRESENTATION_META_VERSION, kind: "diff" },
      }),
    ).toBeUndefined();
  });

  it("declines an unknown or future version instead of guessing", () => {
    for (const version of [0, 3, 99, "2", null]) {
      expect(
        narrowEditPresentation({ ...editCard, presentationMeta: { version, kind: "diff" } }),
      ).toBeUndefined();
      expect(
        narrowReadPresentation({ ...readCard, presentationMeta: { version, kind: "read" } }),
      ).toBeUndefined();
    }
  });

  it("declines a dry-run card whose row still carries an anchor", () => {
    const dryCard = {
      diffs: [HUNK],
      presentationMeta: { ...editCard.presentationMeta, dryRun: true },
    };
    expect(
      narrowEditPresentation(dryCard),
      "a preview serves nothing, so an anchored row is malformed",
    ).toBeUndefined();
  });

  it("declines a fold row that carries an anchor", () => {
    const foldCard = {
      diffs: [
        hunkWith({
          rows: [
            { marker: "fold", anchor: "6Yqm", text: " ..." },
            { marker: "+", anchor: "Zq3v", text: "b" },
          ],
        }),
      ],
      presentationMeta: editCard.presentationMeta,
    };
    expect(
      narrowEditPresentation(foldCard),
      "a fold names no line, so an anchor on one is malformed",
    ).toBeUndefined();
  });

  it("declines malformed content fields", () => {
    expect(narrowEditPresentation({ ...editCard, diffs: "no" })).toBeUndefined();
    expect(narrowEditPresentation({ ...editCard, diffs: [hunkWith({ path: 1 })] })).toBeUndefined();
    expect(
      narrowEditPresentation({ ...editCard, diffs: [hunkWith({ absolutePath: 1 })] }),
    ).toBeUndefined();
    expect(
      narrowEditPresentation({ ...editCard, diffs: [hunkWith({ oldText: 2 })] }),
    ).toBeUndefined();
    expect(
      narrowEditPresentation({ ...editCard, diffs: [hunkWith({ oldText: null, newText: 3 })] }),
    ).toBeUndefined();
    expect(
      narrowEditPresentation({ ...editCard, diffs: [hunkWith({ rows: "no" })] }),
    ).toBeUndefined();
    expect(
      narrowEditPresentation({
        ...editCard,
        diffs: [hunkWith({ rows: [{ marker: "?", text: "b" }] })],
      }),
      "an unknown marker is not a row",
    ).toBeUndefined();
    expect(
      narrowEditPresentation({ ...editCard, diffs: [hunkWith({ rows: [{ marker: "+" }] })] }),
      "a row without text is not a row",
    ).toBeUndefined();
    expect(
      narrowEditPresentation({
        ...editCard,
        diffs: [hunkWith({ rows: [{ marker: "+", anchor: 3, text: "b" }] })],
      }),
    ).toBeUndefined();
    expect(
      narrowEditPresentation({ ...editCard, diffs: [hunkWith({ added: -1 })] }),
    ).toBeUndefined();
    expect(
      narrowEditPresentation({ ...editCard, diffs: [hunkWith({ removed: 1.5 })] }),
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
      presentationMeta: editCard.presentationMeta,
    };
    expect(() => narrowEditPresentation(hostileEdit)).not.toThrow();
    expect(narrowEditPresentation(hostileEdit)).toBeUndefined();

    const hostileRead = {
      label: "t.txt",
      get lines() {
        throw new Error("boom");
      },
      totalLines: 1,
      presentationMeta: readCard.presentationMeta,
    };
    expect(() => narrowReadPresentation(hostileRead)).not.toThrow();
    expect(narrowReadPresentation(hostileRead)).toBeUndefined();
  });

  it("declines a card whose content fields are missing entirely", () => {
    expect(narrowEditPresentation({ diffs: [], presentationMeta: undefined })).toBeUndefined();
    expect(narrowReadPresentation({ presentationMeta: readCard.presentationMeta })).toBeUndefined();
  });
});
