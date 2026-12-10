/**
 * Rust vocabulary for the shared scope-decoration walk.
 *
 * Outer attributes and line or block doc comments are siblings of the item, so the shared
 * leading-sibling walk attaches them. Impl and trait methods are ordinary function nodes; the
 * spec only relabels them as methods. Impl and trait nodes carry their name in `type`.
 * @module dsh-better-edit/selection-note/rust-decoration
 */

import type { SyntaxNodeLike } from "./ast-span.js";
import type { DecorationSpec } from "./scope-decoration.js";
import type { SpanKind, SpanKindTable } from "./span-kind.js";

function isOwnerMethod(node: SyntaxNodeLike): boolean {
  const list = node.parent;
  if (list?.type !== "declaration_list") return false;
  const owner = list.parent;
  return owner?.type === "impl_item" || owner?.type === "trait_item";
}

/** Rust scope nodes and their note kinds; impl/trait and type items use extensions. */
export const RUST_SPAN_KINDS = {
  function_item: "function",
  function_signature_item: "function",
  impl_item: "impl",
  trait_item: "trait",
  type_item: "typeAlias",
} as const satisfies SpanKindTable;

function rustName(node: SyntaxNodeLike): string | undefined {
  const named = node.childForFieldName?.("name") ?? node.childForFieldName?.("type");
  if (typeof named?.text !== "string" || named.text.trim() === "") return undefined;
  return named.text.trim();
}

function isDocComment(node: SyntaxNodeLike): boolean {
  const text = node.text?.trimStart() ?? "";
  if (text.startsWith("///") && !text.startsWith("////")) return true;
  return text.startsWith("/**") && text.length > 3 && text[3] !== "*" && text[3] !== "/";
}

export const RUST_DECORATION: DecorationSpec = {
  kinds: RUST_SPAN_KINDS,
  docCommentTypes: new Set(["line_comment", "block_comment"]),
  isDocComment,
  wrapperTypes: new Set(),
  assignmentNodeTypes: new Set(),
  assignmentWrapperTypes: new Set(),
  transparentTypes: new Set(),
  decorationTypes: new Set(["attribute_item"]),
  nameField: "name",
  nameOf: rustName,
  kindOf: (node): SpanKind | undefined => (isOwnerMethod(node) ? "method" : undefined),
};
