# ADR-0076 — Outline chain-level row headers with memoized level names

Date: 2026-12-31

## Status

Accepted / Implemented (ticket #417; adapts upstream `pi-better-edit@b849bca` #425 and
`1d4096d` #468 to downstream's `selection-note` and `file-view` outline seams). No schema change;
upstream cursor stays `0b1934c`.

Related: [ADR-0065](0065-read-chrome-leading-annotations-leased-outline-rows-and-the-fold-gate.md)
(leading chrome, leased outline rows and the fold gate), [ADR-0035](0035-full-read-authority.md)
(full-read verdict unaffected by outline chrome).

## Context

Downstream outline mode renders one leased declaration row per symbol under a single
`◤ outline` banner, with no per-row description: a model sees lines but not each symbol's kind,
visibility, enclosing chain or decorated span, and duplicate declarations on one line collapse to
one row without explanation. Upstream #425 gave outline symbols a decorated chain
(`OutlineChainLevel` per enclosing symbol, outermost first) and composed compact symbol-driven row
headers from that chain instead of the selection-range note. Upstream #468 then memoized sanitized
chain-level names per reused level object, because a skipped-heavy ancestor title (whitespace,
brackets and control/format code points) still scans the whole title per call even though output is
capped at 60 code points; the same ancestor was re-sanitized for every descendant row.

Downstream has no `OutlineChainLevel`, header sanitizer or row-header seam. Its Markdown provider
answers only `enclosingChain` (the AST provider alone answers `outline`), and its `OutlineSymbol`
carries only `name`, `kind` and `line`.

## Decision

1. **Carry chain metadata on each outline symbol.** `OutlineSymbol` gains `startLine`, `endLine`,
   `exported`, `chain` (`OutlineChainLevel[]`, outermost first, capped at
   `HEADER_CHAIN_MAX_LEVELS = 3`) and optional `nameCount`. `OutlineKind` extends the span kinds
   with TypeScript `re-export`; TypeScript/TSX adds `typeAlias` and from-source re-export rows
   (`export {…} from`, `export * from`, `export * as ns from`, and type-only `export type … from`,
   including `export type * from` / `export type * as ns from`; local export lists, `export
default`, and import-attribute `with {…}` / `assert {…}` re-exports are excluded — the pinned
   grammar does not parse import-attribute forms as export statements), detects `export`
   visibility through declaration wrappers, and
   excludes `method_signature` members of anonymous object types while keeping direct members of
   named aliases/interfaces/classes through the 64-level wrapper walk. The row anchor stays the
   physical declaration line; `startLine`/`endLine` report the decorated span.
2. **Reuse one chain-level object per ancestor.** The AST walk spreads its ancestor chain so every
   descendant shares the same `OutlineChainLevel` object; the Markdown heading stack pushes one
   `self` level and reuses it across following descendants. `listMarkdownHeadings` and
   `markdownOutlineSymbols` are added to the existing Markdown section/provider seam, with a shared
   fence/frontmatter-safe heading scanner (strict on unclosed leading frontmatter for outline,
   while `findMarkdownSection` keeps its tolerant pre-outline scan for the selection-range note),
   and `createReadSpanProvider` routes `.md`/`.markdown` outlines to the Markdown provider.
3. **Compose row headers from the symbol, not the selection-range note.** A row renders up to
   three chain levels joined by `>`; each level is `<vis?> <kind> <name>`, where `export` appears
   only for exported levels, `typeAlias` renders `type`, `re-export` renders `re-export` and omits
   the name, and each name is sanitized (brackets stripped, whitespace runs collapsed, Unicode
   Cc/Cf stripped, trimmed, capped at 60 code points). The innermost decorated span renders as
   `(<start>-<end>)` only when multi-line; a multi-line re-export adds `; <n> names` when its
   count is known. The complete header is `[L<line> · <description>]`. Headers bypass the
   selection-range note's silence and once-per-chain dedup rules.
4. **Adapt placement to downstream outline chrome.** The `◤ outline` banner, its wording, the
   count and folded-region facts, the anchored rows, leases and fold gate are unchanged. Each
   row's header renders as a plain `[L…]` line immediately before that row's anchored line, for
   shown rows only; header lines are chrome, never leased rows. The line budget still counts
   anchored declaration rows (not header lines) and truncation removes a row together with its
   header. This deviates from upstream's page/section-header placement and does not port #425's
   compact page/section headers or fold markers.
5. **Memoize sanitized names per chain level.** `sanitizeHeaderName` streams code points and stops
   once 60 output code points are collected, so a kept-prefix title costs O(60); skipped code
   points collect nothing, so a skipped-heavy title costs O(titleLen) per call.
   `outline-row-header.ts` caches `sanitizeHeaderName(level.name)` in a
   `WeakMap<OutlineChainLevel, string>` keyed by the reused level object, so each level sanitizes
   once instead of once per descendant row and the entry dies with the level. Output is
   byte-identical with or without the cache.

## Consequences

- Outline rows now carry visibility, kind, enclosing chain and decorated span; `type` and
  `re-export` rows and anonymous-member cleanup make the shape read match upstream's vocabulary.
- A skipped-heavy ancestor title no longer multiplies sanitization cost by its descendant count;
  the remaining O(titleLen) scan is paid once per level object.
- Row headers add one chrome line per shown declaration row and those header bytes are not
  separately byte-budgeted in this port; the declaration-row line budget and truncation semantics
  are preserved.
- Served rows, anchors, leases, fold-gate refusals, symbol counts, folded-region counts and
  selection-range notes behave exactly as before; no schema, wire or prompt change.
- **Load-bearing assumption:** the `WeakMap` key is the shared level object identity. A provider
  that clones a fresh level object per row loses the memo and falls back to one sanitize per row
  (still correct, just slower); both shipped providers reuse the object.

## Evidence

- `test/tools/read-markdown-outline.test.ts` — heading scan and Markdown outline symbols (chain
  cap, sibling pops, refusals including strict unclosed-frontmatter refusal vs tolerant section
  lookup), provider routing, read-mode outline headers, sanitizer parity table, and the
  skipped-heavy ancestor regression (500 subheadings, exact headers, shared level object, under
  1 s).
- `test/core/outline-row-header.test.ts` — row-header grammar: spans, `export`, `type`,
  `re-export` name counts, sanitization of hostile names, chain capping and empty-chain fallback.
- `test/tools/ast-provider-outline.test.ts`, `test/tools/ast-decorated-lines.test.ts` — type
  aliases, re-export recognition (including `export type *` forms and excluded import attributes),
  export visibility, metadata spans/chains, deep-chain bounds, anonymous object-type member
  exclusion and decorated-line stability.
- `test/tools/read-outline.test.ts` — leased rows and anchors unchanged, per-row headers rendered
  beside anchored rows, duplicate-line rows keep one header.

## What this does not do

- It does not port #425's compact page header, section headers or outline fold markers.
- It does not change the outline banner wording, `OutlineRequest` line budget, fold record, fold
  gate, selection-range note or served-row/lease behavior.
- It does not add a new language, schema field, tool parameter or prompt change, and it does not
  move the upstream cursor (`0b1934c`).
