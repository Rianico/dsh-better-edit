# ADR-0067 — Invisible-codepoint disclosure on the edit path

Date: 2026-12-13

## Status

Accepted (spec #355). This record lands with the mechanism, not after it: T1 the classifier
(#356, `a609b4ed`), T2 the diff sub-rows (#357, `cda6deed`), T3 the card chrome (#358,
`ab3040f2`), T4 this record (#359).

Related: [ADR-0040](0040-canon-v4-trim-only.md) (the trim-only canon the classifier's sets derive
from), [ADR-0050](0050-read-path-lineage-alignment-and-reconciled-identity.md) (the layout decision —
no `src/file-content/` seam, hence flat `src/invisible.ts`),
[ADR-0059](0059-toolview-inline-diff-read-cards.md) (the toolview card the sub-row chrome lands on),
[ADR-0065](0065-read-chrome-leading-annotations-leased-outline-rows-and-the-fold-gate.md) (the
fold-row convention the `sub` marker follows, and the precedent for a row that is all `text`).

### Upstream reference (pinned)

`pi-better-edit@abc732f5` (PR #234): upstream
`docs/adr/0009-invisible-codepoint-disclosure-lives-on-the-edit-path.md`, upstream
`0010-the-line-canon-stays-a-pure-function-of-one-line.md`, upstream
`0011-read-side-bidi-disclosure-for-trojan-source.md`, and upstream
`src/file-content/invisible.ts`. Upstream ADR numbers `0008`–`0011` were never allocated on the
local line (`docs/absorption-plan.md`), so every cite below says `upstream ADR-NNNN`.

## Context

A read serves byte-faithful rows, so an invisible code point — a zero-width space, a non-breaking
space, a bidi control, a vertical tab — renders as nothing or as ordinary whitespace. When the
model's own `edit` removes or introduces such a code point, the diff shows two rows that render
identically: a real byte change looks like a no-op, and nothing in the response attributes a later
failure to that edit. In the upstream benchmark, 16 of 21 Unicode-family tasks were missed on first
attempt, and every miss drove the model into a byte-inspection loop (`od -c`, `cat -A`, codepoint
counting) to re-derive what the diff had already rendered.

One case is worse than slow. The downstream canon is trim-only at edges (ADR-0040), and no guard
inspects replacement text for invisible code points — lease verification proves the pre-image (the
anchored lines are still the served lines) and never looks at what was written. A substitution
always applies silently, and for an edge-position member of the canon class the alignment digest
does not even move. Cut spans inherit the same blindness: a foreign cut renders its retired span as
removed rows, so a removed line carrying an invisible code point discloses nothing.

The downstream repo never shipped the upstream serve-side notice — it was retired upstream before
landing, on four measurements — so the classifier and the disclosure were both absent here
(divergence D-22 read `UPSTREAM-ONLY`). Nothing was retired for this port; there was nothing to
retire.

## Decision

1. **A frozen classifier backs the scan.** `src/invisible.ts` is a pure function over one line of
   decoded text: three explicit code-point sets checked in order — non-printable control, then
   canon-stripped, then canon-surviving, with the control class winning at shared points — plus a
   99-entry Unicode name table held as in-repo data. No Unicode property escapes, no global regex
   flags, no new dependency: the disclosure cannot drift with the runtime's Unicode tables.
2. **Set membership derives from the downstream canon, and the derivation is the point.** The
   control set is C0 minus the three text whitespaces (tab, line feed, carriage return), plus DEL
   and the C1 block — sixty-two points. The canon-stripped set is the non-ASCII members of
   `CANON_CODE_POINTS` (`src/hashline/hash-assign.ts`, twenty-eight members, trim-only at edges)
   minus the control overlaps — twenty-one points. The canon-surviving set is the sixteen
   zero-width, soft-hyphen and bidi format points the canon keeps. NEL (U+0085) is the ONLY
   control/stripped overlap and the control class wins it; VT (U+000B) and FF (U+000C) are canon
   members only as ASCII, so they are control-only here — upstream's three-overlap module comment
   was corrected, not ported, and the pinning suite states it
   (`test/core/invisible-codepoints.test.ts`). The classifier is position-unaware: a class names set
   membership, never the disposition of a particular occurrence — an interior member moves the
   canon digest, an edge member does not. The downstream canon is trim-only at edges, so the
   membership vocabulary carries no disposition claim. The module is flat because the downstream
   layout has no `src/file-content/` (ADR-0050).
3. **The disclosure is row-intrinsic on the single diff projection.** The seam that renders every
   diff the plugin produces scans each removed and added row at emission time; a row with hits
   gains one adjacent caret sub-row naming each occurrence's 1-indexed code-point column (an
   astral-plane character counts as one), its code point, and its Unicode name, with the direction
   word (`removed` / `added`). The grammar is the upstream-shipped shape, kept verbatim:
   `[col N: U+XXXX UNICODE NAME; col M: U+YYYY NAME; … removed]`, prefixed by a caret (▲) aligned
   under the first disclosed occurrence's column; past a 200-byte cap the caret and its padding
   drop to the gutter form while every entry keeps its column and full name. Context rows are never
   scanned. Hidden middle removals under the removed-fold cap carry no sub-rows, so the fold's
   counted-marker contract stays exact. Batch sections, foreign-cut member sections, dry-run
   previews, and undo diffs all render through the one projection and are covered for free. The
   shadow `str_replace_editor` and the built-in `write` render no diff at all; their blindness is
   named here rather than over-claimed.
4. **The disclosure is permissive chrome, not a tier.** The edit always applies, because replacing
   irregular whitespace is often deliberate cleanup. No new warning code, no refusal; the
   state-chip vocabulary is untouched. Content rows stay byte-faithful — nothing inside a row is
   ever escaped, so the disclosure cannot introduce the corruption it exists to prevent — and the
   sub-row is a separate row that follows the fold-row convention: its `text` is the whole rendered
   line, it carries no anchor, and the narrowing validation forbids one on it.
5. **The card renders the sub-row as muted notice chrome, and decline is honest.** The toolview
   card draws the sub-row as a muted, notice-style line — chrome, not file content — and the
   client's row clamp counts a sub-row with its row, so no clamp boundary can orphan one from the
   row it describes. Compatibility is HONEST DECLINE, not degradation: an older build meeting the
   `sub` marker declines the composed presentation and draws the generic row, which re-prints the
   tool's text verbatim, sub-rows included — the disclosure survives, only the chrome is lost. The
   presentation version does NOT bump: the gate is equality-based, so
   PRESENTATION_META_VERSION stays 2 and persisted history keeps replaying instead of blanking.
6. **The history corrections.** The serve-side notice never existed downstream, so nothing was
   retired here. The upstream read-side bidi disclosure rejection (upstream ADR-0011) is adopted by
   reference: served rows stay byte-faithful and undisclosed, and a read-side notice must not be
   re-proposed without a tool-call-count measurement. One sentence in upstream ADR-0009's
   Consequences — that a newly inserted code point is uninspected — is stale: the shipped upstream
   code annotates added rows too, and this port follows the code (spec #355 user story 5), so an
   insertion's added rows disclose what arrived.

### Considered Options

- **A serve-side notice** — never shipped here, and retired upstream before landing on four
  measurements: every in-scope code point is already a distinct token, so a notice adds attention
  rather than information, and its effect is unobservable in the available benchmark.
- **Escape the removed row in the diff** — rejected by counterexample (upstream ADR-0009): a model
  that reuses the escaped text writes the literal escape string to disk, and every column after the
  code point shifts.
- **Persist served text so the comparison names what was served** — rejected on cost (upstream
  measurement: raw line storage multiplies store size and adds synchronous I/O per read). The
  wording says what the row contains, never what was served.
- **Change the canon instead** — rejected: the canon is not the guard and cannot be (upstream
  ADR-0010; already true here under ADR-0040). A canon-surviving member's substitution applies
  silently too, and no canon change fixes that — only the disclosure does.
- **A read-side bidi notice** — rejected by reference (upstream ADR-0011): a token-reading model
  holds the code points in byte order, so a notice is attention, which is the argument that retired
  the serve notice. The renderer owns the human-facing half.
- **Gate the disclosure on an intent heuristic** — rejected: the tool must not guess whether a
  removal was intentional, and the in-scope code points are rare enough that fatigue is not the
  risk.

## Consequences

- The disclosure lands on the model's own action, where it cannot be ignored as a trailing footnote
  can. No schema change, no migration, no new persistence, no read-path change: read output is
  byte-identical for every file, clean or not.
- A read-only consumer still gets no signal — an auditor that never edits learns nothing from this
  mechanism. That gap is accepted and belongs to the renderer (upstream ADR-0011 records the
  rejection of the read-side half).
- The shadow `str_replace_editor` and the built-in `write` stay blind: no diff, no surface to
  annotate. Their blindness is recorded so the mechanism's reach is not over-read.
- **Release-gate item.** Before any release, the live E2E runbook
  ([docs/e2e-live-verification.md](../e2e-live-verification.md)) must walk the edit card with a
  disclosed row: an edit over a line carrying e.g. U+00A0, verifying the caret sub-row on the
  model-facing diff and the muted notice line on the card.
- **Load-bearing assumption, deferred with medium confidence:** a model attends to a response to
  its own edit more than to a trailing read footnote. The upstream benchmark could not measure
  tool-call count, and this host has no transcript replay gate either; if that metric appears here,
  re-measure — that measurement, not this record, decides whether the mechanism earns its keep.
