/**
 * The one provider the read tool receives: Markdown, plain-text paragraphs, and the AST source by
 * path. `overlay`/LSP enrichment stays out of this tranche. A code path registers the AST provider,
 * so a window into a source file can name what encloses it and T3 can ask for an outline.
 * @module dsh-better-edit/selection-note/read-provider
 */

import {
  createAstSpanProvider,
  type AstSpanProviderOptions,
  type OutlineSymbol,
} from "./ast-provider.js";
import { grammarLanguageForFile } from "./grammar-manifest.js";
import { createMarkdownSpanProvider, isMarkdownPath } from "./markdown-provider.js";
import { createParagraphSpanProvider, isDataPath, isPlainTextPath } from "./paragraph-provider.js";
import type { SpanProvider, SpanSource } from "./provider-contract.js";

export type ReadSpanProviderOptions = AstSpanProviderOptions;

/**
 * The composed provider plus the optional outline/prefetch seams. `outline` stays off the shared
 * `SpanProvider` contract: the grammar and Markdown providers answer it, and the remaining prose
 * providers keep compiling unchanged.
 */
export interface OutlineCapableProvider extends SpanProvider {
  outline(file: string): Promise<readonly OutlineSymbol[]>;
  readonly runtimeAbsent?: boolean;
  prefetch?(cwd?: string): void | Promise<void>;
}

/**
 * The source this path's provider answers with, or `undefined` when no provider is registered.
 *
 * The note's pre-lookup gate uses this to decline a data file or an unsupported extension before a
 * provider is called, so an ordinary read pays no parse work and reports nothing.
 */
export function providerSourceFor(file: string): SpanSource | undefined {
  if (isMarkdownPath(file)) return "md";
  if (isDataPath(file)) return undefined;
  if (isPlainTextPath(file)) return "text";
  return grammarLanguageForFile(file) === undefined ? undefined : "ast";
}

/** The optional outline seam: one declaration answer per path, when a provider carries one. */
export type OutlineSeam = (file: string) => Promise<readonly OutlineSymbol[]>;

/** The composed provider's outline answer, or undefined when this provider has no such seam. */
export function outlineSeamOf(provider: SpanProvider | undefined): OutlineSeam | undefined {
  const seam = (provider as { outline?: unknown } | undefined)?.outline;
  return typeof seam === "function" ? (seam.bind(provider) as OutlineSeam) : undefined;
}

/** Compose the AST and text-shaped providers behind the read seam. */
export function createReadSpanProvider(
  options: ReadSpanProviderOptions = {},
): OutlineCapableProvider {
  const readTextFile = options.readTextFile;
  const proseOptions = readTextFile === undefined ? {} : { readTextFile };
  const ast = createAstSpanProvider(options);
  const markdown = createMarkdownSpanProvider(proseOptions);
  const paragraph = createParagraphSpanProvider(proseOptions);
  return {
    get runtimeAbsent() {
      return ast.runtimeAbsent === true;
    },
    prefetch(cwd?: string) {
      return ast.prefetch?.(cwd);
    },
    enclosingChain(file, window, context) {
      if (isMarkdownPath(file)) return markdown.enclosingChain(file, window);
      if (isDataPath(file)) return { refusal: "no_provider" };
      if (isPlainTextPath(file)) return paragraph.enclosingChain(file, window, context);
      return ast.enclosingChain(file, window);
    },
    outline(file) {
      return isMarkdownPath(file) ? markdown.outline(file) : ast.outline(file);
    },
  };
}
