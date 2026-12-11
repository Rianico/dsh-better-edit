# ADR-0065 — Read chrome: leading annotations, leased outline rows, and the fold gate

Date: 2026-12-10

## Status

Accepted (spec #336; amends [ADR-0064](0064-read-payload-mode-and-anchor-windows.md) decision 4)

Related: [ADR-0029](0029-windowed-read-projection.md) (the section ticks and union merge the
annotation sits beside), [ADR-0035](0035-full-read-authority.md) (the `fullRead` verdict the note
never changes), [ADR-0037](0037-served-evidence-seam.md) (the served mirror the fold gate reads).

### Upstream reference (pinned)

`pi-better-edit@13b8496`: `docs/adr/0012-serve-a-selection-range-note-instead-of-widening-the-read.md`,
`0014-anchor-the-selection-range-note-on-a-point-not-a-range.md`,
`0015-reject-naming-both-ends-of-a-straddle.md`, `0016-outline-mode-point-anchors.md`;
`src/read-expansion/selection-range-note.ts` (`selectionRangeNote`, `renderClause`),
`provider-contract.ts` (`SpanProvider`, `ChainAnswer`), `ast-provider.ts` (`outline`,
`findEnclosingChain`), `grammar-cache.ts` (`requestGrammar`), `src/file-content/served-header.ts`
(`formatPageHeader`, `formatSectionHeader`), `src/read.ts` (`fileHeader`, outline offsets).

## Context

Spec #318 absorbed upstream's read payload (render `mode`, anchor-centred windows) and explicitly
declined outline mode and the selection-range note (ADR-0064 decision 4; divergence D-18/D-23).
Two reasons were recorded: this host has never carried the read-expansion AST provider seam, and
upstream's note is a clause inside a page header this host does not have.

Both costs are still real. A window into a large file cannot say what encloses it, so the model
learns its location by reading further, by already knowing the file, or by paying for a whole-file
read. Locating a symbol costs the same whole-file read, and every body line it leases is a line the
model never asked to inspect.

The provider seam is an adoption cost, not an open question: upstream's provider contract already
separates "what encloses" from "how the clause is placed". Placement was the open question, and it
is the reason the decline could not be answered by copying upstream. Upstream appends the note to a
page header and emits one section tick per outline row; this host has no page header and its
outline would inherit the tick-per-row noise.

A throwaway prototype (four placements × three scenarios: single window with a straddling note,
multi-window with two chains, outline) settled the placement. The four were: (A) port upstream's
page header; (B) append the clause to the existing `=== Lines a-b of N ===` ticks and the trailing
pagination hint; (C) one leading chrome line above the first row of each annotated block; (D) a
trailer below the rows. B delivers a single-window note after the rows, which is the case it fires
on most. D delays orientation until after attention is spent and can be cut by truncation. A adds a
page header to every read, including reads with nothing to say, and reproduces the per-row tick in
outline. C was adopted.

## Decision

1. **One leading chrome line per annotated block; never a page header.** A single-window page
   carries one line above its first row. A multi-window page carries one line above each section's
   existing tick. The marker is `◤`; an anchor row is four alphanumerics plus `│`, so the two
   cannot be confused. A block with nothing to say carries no line.
2. **The clause keeps upstream's grammar.** `in` when the innermost span contains the window's last
   line, `starts in` otherwise; at most three levels, outermost first, joined by `>` with a space on either side; the
   innermost span's 1-based extent follows after `·`. Kinds are the LSP 3.17 `SymbolKind` names
   plus the documented supplements. Every name is sanitized (brackets and control characters
   removed, whitespace collapsed, length clamped) before it reaches the line.
3. **Silence has four ordinary meanings and one fault.** No note means: the window covers the whole
   file; the window equals its innermost span exactly; nothing encloses the window's first line; or
   the provider declined, was cold, or failed. A provider that threw or answered an invalid
   innermost level is the only fault; an invalid outer level trims to the valid innermost prefix and
   is not a fault. The fault is logged once per session, never surfaced in the read result. A
   missing note is not evidence of a bug.
4. **Outline suppresses the note and opens with one banner.** The banner names mode, symbol count,
   total lines and folded-region count. Declaration rows follow with no per-row tick, because the
   rows are the map and a clause per row would restate it.
5. **Outline rows are leased point windows.** Each declaration line is one single-line window,
   deduped and sorted, rendered through the standard served pipeline. Bodies are never served and
   never leased. Caller windows are ignored with one warning; an empty answer serves
   `[No symbols found.]` and nothing else.
6. **Folds are recorded and gate destructive spans.** The intervals strictly between served
   declaration rows live in the existing session-meta row, one column, each upsert naming only its
   own column. A multi-line replacement whose strict interior covers an unserved fold fails closed
   as `E_STALE_RANGE` with a fresh range. Single-line replacements and point insertions have no
   interior and apply normally. A non-outline served read that serves rows clears the record (the
   column goes NULL), so a served read of the folded lines disarms it too; a zero-row page (past
   EOF, an empty file) leaves the record, the conservative fail-closed choice. A full read clears
   it; the served mirror also disarms a fold line that is already served. Unparsable data reads as
   no folds.
7. **Chrome is not evidence.** An annotation line carries no anchor and no lease, changes no served
   row, and is not counted in `N lines total`. Served-mode output is byte-identical when no
   annotation is due. The note is suppressed in `verbatim`, which exists to stay byte-faithful.
8. **One provider seam serves both features.** A single contract module owns the window, the
   enclosing chain, the outline answer and the decline vocabulary. The AST provider implements both
   answers; Markdown and paragraph providers answer only the note and need no parser. Grammar bytes
   are an optional runtime loaded dynamically and fetched lazily, pinned by digest, so an install
   without the runtime still loads the plugin and reads degrade to silence.

### Considered Options

- **A — port upstream's page header** — rejected. It decorates every read, including reads with no
  note, and its outline form repeats a `[Lines 42-42 of N total]` tick per declaration row. The
  page header is upstream's carrier for the clause, not a requirement of the clause.
- **B — reuse only the existing chrome** — rejected for the single-window case. The note describes
  what the model is about to read; riding the trailing pagination hint delivers it afterwards, and
  synthesizing a trailer when the page fits the remainder is the same defect with more surfaces.
  B's section-tick placement survives for multi-window pages.
- **D — a trailer below the rows** — rejected. Upstream considered and rejected the same shape: a
  reader who meets the note last has already spent attention on the body, and truncation can cut
  the trailer entirely.
- **Keep outline upstream-only** — rejected. The provider seam is the only new carrier, and the
  fold gate is what makes leasing declaration lines without bodies safe. Declining the mode leaves
  the whole-file read as the only way to see structure.
- **Suppress outline's per-row ticks but keep a page header** — rejected. It keeps the header cost
  on every read for a fact the banner already states.
- **Put the note in the read prompt instead of the page** — rejected upstream for the same reason it
  fails here: the prompt is a fixed cost paid every session and cannot name a span it has not
  looked up.

## Consequences

- The model reads where it is before it reads the body, and pays one line for it. A page with no
  enclosing span, no provider, or a cold grammar is unchanged.
- Outline becomes a shape read: one live anchor per declaration, no body leases, one banner. A
  multi-line replacement that would erase a hidden body fails before any write and serves the
  current range, so the model re-decides instead of retrying blindly.
- The host takes on a parser seam it previously declined. The seam is optional at install and
  silent at failure, but a session without the runtime or its grammar bytes gets no code note and
  an empty outline; prose still gets a note from the line-scan providers.
- The store schema moves once for the fold column. An older store migrates; a newer one is refused
  as before. A missing or unparsable column leaves the gate inert rather than failing closed on
  bookkeeping.
- The note's behavioural effect is **unmeasured** on this host: there is no transcript replay gate
  here, and upstream's own measurement of the point-anchored form was structural (the coarse span
  fell from 15 of 37 firings to 3 of 50). Acceptance is structural, and the load-bearing assumption
  is that a precise name is actionable where a class name covering most of the file was not.
- A second load-bearing assumption is that a recorded fold stays aligned while it matters. Only a
  shifting edit can misalign it, and a misaligned range still fails closed rather than erasing.
