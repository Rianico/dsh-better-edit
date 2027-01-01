import { describe, expect, it } from "vitest";
import {
  isSpanKind,
  SPAN_KINDS,
  spanKindLabel,
  type SpanKind,
} from "../../src/selection-note/span-kind.js";

/**
 * Completeness pin: the full `SpanKind` vocabulary, spelled out here so a
 * member added to or dropped from `SPAN_KINDS` (the list the union derives
 * from) fails this test instead of silently changing the runtime guard.
 */
const ALL_SPAN_KINDS: readonly SpanKind[] = [
  "file",
  "module",
  "namespace",
  "package",
  "class",
  "method",
  "property",
  "field",
  "constructor",
  "enum",
  "interface",
  "function",
  "variable",
  "constant",
  "string",
  "number",
  "boolean",
  "array",
  "object",
  "key",
  "null",
  "enumMember",
  "struct",
  "event",
  "operator",
  "typeParameter",
  "arrow",
  "impl",
  "trait",
  "section",
  "paragraph",
  "typeAlias",
];

describe("SPAN_KINDS completeness", () => {
  it("is exactly the full SpanKind vocabulary, in order", () => {
    expect([...SPAN_KINDS]).toEqual(ALL_SPAN_KINDS);
  });

  it("admits every member through the runtime guard", () => {
    for (const kind of SPAN_KINDS) expect(isSpanKind(kind)).toBe(true);
  });

  it("rejects non-members", () => {
    expect(isSpanKind("Func")).toBe(false);
    expect(isSpanKind(" function")).toBe(false);
    expect(isSpanKind("")).toBe(false);
    expect(isSpanKind(42)).toBe(false);
    expect(isSpanKind(null)).toBe(false);
    expect(isSpanKind(undefined)).toBe(false);
  });

  it("labels the camel-case members as prose", () => {
    expect(spanKindLabel("enumMember")).toBe("enum member");
    expect(spanKindLabel("typeParameter")).toBe("type parameter");
    expect(spanKindLabel("typeAlias")).toBe("typeAlias");
    expect(spanKindLabel("function")).toBe("function");
  });
});
