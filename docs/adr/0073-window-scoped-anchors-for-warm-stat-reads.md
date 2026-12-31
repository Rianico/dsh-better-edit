# ADR-0073 — Window-scoped anchors for warm stat-hit reads

Date: 2026-12-31

## Status

Accepted / Implemented (follow-up to the #402 perf absorption, ticket #419; adapts the intent of
upstream `pi-better-edit@6d26c1f` #463 to downstream v16 chunked lineage and FileView contracts).
No schema change; upstream cursor stays `0b1934c`.

Related: [ADR-0070](0070-perf-absorption-schema-chain-and-digest-migration.md) (v16 chunked lineage
and the documented full-`FileView.hashes` deviation), [ADR-0035](0035-full-read-authority.md)
(full-read verdict), [ADR-0043](0043-rejection-rows-are-a-fresh-read.md) (serve snapshot/lease
triple), [ADR-0072](0072-use-time-corruption-quarantine-with-guarded-sqlite-handles.md) (guarded
store handle).

## Context

The T4 chunked-lineage port moved range validation onto `statSnapshotRangeFor` and
`resolveSnapshotLineageRangeBytes`, so a warm stat-hit page fetched only the chunks overlapping its
line window. The output contract still required `FileView.hashes` to hold the whole file's anchors,
however, so `readStatSnapshot` called `statSnapshotFor` and `view.anchors()` after validating the
range. That rebuilt every anchor on every warm window read and kept the read O(file) in anchor
assembly and memory — the `warmWindowRead` 20k-line page benchmark paid it on every iteration.

## Decision

1. **Validate warm ranges only from range bytes.** A served page/window request resolves its
   requested line ranges after decode (single `offset`/`limit`, merged/overlapping windows, and
   `around_anchor` windows through the existing lease source). Each merged range is validated from
   `statSnapshotRangeFor` / `resolveSnapshotLineageRangeBytes` bytes: snapshot line count, content
   checksum/epoch, range start, record count and byte length, per-line canon digest, anchor
   spelling, uniqueness across the ranges, and retired-anchor exclusion. The warm path never calls
   `statSnapshotFor`, `snapshotViewFor`, `getSnapshot`, or `latestLineageFor`. Missing, corrupt,
   mismatched, BOM/CRLF, or over-budget content falls back to the existing full validation path.
2. **Window-scoped output stays on the existing read seam.** `FileView.hashes` remains the full
   file's anchors for full and cold reads. When the warm range path succeeds, it carries only the
   requested merged ranges' anchors in line order, and `FileView.statWindow` records the snapshot
   identity (`snapshotHash`, `statKey`, line count) plus those ranges. `fmtReadPreview` receives
   optional window ranges and slices each requested run from them instead of a full hash array;
   outline and verbatim modes keep their existing paths.
3. **Serving a warm window adopts the existing snapshot instead of re-committing it.**
   `readAndServe` derives canons only for the window ranges and passes `statWindow` in the serve
   context. `recordServed` uses the precomputed snapshot hash for the mirror binding and
   `grantServeLeases` calls the new `adoptStatWindow` lineage-store method inside the existing
   store transaction: it re-checks the stat row against the snapshot hash/line count, re-validates
   and decodes each range, and grants leases for served rows from the range records' line ids and
   canon hashes. A failed adoption throws into the existing `recordServed` rollback path, so a
   reader never advertises unleased anchors. Full reads and cold pages keep the existing
   `commitSnapshot` path unchanged.
4. **Input/output parity is a test obligation.** Warm and full paths must produce byte-identical
   rendered text, served rows, shown rows, truncation and next-offset fields for pages, short
   pages, overlapping/reversed/past-EOF windows, and anchor windows; corrupt or mismatched ranges
   must fall back to full anchors. A test forbids the full anchor seams on the warm path and spies
   `adoptStatWindow` for the serve path.

## Consequences

- Warm window reads assemble anchors, canons and leases only for the requested lines; the full
  text still decodes (this record does not add raw window-only content decoding).
- A warm page's `FileView.hashes` is no longer a full-file array; `statWindow` marks that shape and
  carries the range mapping. Full and cold reads keep the full array contract.
- `around_anchor` resolution still runs through the existing lease/identity source
  (`positionsByIdentity`); only its window output is range-scoped. That residual is recorded as
  divergence D-46.
- No schema, wire, or tool-prompt change.

## Evidence

- `test/core/read-window-anchor-output.test.ts` — full-vs-warm parity for single pages, EOF-clipped
  pages, overlapping/reversed/past-EOF windows and anchor windows; forbidden full-seam test;
  serve/lease adoption test; corrupt-canon fallback and 20k-line warm page.
- `test/core/read-warm-window.test.ts`, `test/core/chunk-range-read-407.test.ts` — updated
  window-scoped expectations and range-only validation calls.
- `node benchmark/runtime.mjs` (node v26.14.0, darwin/arm64, iterations 5; before built from
  `origin/main`, after from this branch): `warmWindowRead` 20k lines page offset 10000 limit 200:
  warm median 23.183 ms -> 8.532 ms, cold 77.846 ms -> 75.752 ms, RSS 168.4 MiB -> 135.7 MiB.
  Baseline JSON is not committed here; ticket #422 owns the baseline refresh.

## What this does not do

- It does not change `HASH_STORE_VERSION` or any table, column, or migration step.
- It does not skip whole-file text decode for window reads, and does not optimize outline-mode
  anchor assembly.
- It does not replace the full content-hash fallback or weaken any freshness check.
