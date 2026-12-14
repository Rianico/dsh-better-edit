# ADR-0068 — Retention runs only on fresh snapshot commits

Date: 2026-12-13

## Status

Accepted (fix for #361, targeted port of upstream `pi-better-edit@80bc8d2`, upstream ADR-0042).

Refines the trigger clause of [ADR-0021](0021-lru-snapshot-vacuum.md): the 50 MB global budget, the
per-path window, the 7-day lease TTL and the 1-hour retired-lease grace are unchanged.
Complements [ADR-0064](0064-vacuum-deferral-reporting-severity.md), which owns how a pass that did
run is reported. The store-janitor lifecycle GC stays out of scope (issue #362).

Related: `src/snapshot-store/lineage-store.ts` (`MaterializedSnapshot`, `commitSnapshot`,
`ensureLineageTables`), `src/hash-store.ts` (`vacuumAfterMaterialization`, `upsertSnapshot`,
`commitSnapshot`), `src/snapshot-store/vacuum.ts` (`vacuumSnapshots`, the pin probe),
`src/constants.ts` (`HASH_STORE_VERSION`), [ADR-0020](0020-atomic-store-pairs-and-corrupt-lineage-repair.md)
(the repair arm that discards an unusable family).

## Context

`hash-store`'s materialization trigger ran `vacuumSnapshots` after **every** `commitSnapshot`, and a
commit does two very different things. It inserts a fresh `file_snapshots` row when the path has no
committed version of this content; or it **adopts** the row that is already committed — the read-path
cache hit — updating nothing but the anchors that were re-assigned and the leases that were re-served.

Adoption adds no row and no lineage bytes. It therefore cannot move the store further from, or closer
to, its budget; charging it a global sweep buys nothing. It costs something, though. The sweep's pin
probe asks, per committed snapshot, "does this `(path, snapshot_hash)` still have a lease or an undo
target?" `served_leases` holds one row per served line, so a hot file carries thousands of rows, and
`idx_leases_file_retired (file_path, retired_at)` narrowed that probe only to the path. Every
snapshot at that path re-scanned the path's whole lease set, on every read of unchanged content.

Downstream has no batch materializer: `session-view`'s `grantServeLeases` calls `commitSnapshot` once
per file, so this trigger is the whole read/edit retention cost.

## Decision

1. **One commit answers whether it inserted.** `LineageStore.commitSnapshot` returns
   `MaterializedSnapshot { snapshotId, inserted }`. `inserted` is `true` on a fresh path and on the
   repair arm — which deletes an unusable family and re-materializes it, so the store really does
   gain a row — and `false` when an already-committed usable row is adopted.
2. **Retention is owed only by an insert.** `vacuumAfterMaterialization` returns immediately when
   `inserted` is false; otherwise it sweeps once, after the transaction commits, protecting
   `[snapshotId]` exactly as before. Store open still runs `vacuumSnapshots`, so deferred reclamation
   still happens in a read-only session. Retirement semantics are untouched: an adopting commit still
   updates anchors and retires leases the snapshot no longer covers, inside its own unit.
3. **The pin probe gets a covering index.**
   `idx_leases_file_snapshot (file_path, served_snapshot_hash, retired_at, updated_at)` is created in
   `ensureLineageTables` beside `idx_leases_file_retired`, so every open is idempotent. The probe's
   equality is on the first two columns; the last two make the `retired_at`/`updated_at` predicate
   answerable from the index instead of from the table row. A path-only index is not sufficient: the
   `served_snapshot_hash` equality is what keeps one snapshot's probe from reading its siblings'
   leases.
4. **The stamp follows the index.** `HASH_STORE_VERSION` moves 12 → 13. The delta is one additive
   index, so `ensureLineageTables` recreates it and `migrateForward` only re-stamps; there is no data
   step and no row is rewritten.

## Consequences

- Reads of unchanged content no longer pay a store-wide pin scan: an adopting commit runs no sweep.
- The budget cannot be violated by the deferral. A store exceeds the budget only because an insert
  put it there, and every insert sweeps; the just-inserted row is protected, so the sweep evicts
  older candidates and the retention invariant holds exactly where it can break.
- Newly unpinned rows may wait for the next fresh commit or the next store open to be evicted. That
  only defers reclamation; it cannot grow the store.
- An existing store pays one upgrade open. [ADR-0062](0062-versioned-store-files.md) makes the bump a
  copy-forward into `hash-store-v13.sqlite` (`VACUUM INTO`, no source rewrite), after which
  `migrateForward` stamps 13 and `ensureLineageTables` builds the index. Opening was already the
  store's sweep point, so the index build rides a pass that was going to run anyway; the copy is the
  price of the generation bump, not of the index alone.
- The repair arm keeps its old cost: it inserts, so it sweeps. That is the correct reading — the
  store gained a row and lost one, and the sweep is what keeps the replacement honest.
