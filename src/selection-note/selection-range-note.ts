/**
 * The selection-range note seam — one module decides whether a note is due and renders it.
 * A provider says what encloses; the read preview only places a finished line.
 *
 * Silent in four ordinary situations and one fault: window equals its innermost span; nothing
 * encloses the first line; the pre-lookup gate declined (no provider, window covers the file);
 * the lookup declined (cold, unavailable). A thrown, timed-out, or malformed answer is the fault;
 * it is reported for the read path to log and never fails the read. The note is chrome: no served
 * line changes, no lease, no anchor, and it is not counted in `N lines total`.
 * Ref: docs/adr/0065-read-chrome-leading-annotations-leased-outline-rows-and-the-fold-gate.md
 * @module dsh-better-edit/selection-note/selection-range-note
 */

import {
  REFUSAL_REASONS,
  type ChainAnswer,
  type EnclosingChain,
  type OffsetWindow,
  type RefusalReason,
  type ResolvedTextContext,
  type SpanProvider,
  type SpanSource,
} from "./provider-contract.js";
import { providerSourceFor } from "./read-provider.js";
import { isSpanKind, spanKindLabel, type SpanKind } from "./span-kind.js";

/** A lookup this slow is treated as failed: the note is chrome and must never stall a read. */
const NOTE_LOOKUP_TIMEOUT_MS = 500;

/** How much of a span name the one-line clause may carry. */
const NOTE_NAME_MAX = 60;

/** The leading marker. An anchor row is four alphanumerics plus `│`, so the two never collide. */
export const NOTE_MARKER = "◤";

/** How many chain levels one clause may name, innermost kept. */
const NOTE_MAX_LEVELS = 3;

/**
 * Refusals that are faults rather than ordinary silence (ADR-0065 decision 3): only a thrown lookup
 * or a malformed chain. A grammar that is cold, absent or unavailable, or a provider that declines,
 * is the quiet case — a missing note is not evidence of a bug.
 */
const LOGGED_REFUSALS: ReadonlySet<RefusalReason> = new Set<RefusalReason>([
  "provider_error",
  "invalid_answer",
]);

/** What a failed lookup owes the read path: the source to name, and the reason to report. */
export interface SelectionNoteFailure {
  readonly source: SpanSource;
  readonly reason: RefusalReason;
}

/** The inputs the read preview threads to the seam; an absent provider means silence. */
export interface SelectionNoteOptions {
  readonly provider: SpanProvider | undefined;
  readonly enabled: boolean;
}

/** The seam's answer: one clause per served window (index-aligned), and any failure to report. */
export interface SelectionRangeNote {
  /** `clauses[i]` is the finished line for `windows[i]`, or `undefined` when that window is silent. */
  readonly clauses: readonly (string | undefined)[];
  readonly failure?: SelectionNoteFailure;
}

export interface SelectionRangeNoteInput {
  /** The path handed to the provider: absolute and already resolved by the read path. */
  readonly file: string;
  /** The windows this read walks, or `undefined` for a whole-file read. */
  readonly windows: readonly OffsetWindow[] | undefined;
  /** Total visible lines the read addresses. */
  readonly totalLines: number;
  /** Normalized text the read path already holds; providers may reuse it instead of re-reading. */
  readonly resolvedText?: string;
  readonly provider: SpanProvider | undefined;
  /** The reader's setting; `false` silences the note without any provider work. */
  readonly enabled: boolean;
  /** Test seam; the shipped lookup uses `NOTE_LOOKUP_TIMEOUT_MS`. */
  readonly timeoutMs?: number;
}

const TIMED_OUT = Symbol("timed-out");

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function isSpanSource(value: unknown): value is SpanSource {
  return value === "ast" || value === "md" || value === "text" || value === "lsp";
}

function isRefusalReason(value: unknown): value is RefusalReason {
  return typeof value === "string" && (REFUSAL_REASONS as readonly string[]).includes(value);
}

function withTimeout<T>(task: Promise<T>, timeoutMs: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, timeoutMs));
  });
  return Promise.race([task, deadline]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** Collapse a provider-supplied name to what one line can carry safely. */
function sanitizeName(value: string): string {
  const collapsed = value.replace(/[[\]]/g, "").replace(/\s+/g, " ").trim();
  let printable = "";
  for (const character of collapsed) {
    if (character.codePointAt(0)! > 0x1f) printable += character;
  }
  return printable.slice(0, NOTE_NAME_MAX).trim();
}

/** The label one clause carries: kind plus name, or kind alone where the source has no name. */
function spanLabel(kind: SpanKind, name: string, source: SpanSource): string {
  const label = spanKindLabel(kind);
  if (source === "text" || name === "") return label;
  return source === "md" ? `${label} "${name}"` : `${label} ${name}`;
}

/**
 * The pre-lookup gate: only a windowed read of a path with a registered provider, whose window is
 * smaller than its file, reaches a provider. Everything else is the ordinary no-note case.
 */
function candidateWindows(
  input: SelectionRangeNoteInput,
): ReadonlyArray<{ readonly index: number; readonly window: OffsetWindow }> {
  if (!input.enabled || input.provider === undefined || input.totalLines < 1) return [];
  const windows = input.windows;
  if (windows === undefined || windows.length === 0) return [];
  if (providerSourceFor(input.file) === undefined) return [];
  const candidates: Array<{ index: number; window: OffsetWindow }> = [];
  for (const [index, window] of windows.entries()) {
    if (!isPositiveInteger(window.offset) || !isPositiveInteger(window.limit)) continue;
    if (window.offset > input.totalLines) continue;
    const end = Math.min(window.offset + window.limit - 1, input.totalLines);
    if (window.offset === 1 && end === input.totalLines) continue;
    candidates.push({ index, window: { offset: window.offset, limit: end - window.offset + 1 } });
  }
  return candidates;
}

interface AdmittedSpan {
  readonly start: number;
  readonly end: number;
  readonly kind: SpanKind;
  readonly name: string;
  readonly source: SpanSource;
}

/** One validated chain level the clause may name. */
function admittedLevel(value: unknown): AdmittedSpan | undefined {
  if (value === null || typeof value !== "object" || "refusal" in value) return undefined;
  const { start, end, kind, name, source } = value as Record<string, unknown>;
  if (!isPositiveInteger(start) || !isPositiveInteger(end) || (end as number) < (start as number))
    return undefined;
  if (!isSpanKind(kind) || typeof name !== "string" || name.trim() === "") return undefined;
  if (!isSpanSource(source)) return undefined;
  return { start: start as number, end: end as number, kind, name, source };
}

/**
 * The provider chain, validated into the levels the clause may name.
 * An invalid level drops that level and everything outside it, keeping the innermost valid
 * prefix; an invalid innermost level fails the whole answer. Empty chain means silence.
 */
function admittedChain(
  answer: ChainAnswer,
):
  | { readonly valid: true; readonly spans: readonly AdmittedSpan[] }
  | { readonly valid: false }
  | { readonly empty: true } {
  if (answer === null || typeof answer !== "object" || "refusal" in answer || !("spans" in answer))
    return { valid: false };
  const raw: unknown = (answer as EnclosingChain).spans;
  if (!Array.isArray(raw)) return { valid: false };
  if (raw.length === 0) return { empty: true };
  const spans: AdmittedSpan[] = [];
  for (const level of raw) {
    const admitted = admittedLevel(level);
    if (admitted === undefined) break;
    spans.push(admitted);
  }
  if (spans.length === 0) return { valid: false };
  return { valid: true, spans };
}

/**
 * The finished line: at most three levels, outermost first, trimmed from the outer end, with the
 * innermost span's extent bound to its own name after a `·`.
 *
 * `lastLine` is the window's last served line, and it decides the preposition: a window whose last
 * line escapes the innermost span is not *in* that span, so the clause says `starts in` instead.
 * The window's first line is already known to sit inside it, so only the upper bound is in doubt.
 */
function renderClause(chain: readonly AdmittedSpan[], lastLine: number): string {
  const innermost = chain[0]!;
  const kept = chain.slice(0, NOTE_MAX_LEVELS);
  const labels: string[] = [];
  for (let index = kept.length - 1; index >= 0; index--)
    labels.push(spanLabel(kept[index]!.kind, sanitizeName(kept[index]!.name), kept[index]!.source));
  const breadcrumb = labels.join(" > ");
  const preposition = lastLine <= innermost.end ? "in" : "starts in";
  return `${NOTE_MARKER} ${preposition} ${breadcrumb} · span ${innermost.start}-${innermost.end}`;
}

interface Lookup {
  readonly chain?: readonly AdmittedSpan[];
  readonly failure?: SelectionNoteFailure;
}

/** One window's lookup: a validated chain, a failure to report, or silence. */
async function lookup(
  input: SelectionRangeNoteInput,
  source: SpanSource,
  window: OffsetWindow,
  context: ResolvedTextContext | undefined,
): Promise<Lookup> {
  let answer: ChainAnswer | typeof TIMED_OUT;
  try {
    answer = await withTimeout(
      Promise.resolve(input.provider!.enclosingChain(input.file, window, context)),
      input.timeoutMs ?? NOTE_LOOKUP_TIMEOUT_MS,
    );
  } catch {
    return { failure: { source, reason: "provider_error" } };
  }
  if (answer === TIMED_OUT) return { failure: { source, reason: "provider_error" } };
  if (answer === null || typeof answer !== "object") {
    return { failure: { source, reason: "invalid_answer" } };
  }
  if ("refusal" in answer) {
    if (!isRefusalReason(answer.refusal)) return { failure: { source, reason: "invalid_answer" } };
    return LOGGED_REFUSALS.has(answer.refusal)
      ? { failure: { source, reason: answer.refusal } }
      : {};
  }
  const admitted = admittedChain(answer);
  if ("empty" in admitted) return {};
  if (!("valid" in admitted) || admitted.valid !== true)
    return { failure: { source, reason: "invalid_answer" } };
  const innermost = admitted.spans[0]!;
  if (innermost.start > window.offset || innermost.end < window.offset) return {};
  if (innermost.start === window.offset && innermost.end === window.offset + window.limit - 1)
    return {};
  return { chain: admitted.spans };
}

/** A chain's identity for the once-per-chain rule: two windows in one chain share one clause. */
function chainKey(chain: readonly AdmittedSpan[]): string {
  return chain
    .map((span) => `${span.start}:${span.end}:${span.kind}:${span.source}:${span.name}`)
    .join("|");
}

/**
 * Decide which served windows get a note, and render one line per named chain.
 *
 * Never throws: a provider failure degrades to silence plus one failure record for the read path.
 * Order follows the served windows, so a clause lands on the first window served from its chain.
 */
export async function selectionRangeNote(
  input: SelectionRangeNoteInput,
): Promise<SelectionRangeNote> {
  const clauses: Array<string | undefined> = Array.from({
    length: input.windows?.length ?? 0,
  });
  const candidates = candidateWindows(input);
  if (candidates.length === 0 || input.provider === undefined) return { clauses };
  const source = providerSourceFor(input.file);
  if (source === undefined) return { clauses };

  const context: ResolvedTextContext | undefined =
    input.resolvedText === undefined ? undefined : { resolvedText: input.resolvedText };

  const seen = new Set<string>();
  let failure: SelectionNoteFailure | undefined;
  for (const candidate of candidates) {
    const result = await lookup(input, source, candidate.window, context);
    if (result.failure !== undefined) {
      failure ??= result.failure;
      continue;
    }
    if (result.chain === undefined) continue;
    const key = chainKey(result.chain);
    if (seen.has(key)) continue;
    seen.add(key);
    clauses[candidate.index] = renderClause(
      result.chain,
      candidate.window.offset + candidate.window.limit - 1,
    );
  }
  return { clauses, ...(failure === undefined ? {} : { failure }) };
}
