import { describe, expect, it } from "vitest";
import { normalizeRequest } from "../../src/contract.js";

describe("normalizeRequest", () => {
  it("returns non-record input as-is", () => {
    expect(normalizeRequest("string")).toBe("string");
    expect(normalizeRequest(null)).toBe(null);
    expect(normalizeRequest(42)).toBe(42);
    expect(normalizeRequest(undefined)).toBe(undefined);
  });

  it("returns object input unchanged when no normalization needed", () => {
    const input = {
      path: "src/main.ts",
      anchor_from: "aB3",
      anchor_to: "aB3",
      text: "new",
    };
    const result = normalizeRequest(input);
    expect(result).toEqual(input);
  });

  it("normalizes file_path to path", () => {
    const input = {
      file_path: "test.txt",
      anchor_from: "AAA",
      anchor_to: "BBB",
      text: "new",
    };
    const result = normalizeRequest(input) as Record<string, unknown>;
    expect(result.path).toBe("test.txt");
    expect(result.file_path).toBeUndefined();
  });

  it("does not overwrite existing path with file_path", () => {
    const input = {
      path: "original.txt",
      file_path: "alias.txt",
      anchor_from: "AAA",
      anchor_to: "BBB",
      text: "new",
    };
    const result = normalizeRequest(input) as Record<string, unknown>;
    expect(result.path).toBe("original.txt");
  });

  it("ignores file_path when path is already a string", () => {
    const input = {
      path: "src/main.ts",
      file_path: "other.ts",
    };
    const result = normalizeRequest(input) as Record<string, unknown>;
    expect(result.path).toBe("src/main.ts");
    expect(result.file_path).toBe("other.ts");
  });

  it("preserves other fields", () => {
    const input = {
      path: "test.txt",
      anchor_from: "AAA",
      anchor_to: "BBB",
      text: "new",
      custom: "value",
    };
    const result = normalizeRequest(input) as Record<string, unknown>;
    expect(result.custom).toBe("value");
  });

  it("does not mutate the original input", () => {
    const input = {
      file_path: "src/main.ts",
      anchor_from: "AAA",
      anchor_to: "BBB",
      text: "x",
    };
    const originalFilePath = input.file_path;
    const originalNewContent = input.text;
    normalizeRequest(input);
    expect(input.file_path).toBe(originalFilePath);
    expect(input.text).toBe(originalNewContent);
  });
});

describe("normalizeRequest — top-level shape", () => {
  it("keeps anchor_from/anchor_to and text at top level", () => {
    const input = {
      path: "test.txt",
      anchor_from: "AAA",
      anchor_to: "BBB",
      text: "new line",
    };
    const result = normalizeRequest(input) as Record<string, unknown>;
    expect(result.anchor_from).toEqual("AAA");
    expect(result.anchor_to).toEqual("BBB");
    expect(result.text).toEqual("new line");
  });

  it("handles flat format with file_path alias", () => {
    const input = {
      file_path: "src/main.ts",
      anchor_from: "AAA",
      anchor_to: "BBB",
      text: "new",
    };
    const result = normalizeRequest(input) as Record<string, unknown>;
    expect(result.path).toBe("src/main.ts");
    expect(result.anchor_from).toEqual("AAA");
    expect(result.anchor_to).toEqual("BBB");
  });

  it("does not mutate the original flat-format input", () => {
    const input = {
      path: "test.txt",
      anchor_from: "AAA",
      anchor_to: "BBB",
      text: "new",
    };
    const origFrom = input.anchor_from;
    const origTo = input.anchor_to;
    const origNc = input.text;
    normalizeRequest(input);
    expect(input.anchor_from).toBe(origFrom);
    expect(input.anchor_to).toBe(origTo);
    expect(input.text).toBe(origNc);
  });
});
