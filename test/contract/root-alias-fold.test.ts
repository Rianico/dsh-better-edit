import { describe, expect, it } from "vitest";

import { foldEditRootAliases, foldReadRootAliases } from "../../src/root-alias-fold.js";

describe("foldEditRootAliases", () => {
  it("renames path and file_path to file", () => {
    expect(foldEditRootAliases({ path: "a.ts", edits: [] })).toEqual({ file: "a.ts", edits: [] });
    expect(foldEditRootAliases({ file_path: "b.ts" })).toEqual({ file: "b.ts" });
  });

  it("keeps the documented precedence file > path > file_path", () => {
    expect(foldEditRootAliases({ file: "file.ts", path: "path.ts", file_path: "fp.ts" })).toEqual({
      file: "file.ts",
    });
    expect(foldEditRootAliases({ path: "path.ts", file_path: "fp.ts" })).toEqual({
      file: "path.ts",
    });
  });

  it("carries an explicit null or empty file verbatim, even beside a named alias", () => {
    expect(foldEditRootAliases({ file: null, path: "x.ts" })).toEqual({ file: null });
    expect(foldEditRootAliases({ file: "", path: "x.ts" })).toEqual({ file: "" });
  });

  it("does not mutate frozen arguments", () => {
    const frozen = Object.freeze({ file_path: "x.ts", edits: 1 });
    expect(foldEditRootAliases(frozen)).toEqual({ file: "x.ts", edits: 1 });
    expect(frozen).toEqual({ file_path: "x.ts", edits: 1 });
  });

  it("passes non-record arguments through untouched", () => {
    for (const value of [null, undefined, "x", 3, ["x"]] as const) {
      expect(foldEditRootAliases(value)).toBe(value);
    }
  });

  it("leaves an unnamed record untouched and is idempotent", () => {
    const unnamed = { edits: [] };
    expect(foldEditRootAliases(unnamed)).toBe(unnamed);
    const once = foldEditRootAliases({ path: "x.ts" });
    expect(foldEditRootAliases(once)).toEqual(once);
  });
});

describe("foldReadRootAliases", () => {
  it("renames file_path to path", () => {
    expect(foldReadRootAliases({ file_path: "a.ts", offset: 1 })).toEqual({
      path: "a.ts",
      offset: 1,
    });
  });

  it("keeps an existing string path", () => {
    expect(foldReadRootAliases({ path: "a.ts", file_path: "b.ts" })).toMatchObject({
      path: "a.ts",
    });
  });

  it("does not mutate frozen arguments and passes non-records through", () => {
    const frozen = Object.freeze({ file_path: "x.ts" });
    expect(foldReadRootAliases(frozen)).toEqual({ path: "x.ts" });
    expect(frozen).toEqual({ file_path: "x.ts" });
    const array: readonly unknown[] = ["x"];
    expect(foldReadRootAliases(array)).toBe(array);
  });
});
