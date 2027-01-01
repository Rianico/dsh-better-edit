/**
 * The provider contract: one definition site for the enclosing-chain answer, the decline, the
 * window, and the line range. A provider answers "what encloses this window's first line" and
 * nothing else — innermost first — and never renders chrome or knows what the answer is used for.
 * `EnclosingSpan` stays internal, so the seam stays free to reshape a level.
 *
 * A provider may answer synchronously now and asynchronously once a grammar has to be fetched, so
 * the read path always awaits it. `around_anchor` windows reach the provider already resolved to
 * an offset window by read admission.
 * Ref: docs/adr/0065-read-chrome-leading-annotations-leased-outline-rows-and-the-fold-gate.md
 * @module dsh-better-edit/selection-note/provider-contract
 */

import type { SpanKind } from "./span-kind.js";

/** Where a boundary came from. `lsp` is optional enrichment; it never widens on its own. */
export type SpanSource = "ast" | "md" | "text" | "lsp";

/** A structural block the provider answered, in 1-indexed inclusive line terms. */
interface EnclosingSpan {
  start: number;
  end: number;
  kind: SpanKind;
  name: string;
  source: SpanSource;
}

/** An admitted offset window, in the reader's 1-indexed terms. */
export interface OffsetWindow {
  offset: number;
  limit: number;
}

/** An admitted anchor window. `read` resolves it through admission before widening. */
interface AnchorWindow {
  around_anchor: string;
  radius: number;
}

/** The window shape the seam accepts; `read` delegates anchor resolution to admission. */
export type SpanWindow = OffsetWindow | AnchorWindow;

/** Text the read path already resolved, so a provider can skip re-reading the file. */
export interface ResolvedTextContext {
  readonly resolvedText?: string;
}

/** The boundary provider seam. */
export interface SpanProvider {
  enclosingChain(
    file: string,
    window: SpanWindow,
    context?: ResolvedTextContext,
  ): ChainAnswer | Promise<ChainAnswer>;
}

/** One 1-indexed inclusive line range. */
export interface LineRange {
  startLine: number;
  endLine: number;
}

export const REFUSAL_REASONS = [
  "above_trigger",
  "past_eof",
  "not_text",
  "toggle_off",
  "no_provider",
  "boundary_crossing",
  "grammar_unavailable",
  "cold_grammar",
  "runtime_absent",
  "provider_declined",
  "provider_error",
  "invalid_answer",
  "not_superset",
  "over_cap",
] as const;

/** Why an expansion attempt did not widen. */
export type RefusalReason = (typeof REFUSAL_REASONS)[number];

/** A typed provider refusal: the cause is carried, not inferred from a bare null. */
export interface SpanDecline {
  readonly refusal: RefusalReason;
  /** Grammar language, when the refusal is about one. */
  readonly language?: string;
  /** The full block size for an over-cap refusal. */
  readonly blockSize?: number;
}

/** The chain a provider answers: every enclosing span, innermost first. */
export interface EnclosingChain {
  readonly spans: readonly EnclosingSpan[];
}

/** Every answer a provider may give the seam. */
export type ChainAnswer = EnclosingChain | SpanDecline | null;
