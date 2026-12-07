import { readFile } from "node:fs/promises";

import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import { describe, expect, it } from "vitest";

import { assertReadRequest, assertUndoRequest, editRequestFrom } from "../../src/contract.js";
import { localIO } from "../../src/fs-bridge.js";
import { buildEditTool } from "../../src/tool-edit.js";
import { buildReadTool } from "../../src/tool-read.js";
import { buildStrReplaceEditorTool } from "../../src/tool-str-replace-editor.js";
import { buildUndoTool } from "../../src/tool-undo.js";
import { makeExec, makeTestSandbox, withTempFile } from "../support/fixtures.js";

type Args = Record<string, unknown>;
type RawTool = { execute: (args: never, exec: ToolRunContext) => Promise<unknown> };
type ContractAccepts = (payload: Args) => boolean;

interface ToolCase {
  name: string;
  build: () => RawTool;
  requiredRoot: string[];
  full: Args;
  aliases?: Args[];
  contractAccepts?: ContractAccepts;
}

const EDIT_ITEM = [{ anchor_from: "aB3", anchor_to: "cD4", text: "x" }];

const CASES: ToolCase[] = [
  {
    name: "edit",
    build: () => buildEditTool(localIO(), makeTestSandbox()),
    requiredRoot: ["file", "edits"],
    full: { file: "t.txt", edits: EDIT_ITEM },
    aliases: [
      { path: "t.txt", edits: EDIT_ITEM },
      { file_path: "t.txt", edits: EDIT_ITEM },
    ],
    contractAccepts: (payload) => editRequestFrom(payload) !== undefined,
  },
  {
    name: "read",
    build: () => buildReadTool(localIO()),
    requiredRoot: ["path"],
    full: { path: "t.txt" },
    aliases: [{ file_path: "t.txt" }],
    contractAccepts: (payload) => {
      try {
        assertReadRequest(payload);
        return true;
      } catch {
        return false;
      }
    },
  },
  {
    name: "undo_last_edit",
    build: () => buildUndoTool(localIO(), makeTestSandbox()),
    requiredRoot: ["path"],
    full: { path: "t.txt" },
    contractAccepts: (payload) => {
      try {
        assertUndoRequest(payload);
        return true;
      } catch {
        return false;
      }
    },
  },
  {
    name: "str_replace_editor",
    build: () => buildStrReplaceEditorTool(localIO(), makeTestSandbox()),
    requiredRoot: ["command", "path"],
    full: { command: "view", path: "t.txt" },
  },
];

async function gateOutcome(tool: RawTool, payload: Args, cwd: string): Promise<string | undefined> {
  try {
    await tool.execute(payload as never, makeExec(cwd)(payload) as unknown as ToolRunContext);
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code ?? (error as Error).name;
  }
}

function without(payload: Args, key: string): Args {
  const copy = { ...payload };
  delete copy[key];
  return copy;
}

describe("wire root requiredness mirrors contract admission", () => {
  for (const spec of CASES) {
    it(`${spec.name} — the host gate rejects each missing required root`, async () => {
      await withTempFile("t.txt", "a\nb\nc\n", async ({ cwd }) => {
        const tool = spec.build();
        for (const key of spec.requiredRoot) {
          expect(await gateOutcome(tool, without(spec.full, key), cwd)).toBe("INVALID_ARGS");
        }
        expect(await gateOutcome(tool, spec.full, cwd)).not.toBe("INVALID_ARGS");
        for (const alias of spec.aliases ?? []) {
          expect(await gateOutcome(tool, alias, cwd)).not.toBe("INVALID_ARGS");
        }
      });
    });

    if (spec.contractAccepts) {
      const accepts = spec.contractAccepts;
      it(`${spec.name} — the contract refuses each key the host gate requires`, () => {
        for (const key of spec.requiredRoot) {
          expect(accepts(without(spec.full, key))).toBe(false);
        }
        expect(accepts(spec.full)).toBe(true);
      });
    }
  }
});

describe("raw-definition alias mutation", () => {
  it("mutates the named file through the path alias", async () => {
    await withTempFile("t.txt", "a\nb\nc\n", async ({ cwd, path }) => {
      const io = localIO();
      const exec = makeExec(cwd)({}) as unknown as ToolRunContext;
      const read = buildReadTool(io);
      const readValue = (await read.execute({ path: "t.txt" } as never, exec)) as { text: string };
      const anchor = readValue.text
        .split("\n")
        .find((line) => line.includes("│b"))!
        .split("│")[0]!;

      const edit = buildEditTool(io, makeTestSandbox());
      await edit.execute({ path: "t.txt", edits: [[anchor, anchor, "B"]] } as never, exec);

      expect(await readFile(path, "utf-8")).toBe("a\nB\nc\n");
    });
  });
});
