# ADR-0075 — Carry aligned line identities into snapshot materialization

Date: 2026-12-31

## Status

Accepted / Implemented (follow-up to the #402 perf absorption, ticket #421; adapts upstream
`pi-better-edit@92ca806` #408 / `eaaa638` #411 to downstream's `alignToLatestLineage` +
`commitSnapshot` seams). No schema change; upstream cursor stays `0b1934c`.

Related: [ADR-0017](0017-content-addressed-line-identity.md) (content-addressed line identity),
[ADR-0070](0070-perf-absorption-schema-chain-and-digest-migration.md) (v16 store context),
[ADR-0074](0074-reuse-working-buffer-anchors-in-edit-finalize.md) (preceding edit follow-up).

## Context

A checksum-miss read or edit load aligns drifted content against the latest committed lineage in
`alignToLatestLineage` (`src/hashline/hash.ts`). That function runs `pairLineage`, so every paired
line keeps its anchor and the caller already knows which prior `line_id` each current line matched.
`lineHashes` then persists the new snapshot through `HashSnapshotIO.upsert` ->
`HashStore.upsertSnapshot` -> `commitSnapshot` (`src/snapshot-store/lineage-store.ts`), where the
insert path decoded the latest lineage again and called `pairLineIds` -> `pairLineage` on the same
content — a second full pairing pass for the same result. Upstream #408 removed that duplicate by
carrying the alignment's `lineIds` through the upsert descriptor; downstream has no snapshot
descriptor, and its served-read enrollment instead flows through `recordServed` ->
`grantServeLeases` -> `commitSnapshot`.

## Decision

1. **Return line ids from the alignment.** `alignToLatestLineage` returns `lineIds` parallel to
   `hashes`: entry `i` is current line `i + 1`'s inherited `line_id` from the same `pairLineage`
   mapping, or `null` for an unpaired line that materialization mints fresh. `lineHashes` exposes
   the array through `HashAlignmentOptions.lineIds` and passes it as the optional `lineIds`
   argument to `HashSnapshotIO.upsert`.
2. **Expand the upsert boundary only as needed.** `HashSnapshotIO.upsert`,
   `HashStore.upsertSnapshot`, `upsertSnapshotFor` and `CommitSnapshotInput` accept optional
   `lineIds?: readonly (number | null)[]`. `snapshotIOFor` forwards the argument; no other upsert
   caller changes its call shape.
3. **Trust structurally valid supplied ids; fall back fail-closed otherwise.** On a fresh insert,
   `commitSnapshot` uses `lineIds` only when the array length equals `splitLines(content).length`
   and every entry is `null` or a uint32. It then skips decoding the latest lineage and skips
   `pairLineIds`, minting fresh ids for `null` entries in the same counter order as before.
   Existing-snapshot adoption keeps the stored ids untouched, and absent, length-mismatched or
   malformed evidence falls back to authoritative `pairLineIds` pairing unchanged.
4. **Carry aligned ids into served enrollment.** `normFromText`/`NormFile`/`FileView` expose
   `lineIds` only when the alignment ran; `readAndServe` forwards them in `ServeContext` and
   `grantServeLeases` passes them to `commitSnapshot`. Cached hits, previous-state stable remaps,
   preview/no-persist loads, stat-identity adoption and warm stat-window adoption carry no aligned
   ids, so their behavior is unchanged.

## Consequences

- A checksum-miss materialization that carries valid ids pays one `pairLineage` (the alignment)
  instead of two, and avoids re-decoding the latest lineage inside `commitSnapshot`.
- Anchors, duplicate-line identities, homogeneous-run ordinal carry, retired anchors, line ids,
  leases, drift notices, fail-closed fallback and preview/no-persist behavior stay byte-identical.
- No schema, wire or prompt change; upstream cursor remains `0b1934c`.

## Evidence

- `test/core/materialize-line-identities.test.ts` — alignment ids vs authoritative pairing;
  supplied ids skip pairing and match authoritative lineage rows; malformed/length-mismatched
  evidence falls back to pairing; the IO upsert seam receives the alignment ids; a mocked
  `pairLineage` count proves one pairing pass for a checksum-miss read and served lease
  materialization; a snapshot landing before materialization does not trigger re-pairing and keeps
  the alignment ids; preview/no-persist leaves no snapshot; cached/stat-adopted and reused-options
  reads clear or omit `lineIds`;
  drifted/homogeneous/duplicate read and edit-load cases pin line ids, anchors and leases.
- `node benchmark/runtime.mjs` (node v26.14.0, darwin/arm64, iterations 5; before built from the
  `origin/main` archive, after from this branch): `largeEdit` (1200 lines, 100 replaced) median
  33.581 ms -> 32.619 ms (samples before 45.181/34.889/33.581/33.431/32.254; after
  46.775/34.431/32.619/29.738/30.201), RSS 154.2 -> 169.1 MiB (noisy); baseline JSON untouched
  (#422 owns refresh).
- Ad-hoc checksum-miss alignment script `/tmp/t421-align-bench.mjs` (not committed): 12000 lines
  with an inserted head line, 7 iterations; median 34.640 ms -> 23.581 ms (~31.9% lower) (samples
  before [60.157, 34.64, 28.946, 29.864, 28.678, 40.923, 38.209]; after [44.187, 27.913, 23.581,
  23.032, 22.403, 23.679, 22.304]).

## What this does not do

- It does not change `HASH_STORE_VERSION`, lineage encoding, lease tables or snapshot selection.
- It does not remove the alignment pairing itself or alter pairing/retired-anchor semantics.
- It does not adopt the upstream descriptor/working-buffer APIs wholesale.
