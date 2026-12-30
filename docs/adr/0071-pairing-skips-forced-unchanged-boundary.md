# ADR-0071 — Pairing skips a forced unchanged boundary

Date: 2026-12-30

## Status

Accepted / Implemented (targeted port of upstream `pi-better-edit@80bc8d2` ADR-0044, spec #402 /
ticket #403; implemented in `src/snapshot-store/pairing.ts` with the differential corpus
`test/core/pairing-trim.test.ts`).
Upstream's ADR-0044 number is already taken downstream by
[ADR-0044](0044-windows-smoke-gate-on-ci.md) (Windows smoke gate), so this decision is recorded as
ADR-0071 with the same decision and the downstream adaptation. No schema, identity or payload
change rides this record.

Related: `src/snapshot-store/pairing.ts` (`PairingOptions.trim`, `forcedBoundaryRun`,
`pairSnapshots`, `pairLineage`), `test/core/pairing-trim.test.ts`,
`benchmark/runtime.mjs` + `benchmark/baselines/55711340-darwin-arm64-node26.json`.

## Context

Downstream's `pairLineage` / `pairSnapshots` re-pairs a freshly-read file against its latest
committed lineage so unchanged lines keep their anchors (`src/hashline/hash.ts`
`alignToLatestLineage`, read checksum-miss path). The patience engine scans the whole file: two
canon-count maps, the `∩LIS min-displacement` backbone, and bounded leaf recursion. A small edit in
a large file spends that scan over the unchanged prefix and suffix even though the engine's own
rules would decide those lines cheaply.

Upstream's `80bc8d2` paired ADR-0044 with the measurement: on a 100,000-line fixture with one
rewritten line, full pairing took ~133–145 ms and the trimmed path ~21.5 ms; the read after the
change dropped from ~791 ms to ~689 ms, with every unchanged anchor stable and identical pairing
output. Downstream adopted the same `canonHash`-based descriptor shape (`src/snapshot-store/pairing.ts`)
after the lineage-store rewrite, so the evaluation-order shortcut ports directly.

## Decision

1. **Trim the provably forced common boundary before the engine.** `pairSnapshots` counts each
   canon in the whole previous and whole current snapshot, then walks the common prefix while the
   aligned canons are equal **and** unique on both sides, then the common suffix while the
   remaining aligned canons are equal and unique. Those runs are zipped positionally; `pairSnapshots`
   calls the existing recursive engine only for the remaining middle. `pairLineage` inherits the
   shortcut through `pairSnapshots`.
2. **Uniqueness is the safety condition.** A canon that occurs once in the whole previous snapshot
   and once in the whole current snapshot, sitting at the same boundary position after earlier
   forced pairs, must be paired by every maximum-length alignment: skipping it admits a strictly
   longer alignment, and pairing it at zero displacement cannot worsen the minimum-displacement
   optimum. A duplicated boundary canon stops the trim: which copy survived is precisely what the
   engine decides fail-closed; the shortcut never guesses. No common boundary means no trim and the
   engine runs exactly as before.
3. **`trim?: false` stays the differential reference.** `PairingOptions` gains `trim?: boolean`
   (default `true`), matching the upstream test seam beside `scanBudget`. The differential corpus
   in `test/core/pairing-trim.test.ts` asserts `pairSnapshots(a, b)` deep-equals
   `pairSnapshots(a, b, { trim: false })` over a seed-pinned randomized corpus with forced shared
   boundaries and the adversarial cases — duplicates, moved blocks, edge insertions/deletions,
   fully changed files, and the duplicated-boundary/whole-file-duplicate shapes — plus a tripwire
   that the shortcut is not bypassed.
4. **Budget accounting is preserved.** When a trim happens, the top-level interval is still charged
   against `scanBudget` (the scan the untrimmed engine would have done) before the middle is
   aligned as a sub-interval. An injected tiny budget therefore keeps its pre-trim meaning: a
   budget too small for the whole interval pairs nothing.
5. **No other surface moves.** The pairing result, fail-closed rules, anchors, store schema
   (unchanged by this port; `HASH_STORE_VERSION` was 13 at filing), load/retention semantics, and
   caller contracts are unchanged.
   `alignToLatestLineage` and `src/snapshot-store/lineage-store.ts`'s re-pairing inherit the shortcut
   without call-site changes.

## Consequences

Measured on macOS arm64 with Node 26 (`benchmark/runtime.mjs`, 20,000 unique lines, one changed
line; full JSON for the baseline is in
`benchmark/baselines/55711340-darwin-arm64-node26.json`):

- Baseline on `55711340` (before the trim): default and `trim: false` run the same full scan,
  24.6–37.9 ms per pairing across five samples (median 30.5 ms default / 24.6 ms trim-off).
- On this branch: trimmed median 5.3 ms vs 26.3 ms for `trim: false` in the same process (trimmed
  samples 4.4–10.4 ms, trim-off 22.2–34.6 ms), with identical pairing output (`identical: true`);
  the trimmed samples stay page-priced in the changed
  middle while the untrimmed path pays the whole-file scan. Full 100k-line numbers from upstream
  remain the scale reference (~6.7× pairing speedup there).

The residual risk is the proof itself: if a future change weakens “globally unique in the unchanged
boundary ⇒ forced” (for example a different backbone rule), the differential corpus fails and this
record must be revisited with it.

## What this does not do

- It does not trim duplicated or mismatched boundaries, does not change the engine's backbone or
  leaf rules, and does not relax fail-closed retirement.
- It does not change the store schema, retention, lease behavior, or token-side benchmark
  (`benchmark/run.mjs`); the runtime harness is additive.
- It does not move the upstream cursor (`0b1934c`) or clear the #361 “declined” history for
  ADR-0044; this ticket reopens and ports that artifact per spec #402.
