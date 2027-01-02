/**
 * The closed vocabulary of note labels: the lowercase LSP 3.17 `SymbolKind` names in protocol
 * order, plus the six extensions the protocol cannot express honestly (`arrow`, `impl`, `trait`,
 * `typeAlias` for code items; `section` and `paragraph` for prose). A raw grammar node type is
 * never a member, so an unmatched node declines instead of inventing a label.
 *
 * Display stays lowercase because the note is model-facing prose, not a protocol symbol; the two
 * camel-case members render as `enum member` and `type parameter`.
 * Ref: docs/adr/0065-read-chrome-leading-annotations-leased-outline-rows-and-the-fold-gate.md
 * @module dsh-better-edit/selection-note/span-kind
 */

/** The 26 lowercase LSP 3.17 `SymbolKind` spellings, in protocol order. */
const LSP_SPAN_KINDS = [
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
] as const;

/** Concepts LSP 3.17 cannot express without lying; deliberately not mapped to a protocol kind. */
export const EXTENSION_SPAN_KINDS = [
  "arrow",
  "impl",
  "trait",
  "section",
  "paragraph",
  "typeAlias",
] as const;

/**
 * Every member, in union order. `SpanKind` derives from this one list, so
 * the runtime guard can never silently reject a valid kind.
 */
export const SPAN_KINDS = [...LSP_SPAN_KINDS, ...EXTENSION_SPAN_KINDS] as const;

export type SpanKind = (typeof SPAN_KINDS)[number];

/** Runtime guard for the seam: a provider cannot smuggle a raw node type into a note. */
export function isSpanKind(value: unknown): value is SpanKind {
  return typeof value === "string" && (SPAN_KINDS as readonly string[]).includes(value);
}

/** The model-facing note label; the union keeps the protocol spelling. */
export function spanKindLabel(kind: SpanKind): string {
  if (kind === "enumMember") return "enum member";
  if (kind === "typeParameter") return "type parameter";
  if (kind === "typeAlias") return "typeAlias";
  return kind.toLowerCase();
}

/** One language's grammar-node-type to note-kind data table. */
export type SpanKindTable = Readonly<Record<string, SpanKind>>;
