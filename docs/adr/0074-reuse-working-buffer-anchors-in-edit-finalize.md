# ADR-0074 — Reuse working-buffer anchors in edit finalize

Date: 2026-12-31

## Status

Accepted / Implemented (follow-up to the #402 perf absorption, ticket #420; adapts upstream
`pi-better-edit@97020cc` #406 / `eaaa638` #411 to downstream's single mutation engine). No schema
change; upstream cursor stays `0b1934c`.

Related: [ADR-0017](0017-content-addressed-line-identity.md) (line identity),
[ADR-0070](0070-perf-absorption-schema-chain-and-digest-migration.md) (v16 store context),
[ADR-0073](0073-window-scoped-anchors-for-warm-stat-reads.md) (preceding read follow-up).

## Context

Downstream's edit loop (`runFileEdits`) computes stable working-buffer anchors for every applied
edit inside `applyOne` with `lineHashes(..., { content: previous, hashes: previous, removedHashes })`,
`persist: false`, and the batch's evolving `reservedHashes` / retired sets. At the end of the loop
it then called `lineHashes` a second time on the final content with `lastApplied` and `persist:
!dryRun`, re-running `mapStableHashes` over the whole file and re-paying `fileAnchorSeed` — a
redundant full-file stable-anchor pass on every applied edit (and an extra canonical-path lstat).

Upstream #406 removed that pass by adding `resultHashes` to `lastApplied` and a conservative
`selfRemovedMayShiftAllocation` recompute. That guard exists because upstream's stable map can let
removed-hash blocking/hint changes shift a fresh allocation between the working pass and finalize.
Downstream's `mapStableHashes` differs: it marks every old hash slot occupied and adds
`removedHashes` to the blocked set on every working pass, and `runFileEdits` mutates the same
`reservedHashes` set with prior items' removals. For the last applied item, applyOne's map and the
old finalize map therefore have the same previous content/hashes/removed set and the same blocked
set (`reservedHashes ∪ last removals`).

## Decision

1. **Reuse the working-buffer result in finalize.** `runFileEdits` returns `resultHashes =
currentHashes` (the last `applyOne` result, or the original anchors for a no-op-only turn) and
   no longer calls `lineHashes` on the final result. `lastApplied` tracking is removed.
2. **Preserve the persistence side effect without the hash pass.** When `!dryRun` and at least one
   edit applied, finalize persists the already-computed anchors through the same snapshot IO seam:
   `snapshotIOFor(undefined).upsert(path, contentChecksum(result), splitLines(result).length,
resultHashes, result)`, with the same catch-and-log failure handling as `lineHashes`. Dry-run
   keeps `persist: false` and writes nothing.
3. **Pass `sessionKey` to the working pass.** `runFileEdits` forwards `opts.sessionKey` into
   `applyOne`, so anchor-space-exhaustion promotion inside the working pass clears the session's
   retired anchors/cards and emits warnings once, instead of being re-run by finalize.
4. **Keep collision, duplicate, and removed-hash behavior unchanged.** `mapStableHashes` is not
   changed; its existing removed-hash blocking and slot occupancy are the single source of truth.
   No separate `selfRemovedMayShiftAllocation` recompute is added because downstream's working pass
   already produces the blocked-removal variant (verified by the collision test in
   `test/core/edit-finalize-anchors.test.ts`).

## Consequences

- One full-file stable-anchor map and one canonical-path seed lookup are removed per applied edit.
- Snapshot persistence, dry-run no-persist, duplicate-line identity, removed-anchor retirement,
  promotion warnings, drift/diff/card outputs, and the edit payload contract stay byte-identical.
- The initial load hash pass and each applied edit's working-buffer pass remain; no schema or
  lineage format change.

## Evidence

- `test/core/edit-finalize-anchors.test.ts` — stable-pass count is one per applied edit; seeded
  collision/removed-hash e2e matches the authoritative map and fresh anchor; duplicate-line/removed
  anchors stay frozen; dry-run preview leaves no result snapshot.
- Updated `test/core/canonical-path-retarget.test.ts` warm-edit lstat expectation 9 -> 8 (the
  removed finalize pass no longer calls `fileAnchorSeed`).
- `node benchmark/runtime.mjs` (node v26.14.0, darwin/arm64, iterations 5; before built from
  `origin/main`, after from this branch): `largeEdit` (1200 lines, 100 replaced) median
  37.148 ms -> 32.280 ms (samples before 53.881/36.434/37.148/37.209/30.054; after
  47.499/36.394/29.460/32.280/30.136), RSS 170.6 MiB -> 169.3 MiB. Baseline JSON not committed
  (#422 owns the baseline refresh).

## What this does not do

- It does not change the anchor assignment algorithm, schema, or store format.
- It does not remove the working-buffer pass itself or the initial read/load hash pass.
