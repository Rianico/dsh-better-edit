/**
 * Go vocabulary for the shared scope-decoration walk.
 * Go doc comments are the `//` (or block comment) run at column 0 directly above a declaration.
 * A receiver method is a `method_declaration`, so the node table already labels it `method`.
 * @module dsh-better-edit/selection-note/go-decoration
 */

import type { SyntaxNodeLike } from "./ast-span.js";
import type { DecorationSpec } from "./scope-decoration.js";
import type { SpanKindTable } from "./span-kind.js";

/** Go scope nodes and their note kinds; type declarations use `typeAlias`. */
export const GO_SPAN_KINDS = {
  function_declaration: "function",
  method_declaration: "method",
  type_declaration: "typeAlias",
  type_alias: "typeAlias",
  type_spec: "typeAlias",
} as const satisfies SpanKindTable;

/** A grouped type declaration has no name; its single spec, or the requested spec, carries it. */
function goName(node: SyntaxNodeLike): string | undefined {
  const named = node.childForFieldName?.("name");
  if (typeof named?.text === "string" && named.text.trim() !== "") return named.text.trim();
  if (node.type !== "type_declaration") return undefined;
  const specs = node.namedChildren.filter(
    (child) => child.type === "type_alias" || child.type === "type_spec",
  );
  return specs.length === 1 ? goName(specs[0]!) : undefined;
}

export const GO_DECORATION: DecorationSpec = {
  kinds: GO_SPAN_KINDS,
  docCommentTypes: new Set(["comment"]),
  isDocComment: (node) => {
    if (node.startPosition.column !== 0) return false;
    const text = node.text?.trimStart() ?? "";
    return text.startsWith("//") || text.startsWith("/*");
  },
  wrapperTypes: new Set(),
  assignmentNodeTypes: new Set(),
  assignmentWrapperTypes: new Set(),
  transparentTypes: new Set(),
  decorationTypes: new Set(),
  nameField: "name",
  nameOf: goName,
};
