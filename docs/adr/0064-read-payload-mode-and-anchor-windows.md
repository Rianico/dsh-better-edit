# ADR-0064 — Read payload: render `mode` and anchor-centred windows

Date: 2026-12-08

## Status

accepted (spec #318; adopts the members of upstream `Read payload` ADR-0041 this host can
honour, amends [ADR-0029](0029-windowed-read-projection.md) for merge-after-resolution and
warning placement)

Amended by [ADR-0065](0065-read-chrome-leading-annotations-leased-outline-rows-and-the-fold-gate.md)
— decision 4's outline refusal is lifted; the payload decision stands.

Related: [ADR-0029](0029-windowed-read-projection.md) (the read projection's union merge),
[ADR-0035](0035-full-read-authority.md) (the `fullRead` verdict owner),
[ADR-0058](0058-anchor-model-4-char-digit-reserved-file-scoped.md) (anchor spellings),

### Upstream reference (pinned)

`pi-better-edit@13b8496`: `docs/.archive_adrs/0041-read-payload-flat-file-target-with-windows-and-top-level-mode.md`,
`src/file-content/admission.ts` (`admitWindow`, `resolveAnchorWindow`, `planWindows`,
`anchorWarning`, `DEFAULT_WINDOW_LIMIT`, `DEFAULT_ANCHOR_RADIUS`, `WINDOWS_ARRAY_CONTRACT`),
`src/file-content/preview.ts` (`fmtReadPreview`, `emptyFilePreview`, `fmtRows`).

## Context

Upstream settled richer read members than this host absorbed: a render `mode` and windows that
are either line ranges or anchor-centred ranges. This host already had the flat single-file
target (`path`), top-level paging, `windows`, `encoding`, and the union merge (ADR-0029), so a
caller written against upstream's `{ file, windows?, mode? }` payload was refused for members the
host could honour, and:

1. every read allocated anchors, prefixed every row with `HASH│`, and recorded served evidence —
   even when the caller only wanted text;
2. a held 4-character anchor could not be asked "show me around this line" without first being
   converted to a line number, which is the round trip anchors exist to remove (a stale or
   foreign anchor was only discoverable by a failed edit).

`mode: "outline"` needed the read-expansion AST provider seam this host had never carried
(divergence D-18); spec #336 reopened that refusal and [ADR-0065](0065-read-chrome-leading-annotations-leased-outline-rows-and-the-fold-gate.md)
lifts it.

## Decision

1. **Canonical `path` stays; `file` folds.** The platform target key is `path` (divergence D-11);
   the existing `file_path`/`file` folds keep upstream-shaped transcripts admissible.
2. **Top-level `offset`/`limit` paging stays.** Upstream's model schema folds a flat request into
   one window; this host keeps the flat request as first-class, with "to end of file" when
   `limit` is absent.
3. **Upstream defaults live inside `windows` only.** `{ offset }` defaults `limit` to 50,
   `{ around_anchor }` defaults `radius` to 10. Top-level `offset`-without-`limit` keeps the
   existing EOF behaviour, so no existing call changes.
4. **`outline` is admitted on both paths (amended by ADR-0065, spec #336).** The original text
   refused it: the parameter enum is now `served | verbatim | outline`, the direct-call admission
   accepts it and skips the caller-window cap, and outline serves the AST provider's declaration
   lines with a leading banner. The note and fold record live in ADR-0065; this decision's payload
   rules stand.
5. **An unresolved anchor window omits only itself and warns.** Missing, retired, foreign,
   stale-epoch and empty-file anchors each yield one
   `[Window warning: Anchor '<a>' not found; window omitted]` in request order; the call never
   fails because of it. Typed refusals remain the edit's served-evidence gate.
6. **The union merge runs after anchor resolution.** Each resolved anchor window becomes a plain
   line window `[max(1, line - radius), min(totalLines, line + radius)]` before
   `mergeWindowRuns`, so ADR-0029's one-render-one-serve contract survives the new window kind.
   `totalLines === 0` resolves the anchor as unresolved first, so no zero-limit window is built.
7. **`verbatim` is hashless, serves nothing, and never clears drift.** Plain rows, no
   `HASH│` prefix, no `lineHashes`, no reservation/retirement; `served: []`; no `recordServed`,
   no retirement persistence, no `clearDriftReported`. The per-line cap and the truncation budget
   still apply, sized without the anchor prefix. `FileView.fullRead` stays mode-free (ADR-0035);
   the serve/drift gate lives in `read-and-serve` (`!verbatim`).
8. **No page chrome.** Verbatim adds no header or mode marker; the empty file speaks
   `[File is empty.]` at any offset, a lone blank line `[1 empty line]`, and served mode keeps
   its anchored empty sentinel. No cross-file `files[]`, no bash views, no selection-range note.
9. **Anchor warnings are one leading block; past-EOF keeps its caller slot.** The warnings render
   before every section in request order; a past-EOF message still orders sections without
   splitting a run (ADR-0029 §4). When every window is unresolved the page is the warnings only —
   no refusal and no past-EOF text.
10. **`fullRead` stays a function of request shape and truncation; the serve/drift gate is
    mode-owned.** `readView` computes the verdict (ADR-0035); `read-and-serve` is the only place
    that consults the mode before `recordServed`/`clearDriftReported`.

### One read-only lease source (module seam)

Anchor resolution uses the edit path's read-only lease gate: one `leaseFor(anchor)` (current
snapshot epoch, `retiredAt === null`) followed by `rebasedLineOf(lineId)`. The constructor moved
out of the private mutation engine into `src/lease-source.ts`, which imports only store types,
`isCurrentSnapshotEpoch` and the `LeaseSpanSource` type; the engine and the read path both import
it, and `test/arch/lease-source-imports.test.ts` proves the arrows stay one-way. No
resolution-time expiry predicate exists on this tree, so read and edit stay in lockstep; a later
expiry port moves both. The lease source is built lazily by `read-and-serve` (which owns the
session key), so a verbatim read that names no anchor window loads no store, and `file-view` sees
only the lease-source type.

### Wire hardening inside the adopted members

The dsh value-schema subset declares shape only (no `minimum`/`minLength`/`maxLength`), so
admission owns every bound: positive integers, a four-character anchor, the sixteen-window cap
over mixed kinds, and the defaults. `windows` items are an exact two-branch `oneOf` with
`additionalProperties: false` and one required discriminator per branch — a host hardening over
upstream's all-optional offset branch, which keeps the union exact. A non-array `windows` value
refuses with the upstream-equivalent window-shape sentence
(`WINDOWS_ARRAY_CONTRACT`); a JSON-stringified array parses for direct callers, while the live
gate may refuse it first because the platform gate runs before the tool body.

### Presentation

`fmtReadPreview` returns `shown` — the rows the page rendered, post-cap, position-sorted — as the
single card source. `tool-read` builds `presentation.lines` from `shown` via the existing
`capReadLine`. In served mode `shown` equals today's card rows exactly (pinned); in verbatim it
renders the plain rows including oversize placeholders and truncation.

## Consequences

- A read-only task can name `mode: "verbatim"` and pay neither anchor allocation nor served-state
  pollution; it also cannot hide reported drift.
- An anchor now buys context directly; a retired/foreign anchor costs one warning, not a failed
  call.
- `windows` no longer only means line ranges, but `undefined`/`[]` and top-level precedence are
  unchanged, and the cap counts both kinds.
- `outline`, the AST read-expansion seam, page chrome, cross-file `files[]`, `encoding` codecs and
  a resolution-time expiry predicate are all explicitly out of scope; they remain upstream-only.

## Evidence

- Admission matrix: `test/tools/read-anchor-windows.test.ts` (contract seam, live gate, schema
  oneOf), `test/tools/read-verbatim.test.ts` (`outline` on both paths).
- Resolution/merge/warnings: the preview-seam cases (defaults, clamping both ends, empty file,
  request order, all-missed, past-EOF caller slot, overlap union) plus `readView` with an injected
  lease source (live/retired/foreign/unknown).
- Verbatim: hashless store state (`latestLineageFor` untouched), drift gate, paging/window parity,
  prefix-free byte accounting, empty/lone-blank markers, card parity and oversize/truncation.
- Lease-source one-way imports: `test/arch/lease-source-imports.test.ts`.

## References

- Upstream `pi-better-edit` ADR-0041 (supersedes ADR-0040), `src/file-content/admission.ts`,
  `src/file-content/preview.ts` at `13b8496`.
- [ADR-0029](0029-windowed-read-projection.md) — union merge; amended here (merge after
  resolution, warning placement).
- [ADR-0035](0035-full-read-verdict-owner.md) — the mode-free `fullRead` verdict.
- `src/file-view.ts` (`admitWindows`, `resolveWindows`, `fmtReadPreview`), `src/lease-source.ts`,
  `src/read-and-serve.ts`, `src/contract.ts`, `src/tool-read.ts`.
