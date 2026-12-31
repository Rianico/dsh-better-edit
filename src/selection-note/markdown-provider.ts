/** Markdown section provider: fence-aware ATX headings through the read seam. */
import { readFile } from "node:fs/promises";
import type { OutlineChainLevel, OutlineSymbol } from "./ast-provider.js";
import { HEADER_CHAIN_MAX_LEVELS } from "./header-name.js";
import { findMarkdownSection, listMarkdownHeadings } from "./markdown-section.js";
import type { SpanProvider } from "./provider-contract.js";

export interface MarkdownSpanProviderOptions {
  /** Override file reading (tests can supply source directly). */
  readTextFile?: (path: string) => Promise<string | undefined>;
}

export interface MarkdownSpanProvider extends SpanProvider {
  outline(file: string): Promise<readonly OutlineSymbol[]>;
}

const MARKDOWN_EXTENSIONS = [".md", ".markdown"];

/** Whether the dispatch provider should route this path to the Markdown scanner. */
export function isMarkdownPath(path: string): boolean {
  const lower = path.toLowerCase();
  return MARKDOWN_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

async function defaultReadText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf-8");
  } catch {
    return undefined;
  }
}

/**
 * Outline symbols for one Markdown text: one `section` row per ATX heading. Each row's decorated
 * span is the heading section (heading line through the line before the next equal-or-higher
 * heading, or EOF), and its chain is the enclosing headings outermost first, capped at
 * `HEADER_CHAIN_MAX_LEVELS`. A refused scan and a heading-less file both yield no symbols.
 */
export function markdownOutlineSymbols(text: string): readonly OutlineSymbol[] {
  const headings = listMarkdownHeadings(text);
  if (headings === null || headings.length === 0) return [];
  const stack: Array<{ level: number; chainLevel: OutlineChainLevel }> = [];
  const rows: OutlineSymbol[] = [];
  for (const heading of headings) {
    while (stack.length > 0 && stack[stack.length - 1]!.level >= heading.level) {
      stack.pop();
    }
    const self: OutlineChainLevel = {
      name: heading.title,
      kind: "section",
      startLine: heading.line,
      endLine: heading.endLine,
      exported: false,
    };
    rows.push({
      name: heading.title,
      kind: "section",
      line: heading.line,
      startLine: heading.line,
      endLine: heading.endLine,
      exported: false,
      chain: [...stack.map((entry) => entry.chainLevel), self].slice(-HEADER_CHAIN_MAX_LEVELS),
    });
    stack.push({ level: heading.level, chainLevel: self });
  }
  return rows;
}

/** Build a Markdown section provider; any unreadable or non-Markdown file declines. */
export function createMarkdownSpanProvider(
  options: MarkdownSpanProviderOptions = {},
): MarkdownSpanProvider {
  const readText = options.readTextFile ?? defaultReadText;
  return {
    async enclosingChain(file, window) {
      if (!("offset" in window) || !("limit" in window)) return { refusal: "provider_declined" };
      if (!isMarkdownPath(file)) return { refusal: "no_provider" };
      const text = await readText(file);
      if (text === undefined) return { refusal: "provider_declined" };
      const section = findMarkdownSection(text, window.offset, window.offset + window.limit - 1);
      if (section === null) return { refusal: "boundary_crossing" };
      return {
        spans: [
          {
            start: section.start,
            end: section.end,
            kind: "section",
            name: section.title,
            source: "md",
          },
        ],
      };
    },
    async outline(file: string): Promise<readonly OutlineSymbol[]> {
      if (!isMarkdownPath(file)) return [];
      const text = await readText(file);
      if (text === undefined) return [];
      return markdownOutlineSymbols(text);
    },
  };
}
