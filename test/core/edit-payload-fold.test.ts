import { describe, expect, it } from "vitest";

import { assertEditRequest, editRequestFrom, normalizeRequest } from "../../src/contract.js";
import { buildEditTool } from "../../src/tool-edit.js";
import { localIO } from "../../src/fs-bridge.js";
import { FsSandboxController } from "../../src/sandbox.js";
import { validateJsonSchemaValue } from "@deepseek-ai/dsh-tools";

/**
 * Named-object payload fold battery (A4, mirrors upstream's fold battery).
 * The taught shape is { file, edits: [{ anchor_from, anchor_to, text }] };
 * legacy tuples, legacy root keys and legacy item keys fold pre-validation.
 */
describe("edit payload fold (named-object + legacy)", () => {
  it("tuple items fold to named objects", () => {
    const req = editRequestFrom({ file: "a.txt", edits: [["h1", "h2", "x"]] });
    expect(req).toEqual({
      file: "a.txt",
      edits: [{ anchor_from: "h1", anchor_to: "h2", text: "x" }],
      mode: "general",
      dry_run: false,
    });
  });

  it("path folds to file, and file is preferred over path", () => {
    expect(editRequestFrom({ path: "a.txt", edits: [["h1", "h2", "x"]] })?.file).toBe("a.txt");
    expect(
      editRequestFrom({ file: "f.txt", path: "a.txt", edits: [["h1", "h2", "x"]] })?.file,
    ).toBe("f.txt");
    expect(editRequestFrom({ file_path: "g.txt", edits: [["h1", "h2", "x"]] })?.file).toBe("g.txt");
  });

  it("legacy item keys fold to the named triple", () => {
    const req = editRequestFrom({
      file: "a.txt",
      edits: [{ remove_from: "h1", remove_to: "h2", replacement_text: "x" }],
    });
    expect(req?.edits).toEqual([{ anchor_from: "h1", anchor_to: "h2", text: "x" }]);
  });

  it("mixed old/new keys are rejected", () => {
    expect(
      editRequestFrom({
        file: "a.txt",
        edits: [{ anchor_from: "h1", anchor_to: "h2", replacement_text: "x" }],
      }),
    ).toBeUndefined();
    expect(() =>
      assertEditRequest(
        normalizeRequest({
          file: "a.txt",
          edits: [{ anchor_from: "h1", anchor_to: "h2", replacement_text: "x" }],
        }),
      ),
    ).toThrow(/E_BAD_PAYLOAD/);
  });

  it("extra item keys are rejected", () => {
    expect(
      editRequestFrom({
        file: "a.txt",
        edits: [{ anchor_from: "h1", anchor_to: "h2", text: "x", extra: 1 }],
      }),
    ).toBeUndefined();
  });

  it("2- and 4-position tuples are rejected", () => {
    expect(editRequestFrom({ file: "a.txt", edits: [["h1", "h2"]] as any })).toBeUndefined();
    expect(
      editRequestFrom({ file: "a.txt", edits: [["h1", "h2", "x", "y"]] as any }),
    ).toBeUndefined();
    expect(() =>
      assertEditRequest(normalizeRequest({ file: "a.txt", edits: [["h1", "h2"]] as any })),
    ).toThrow(/E_BAD_PAYLOAD/);
  });

  it("mode folding and validation are unchanged", () => {
    expect(
      editRequestFrom({ file: "a.txt", edits: [["h1", "h2", "x"]], mode: "literal" })?.mode,
    ).toBe("literal");
    expect(editRequestFrom({ file: "a.txt", edits: [["h1", "h2", "x"]] })?.mode).toBe("general");
    expect(
      editRequestFrom({ file: "a.txt", edits: [["h1", "h2", "x"]], mode: "verbatim" }),
    ).toBeUndefined();
  });

  it("normalizeRequest returns schema-ready folded objects", () => {
    expect(
      normalizeRequest({
        path: "a.txt",
        edits: [["h1", "h2", "x"], { remove_from: "h3", remove_to: "h4", replacement_text: "y" }],
      }),
    ).toEqual({
      file: "a.txt",
      edits: [
        { anchor_from: "h1", anchor_to: "h2", text: "x" },
        { anchor_from: "h3", anchor_to: "h4", text: "y" },
      ],
      mode: "general",
      dry_run: false,
    });
  });

  it("assertEditRequest names the new shape", () => {
    const good = normalizeRequest({
      file: "a.txt",
      edits: [{ anchor_from: "h1", anchor_to: "h2", text: "x" }],
    });
    expect(() => assertEditRequest(good)).not.toThrow();
    expect(() => assertEditRequest({ file: "a.txt", edits: [["h1", "h2"]] as any })).toThrow(
      /E_BAD_PAYLOAD/,
    );
  });

  it("declared edits items admit named objects and legacy tuples (A3)", async () => {
    const tool = buildEditTool(
      localIO() as any,
      new FsSandboxController({ fs: {}, get: () => undefined } as any),
    );
    const params = tool.parameters as any;
    const named = {
      file: "f.ts",
      edits: [{ anchor_from: "a", anchor_to: "a", text: "b" }],
    };
    const tuple = { file: "f.ts", edits: [["a", "a", "b"]] };
    expect(validateJsonSchemaValue(params, named)).toEqual([]);
    expect(validateJsonSchemaValue(params, tuple)).toEqual([]);
    expect(params.properties.edits.items.oneOf[0].additionalProperties).toBe(false);
    expect(params.properties.file.oneOf[1]).toEqual({ type: "null" });
    expect(
      validateJsonSchemaValue(params, {
        file: "f.ts",
        edits: [{ anchor_from: "a", anchor_to: "a", replacement_text: "b" }],
      }).length,
    ).toBeGreaterThan(0);
    expect(() =>
      assertEditRequest(
        normalizeRequest({
          file: "f.ts",
          edits: [{ anchor_from: "a", anchor_to: "a", replacement_text: "b" }],
        }),
      ),
    ).toThrow(/E_BAD_PAYLOAD/);
  });
});
