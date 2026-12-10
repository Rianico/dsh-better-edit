/**
 * The one provider the read tool receives: Markdown and plain-text paragraphs by path.
 * Code paths register no provider in this tranche — the AST source is a later ticket — so a
 * window into a source file stays silent rather than guessing.
 * @module dsh-better-edit/selection-note/read-provider
 */

import { createMarkdownSpanProvider, isMarkdownPath } from "./markdown-provider.js";
import { createParagraphSpanProvider, isDataPath, isPlainTextPath } from "./paragraph-provider.js";
import type { SpanProvider, SpanSource } from "./provider-contract.js";

export interface ReadSpanProviderOptions {
  /** Override file reading for either line-scan provider (tests can supply source directly). */
  readTextFile?: (path: string) => Promise<string | undefined>;
}

/**
 * The source this path's provider answers with, or `undefined` when no provider is registered.
 *
 * The note's pre-lookup gate uses this to decline a data file or a code path before a provider is
 * called, so an ordinary read pays no parse work and reports nothing.
 */
export function providerSourceFor(file: string): SpanSource | undefined {
  if (isMarkdownPath(file)) return "md";
  if (isDataPath(file)) return undefined;
  if (isPlainTextPath(file)) return "text";
  return undefined;
}

/** Compose the text-shaped providers behind the read seam. */
export function createReadSpanProvider(options: ReadSpanProviderOptions = {}): SpanProvider {
  const readTextFile = options.readTextFile;
  const markdown = createMarkdownSpanProvider(readTextFile === undefined ? {} : { readTextFile });
  const paragraph = createParagraphSpanProvider(readTextFile === undefined ? {} : { readTextFile });
  return {
    enclosingChain(file, window) {
      if (isMarkdownPath(file)) return markdown.enclosingChain(file, window);
      if (isDataPath(file)) return { refusal: "no_provider" };
      if (isPlainTextPath(file)) return paragraph.enclosingChain(file, window);
      return { refusal: "no_provider" };
    },
  };
}
