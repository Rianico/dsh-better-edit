import type { OutlineChainLevel, OutlineKind, OutlineSymbol } from "./ast-provider.js";
import { HEADER_CHAIN_MAX_LEVELS, sanitizeHeaderName } from "./header-name.js";
import { spanKindLabel, type SpanKind } from "./span-kind.js";

/** The model-facing kind labels for outline rows: `type` for aliases and `re-export` for exports. */
function outlineKindLabel(kind: OutlineKind): string {
  if (kind === "typeAlias") return "type";
  if (kind === "re-export") return "re-export";
  if (typeof kind !== "string") return "";
  return spanKindLabel(kind as SpanKind);
}

/**
 * Sanitized name per chain level. Both providers reuse one level object for an ancestor across
 * every descendant row (the Markdown stack's `self`, the AST provider's spread ancestors), so a
 * skipped-heavy name is sanitized once per level instead of once per row; the WeakMap entry dies
 * with the level.
 */
const sanitizedNameByLevel = new WeakMap<OutlineChainLevel, string>();

function sanitizedLevelName(level: OutlineChainLevel): string {
  const cached = sanitizedNameByLevel.get(level);
  if (cached !== undefined) return cached;
  const name = sanitizeHeaderName(level.name);
  sanitizedNameByLevel.set(level, name);
  return name;
}

function levelLabel(level: OutlineChainLevel): string {
  const tokens: string[] = [];
  if (level.exported) tokens.push("export");
  tokens.push(outlineKindLabel(level.kind));
  const name = sanitizedLevelName(level);
  if (level.kind !== "re-export" && name !== "") tokens.push(name);
  return tokens.join(" ");
}

function legacyLevels(symbol: OutlineSymbol): readonly OutlineChainLevel[] {
  if (typeof symbol.kind !== "string") return [];
  const line =
    typeof symbol.line === "number" && Number.isInteger(symbol.line) && symbol.line >= 1
      ? symbol.line
      : 1;
  const startLine =
    typeof symbol.startLine === "number" &&
    Number.isInteger(symbol.startLine) &&
    symbol.startLine >= 1
      ? symbol.startLine
      : line;
  const endLine =
    typeof symbol.endLine === "number" &&
    Number.isInteger(symbol.endLine) &&
    symbol.endLine >= startLine
      ? symbol.endLine
      : startLine;
  return [
    {
      name: typeof symbol.name === "string" ? symbol.name : "",
      kind: symbol.kind,
      startLine,
      endLine,
      exported: symbol.exported === true,
    },
  ];
}

/**
 * The description after `[L<line> · ` on an outline row: visibility, kind, enclosing chain, and the
 * innermost decorated span. One-line symbols omit the span; a multi-line re-export adds its name
 * count.
 */
export function formatOutlineRowDescription(symbol: OutlineSymbol): string {
  const levels = Array.isArray(symbol.chain)
    ? symbol.chain.slice(-HEADER_CHAIN_MAX_LEVELS)
    : legacyLevels(symbol);
  const innermost = levels.at(-1);
  if (innermost === undefined) return outlineKindLabel(symbol.kind);
  const chain = levels.map(levelLabel).join(" > ");
  const start = innermost.startLine;
  const end = innermost.endLine;
  if (symbol.kind === "re-export") {
    if (start < end) {
      const names = symbol.nameCount === undefined ? "" : `; ${symbol.nameCount} names`;
      return `${chain} (${start}-${end}${names})`;
    }
    return chain;
  }
  return start < end ? `${chain} (${start}-${end})` : chain;
}

/** The complete outline row header rendered before one declaration's anchored row. */
export function formatOutlineRowHeader(symbol: OutlineSymbol): string {
  return `[L${symbol.line} · ${formatOutlineRowDescription(symbol)}]`;
}
