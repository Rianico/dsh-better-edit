/**
 * The AST boundary provider: every supported grammar through the shared lazy supply and decoration
 * seams. The provider owns the boundary policy and the per-language handle cache; the grammar cache
 * owns fetch/verify and the runtime owns `web-tree-sitter`. A typed decline keeps "no provider",
 * "grammar unavailable" and "cold grammar" distinguishable at the note seam, while every failure
 * still degrades to the exact requested window.
 * @module dsh-better-edit/selection-note/ast-provider
 */

import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import {
  findEnclosingChain,
  type GrammarHandle,
  type GrammarLanguageLoader,
  type SyntaxNodeLike,
} from "./ast-span.js";
import { discardCachedGrammar, requestGrammar, type GrammarCacheOptions } from "./grammar-cache.js";
import { GRAMMAR_MANIFEST, grammarLanguageForFile } from "./grammar-manifest.js";
import { hasWebTreeSitterRuntime, loadWebTreeSitterGrammar } from "./grammar-runtime.js";
import type { OffsetWindow, SpanDecline, SpanProvider, SpanWindow } from "./provider-contract.js";
import { createScopeDecorator, type ScopeDecorator } from "./scope-decoration.js";
import type { SpanKind, SpanKindTable } from "./span-kind.js";
import { HEADER_CHAIN_MAX_LEVELS } from "./header-name.js";
import { TYPESCRIPT_DECORATION } from "./typescript-decoration.js";
import { PYTHON_DECORATION } from "./python-decoration.js";
import { GO_DECORATION } from "./go-decoration.js";
import { RUST_DECORATION } from "./rust-decoration.js";

interface LanguageScope {
  readonly decorate: ScopeDecorator;
  readonly kinds: SpanKindTable;
}

export const LANGUAGES: Readonly<Record<string, LanguageScope>> = {
  typescript: {
    decorate: createScopeDecorator(TYPESCRIPT_DECORATION),
    kinds: TYPESCRIPT_DECORATION.kinds,
  },
  tsx: {
    decorate: createScopeDecorator(TYPESCRIPT_DECORATION),
    kinds: TYPESCRIPT_DECORATION.kinds,
  },
  python: {
    decorate: createScopeDecorator(PYTHON_DECORATION),
    kinds: PYTHON_DECORATION.kinds,
  },
  go: { decorate: createScopeDecorator(GO_DECORATION), kinds: GO_DECORATION.kinds },
  rust: { decorate: createScopeDecorator(RUST_DECORATION), kinds: RUST_DECORATION.kinds },
};

/** The outline kind set: existing span kinds plus the TypeScript `re-export` row. */
export type OutlineKind = SpanKind | "re-export";

/** One enclosing symbol on an outline row's chain, outermost first, decorated. */
export interface OutlineChainLevel {
  readonly name: string;
  readonly kind: OutlineKind;
  readonly startLine: number;
  readonly endLine: number;
  readonly exported: boolean;
}

/**
 * One outline row: its declaration line and decorated span, visibility, and enclosing chain. The
 * declaration line is the scope node's own start row, never the decorated span start, so leading
 * documentation and decorators never move the row and no text beyond the name is pulled.
 */
export interface OutlineSymbol {
  readonly name: string;
  readonly kind: OutlineKind;
  readonly line: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly exported: boolean;
  readonly chain: readonly OutlineChainLevel[];
  readonly nameCount?: number;
}

/** The AST provider with the outline and prefetch seams; text/markdown providers keep compiling. */
export interface AstSpanProvider extends SpanProvider {
  outline(file: string): Promise<readonly OutlineSymbol[]>;
  readonly runtimeAbsent?: boolean;
  prefetch?(cwd?: string): void | Promise<void>;
}

/**
 * The outline vocabulary, in LSP `SymbolKind` terms plus the TypeScript `typeAlias` and `re-export`
 * rows: containers, executable definitions, top-level constants, type parameters, TypeScript type
 * aliases, and re-export statements. `module` stays out: LSP vocabulary no current table emits.
 */
const OUTLINE_KINDS: ReadonlySet<OutlineKind> = new Set<OutlineKind>([
  "class",
  "interface",
  "struct",
  "enum",
  "namespace",
  "function",
  "method",
  "constructor",
  "constant",
  "typeParameter",
  "typeAlias",
  "re-export",
]);

/** TypeScript-only outline kinds; other languages keep their existing rows. */
const TYPESCRIPT_ONLY_OUTLINE_KINDS: ReadonlySet<OutlineKind> = new Set<OutlineKind>([
  "typeAlias",
  "re-export",
]);
/** Wrappers a TypeScript top-level declaration may hide behind (`export`, `declare`). */
const TS_OUTLINE_WRAPPERS: ReadonlySet<string> = new Set([
  "export_statement",
  "ambient_declaration",
]);

/** File roots across the five languages: `program` (TS/TSX), `source_file` (Go/Rust), `module` (Python). */
const OUTLINE_ROOTS: ReadonlySet<string> = new Set(["program", "source_file", "module"]);

/**
 * Named function values report through their own scope node (`const g = function () {}` is a
 * `function` row), so the declarator must not also claim them as `constant`.
 */
const TS_FUNCTION_VALUES: ReadonlySet<string> = new Set([
  "function_expression",
  "generator_function",
]);

/** The declaration statement a TypeScript declarator belongs to, through export/declare wrappers. */
function tsOutlineStatement(node: SyntaxNodeLike): SyntaxNodeLike | undefined {
  const lexical = node.parent;
  if (lexical === null || lexical === undefined || lexical.type !== "lexical_declaration")
    return undefined;
  if (!/^\s*const\b/.test(lexical.text ?? "")) return undefined;
  if (node.namedChildren.some((child) => TS_FUNCTION_VALUES.has(child.type))) return undefined;
  let current = lexical.parent;
  while (current !== null && current !== undefined && TS_OUTLINE_WRAPPERS.has(current.type)) {
    current = current.parent;
  }
  return current ?? undefined;
}

/** A TypeScript `const` declarator is an outline row only at file or namespace top level. */
function isTopLevelConstDeclarator(node: SyntaxNodeLike): boolean {
  const statement = tsOutlineStatement(node);
  if (statement === undefined) return false;
  if (OUTLINE_ROOTS.has(statement.type)) return true;
  if (statement.type !== "statement_block") return false;
  const owner = statement.parent;
  return owner?.type === "internal_module" || owner?.type === "module";
}

/** One Go `type_spec` covers structs, interfaces, and plain aliases; only the first two are rows. */
function goTypeSpecKind(node: SyntaxNodeLike): SpanKind | undefined {
  let sawInterface = false;
  for (const child of node.namedChildren) {
    if (child.type === "struct_type") return "struct";
    if (child.type === "interface_type") sawInterface = true;
  }
  return sawInterface ? "interface" : undefined;
}

/** A Go `const_spec` is an outline row only directly under a file-level `const` block. */
function isTopLevelGoConst(node: SyntaxNodeLike): boolean {
  const declaration = node.parent;
  if (declaration === null || declaration === undefined || declaration.type !== "const_declaration")
    return false;
  const scope = declaration.parent;
  return scope !== null && scope !== undefined && scope.type === "source_file";
}
function isTypeScriptOutlineLanguage(language: string): boolean {
  return language === "typescript" || language === "tsx";
}

const TS_EXPORT_CLIMB_TYPES: ReadonlySet<string> = new Set([
  "export_statement",
  "ambient_declaration",
  "lexical_declaration",
  "variable_declaration",
  "variable_declarator",
]);

function isExportedTypeScriptNode(node: SyntaxNodeLike): boolean {
  if (node.type === "export_statement") return true;
  let current = node;
  while (current.parent !== null && current.parent !== undefined) {
    const parent = current.parent;
    if (parent.type === "export_statement") return true;
    if (!TS_EXPORT_CLIMB_TYPES.has(parent.type)) return false;
    current = parent;
  }
  return false;
}

function isExportedOutlineNode(node: SyntaxNodeLike, language: string): boolean {
  return isTypeScriptOutlineLanguage(language) && isExportedTypeScriptNode(node);
}

function isReExportStatement(node: SyntaxNodeLike): boolean {
  if (node.type !== "export_statement") return false;
  const named = node.namedChildren;
  if (!named.some((child) => child.type === "string")) return false;
  const isTypeKeywordError = (child: SyntaxNodeLike): boolean =>
    child.type === "ERROR" && (child.text ?? "").trim() === "type";
  if (
    !named.every(
      (child) =>
        child.type === "string" ||
        child.type === "export_clause" ||
        child.type === "namespace_export" ||
        isTypeKeywordError(child),
    )
  ) {
    return false;
  }
  const normalized = (node.text ?? "").replace(/\s+/g, " ").trim();
  if (/^export default\b/.test(normalized)) return false;
  if (named.some((child) => child.type === "export_clause" || child.type === "namespace_export")) {
    return true;
  }
  return normalized === "" || /^export (?:type )?\*/.test(normalized);
}

function reExportNameCount(node: SyntaxNodeLike): number | undefined {
  const clause = node.namedChildren.find((child) => child.type === "export_clause");
  if (clause === undefined) return undefined;
  const count = clause.namedChildren.filter((child) => child.type === "export_specifier").length;
  return count > 0 ? count : undefined;
}

function outlineKindAllowed(kind: OutlineKind, language: string): boolean {
  if (!OUTLINE_KINDS.has(kind)) return false;
  if (TYPESCRIPT_ONLY_OUTLINE_KINDS.has(kind)) return isTypeScriptOutlineLanguage(language);
  return true;
}

/**
 * Contract kinds the per-language decoration tables do not cover, grounded against the pinned
 * grammars: TypeScript `const` declarators, type parameters, and re-exports, Go structs/interfaces
 * and file constants, Rust structs/enums and file constants. Python has no `const` signal in its
 * grammar (every module assignment would qualify), so it ships no supplement in this tranche.
 */
function supplementOutlineKind(language: string, node: SyntaxNodeLike): OutlineKind | undefined {
  switch (language) {
    case "typescript":
    case "tsx": {
      if (node.type === "export_statement" && isReExportStatement(node)) return "re-export";
      if (node.type === "type_parameter") return "typeParameter";
      if (node.type === "variable_declarator" && isTopLevelConstDeclarator(node)) return "constant";
      return undefined;
    }
    case "go": {
      if (node.type === "type_spec") return goTypeSpecKind(node);
      if (node.type === "const_spec" && isTopLevelGoConst(node)) return "constant";
      return undefined;
    }
    case "rust": {
      if (node.type === "struct_item") return "struct";
      if (node.type === "enum_item") return "enum";
      if (node.type === "const_item") {
        const scope = node.parent;
        return scope?.type === "source_file" ? "constant" : undefined;
      }
      return undefined;
    }
    default: {
      return undefined;
    }
  }
}

const TS_NAMED_TYPE_WRAPPERS: ReadonlySet<string> = new Set([
  "intersection_type",
  "union_type",
  "parenthesized_type",
  "array_type",
  "tuple_type",
  "conditional_type",
  "generic_type",
  "type_arguments",
]);
const TS_NAMED_TYPE_WRAPPER_MAX_DEPTH = 64;

function isAnonymousObjectTypeMember(node: SyntaxNodeLike): boolean {
  if (node.type !== "method_signature") return false;
  const objectType = node.parent;
  if (objectType === null || objectType === undefined || objectType.type !== "object_type") {
    return false;
  }
  let current = objectType.parent;
  for (let depth = 0; current !== null && current !== undefined; depth++) {
    if (depth >= TS_NAMED_TYPE_WRAPPER_MAX_DEPTH) return true;
    if (
      current.type === "type_alias_declaration" ||
      current.type === "interface_declaration" ||
      current.type === "class_declaration"
    ) {
      return false;
    }
    if (!TS_NAMED_TYPE_WRAPPERS.has(current.type)) return true;
    current = current.parent;
  }
  return true;
}

/**
 * Every outline symbol in the file, in line order, with its decorated span, visibility, and
 * enclosing chain from the same decoration walk. Each row keeps the declaration line of its scope
 * node, never the decorated span start.
 */
function collectOutlineSymbols(
  root: SyntaxNodeLike,
  scope: LanguageScope,
  language: string,
): OutlineSymbol[] {
  const rows: OutlineSymbol[] = [];
  const visit = (node: SyntaxNodeLike, ancestors: readonly OutlineChainLevel[]): void => {
    let nestedAncestors = ancestors;
    if (node !== root && !isAnonymousObjectTypeMember(node)) {
      const decorated = scope.decorate(node);
      const rawKind = supplementOutlineKind(language, node) ?? decorated.kind;
      if (rawKind !== undefined && outlineKindAllowed(rawKind, language)) {
        const kind: OutlineKind =
          rawKind === "method" && decorated.name === "constructor" ? "constructor" : rawKind;
        const name = decorated.name ?? "";
        if (name !== "" || kind === "re-export") {
          const exported = isExportedOutlineNode(node, language);
          const level: OutlineChainLevel = {
            name,
            kind,
            startLine: decorated.startLine,
            endLine: decorated.endLine,
            exported,
          };
          const chain = [...ancestors, level].slice(-HEADER_CHAIN_MAX_LEVELS);
          const nameCount = kind === "re-export" ? reExportNameCount(node) : undefined;
          rows.push({
            name,
            kind,
            line: node.startPosition.row + 1,
            startLine: decorated.startLine,
            endLine: decorated.endLine,
            exported,
            chain,
            ...(nameCount === undefined ? {} : { nameCount }),
          });
          nestedAncestors = chain;
        }
      }
    }
    for (const child of node.namedChildren) visit(child, nestedAncestors);
  };
  visit(root, []);
  rows.sort((a, b) => a.line - b.line);
  return rows;
}

export interface AstSpanProviderOptions extends GrammarCacheOptions {
  /** Override the wasm loader (tests inject a parser-free tree). */
  loadGrammar?: GrammarLanguageLoader;
  /** Override file reading (tests can supply source directly). */
  readTextFile?: (path: string) => Promise<string | undefined>;
  /** Probe the optional wasm host; tests inject a resolution failure here. */
  runtimeAvailable?: () => Promise<boolean>;
}

type HandleOutcome =
  | { readonly kind: "ready"; readonly handle: GrammarHandle }
  | { readonly kind: "decline"; readonly decline: SpanDecline };

function isOffsetWindow(window: SpanWindow): window is OffsetWindow {
  return "offset" in window && "limit" in window;
}

async function defaultReadText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf-8");
  } catch {
    return undefined;
  }
}

function grammarLanguagesForCwd(cwd: string): string[] {
  try {
    const languages = new Set<string>();
    for (const entry of readdirSync(cwd, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const language = grammarLanguageForFile(entry.name);
      if (language !== undefined) languages.add(language);
    }
    return [...languages];
  } catch {
    return [];
  }
}

function decline(refusal: SpanDecline["refusal"], language?: string): SpanDecline {
  return { refusal, ...(language === undefined ? {} : { language }) };
}

/**
 * Build a provider over one grammar manifest and one cache root. The handle cache is per provider,
 * so two reads in one session parse with one loaded grammar; a new provider still reuses the
 * verified file without a network call.
 */
export function createAstSpanProvider(options: AstSpanProviderOptions = {}): AstSpanProvider {
  const handles = new Map<string, Promise<HandleOutcome>>();
  const loadGrammar = options.loadGrammar ?? loadWebTreeSitterGrammar;
  const readText = options.readTextFile ?? defaultReadText;
  const runtimeAvailable = options.runtimeAvailable ?? hasWebTreeSitterRuntime;
  const usesDefaultRuntime = options.loadGrammar === undefined;
  let runtimeAbsent = false;

  const probeRuntime = async (): Promise<boolean> => {
    if (!usesDefaultRuntime) return true;
    try {
      return await runtimeAvailable();
    } catch {
      return false;
    }
  };

  const handleFor = (language: string): Promise<HandleOutcome> => {
    const existing = handles.get(language);
    if (existing !== undefined) return existing;
    const pending = (async (): Promise<HandleOutcome> => {
      try {
        if (!(await probeRuntime())) {
          runtimeAbsent = true;
          return { kind: "decline", decline: decline("runtime_absent", language) };
        }
        const fetched = await requestGrammar(language, options);
        if (fetched.status === "cold") {
          return { kind: "decline", decline: decline("cold_grammar", language) };
        }
        if (fetched.status === "unavailable") {
          return { kind: "decline", decline: decline("grammar_unavailable", language) };
        }
        const handle = await loadGrammar(fetched.artifact.bytes);
        if (handle === undefined) {
          if (!(await probeRuntime())) runtimeAbsent = true;
          discardCachedGrammar(fetched.artifact.path);
          return {
            kind: "decline",
            decline: decline(runtimeAbsent ? "runtime_absent" : "grammar_unavailable", language),
          };
        }
        return {
          kind: "ready",
          handle: {
            parse(source: string) {
              try {
                return handle.parse(source);
              } catch {
                handle.onFailure?.();
                discardCachedGrammar(fetched.artifact.path);
                return null;
              }
            },
            onFailure: () => {
              handle.onFailure?.();
              discardCachedGrammar(fetched.artifact.path);
            },
          },
        };
      } catch {
        return { kind: "decline", decline: decline("grammar_unavailable", language) };
      }
    })();
    handles.set(language, pending);
    void pending.then((outcome) => {
      if (outcome.kind !== "ready") handles.delete(language);
    });
    return pending;
  };

  const prefetch = async (cwd?: string): Promise<void> => {
    const languages =
      cwd === undefined
        ? Object.keys(options.manifest ?? GRAMMAR_MANIFEST)
        : grammarLanguagesForCwd(cwd);
    if (languages.length === 0) return;
    if (!(await probeRuntime())) {
      runtimeAbsent = true;
      return;
    }
    await Promise.allSettled(languages.map((language) => requestGrammar(language, options)));
  };

  return {
    get runtimeAbsent() {
      return runtimeAbsent;
    },
    prefetch,
    async enclosingChain(file: string, window: SpanWindow) {
      if (!isOffsetWindow(window)) return decline("provider_declined");
      const language = grammarLanguageForFile(file);
      if (language === undefined) return decline("no_provider");
      const source = await readText(file);
      if (source === undefined) return decline("provider_declined", language);
      const languageScope = LANGUAGES[language];
      if (languageScope === undefined) return decline("no_provider", language);
      const outcome = await handleFor(language);
      if (outcome.kind === "decline") return outcome.decline;
      const tree = outcome.handle.parse(source);
      if (tree === null) return decline("grammar_unavailable", language);
      try {
        if (tree.rootNode.hasError) return decline("provider_declined", language);
        const chain = findEnclosingChain(tree.rootNode, window.offset, languageScope.kinds);
        if (chain.length === 0) return decline("boundary_crossing", language);
        const spans: Array<{
          start: number;
          end: number;
          kind: NonNullable<ReturnType<ScopeDecorator>["kind"]>;
          name: string;
          source: "ast";
        }> = [];
        for (const node of chain) {
          const decorated = languageScope.decorate(node);
          if (decorated.kind === undefined || decorated.name === undefined) continue;
          spans.push({
            start: decorated.startLine,
            end: decorated.endLine,
            kind: decorated.kind,
            name: decorated.name,
            source: "ast",
          });
        }
        if (spans.length === 0) return decline("provider_declined", language);
        return { spans };
      } catch {
        outcome.handle.onFailure?.();
        return decline("provider_declined", language);
      } finally {
        tree.delete?.();
      }
    },
    async outline(file: string): Promise<readonly OutlineSymbol[]> {
      try {
        const language = grammarLanguageForFile(file);
        if (language === undefined) return [];
        const source = await readText(file);
        if (source === undefined) return [];
        const languageScope = LANGUAGES[language];
        if (languageScope === undefined) return [];
        const outcome = await handleFor(language);
        if (outcome.kind === "decline") return [];
        const tree = outcome.handle.parse(source);
        if (tree === null) return [];
        try {
          return collectOutlineSymbols(tree.rootNode, languageScope, language);
        } finally {
          tree.delete?.();
        }
      } catch {
        return [];
      }
    },
  };
}
