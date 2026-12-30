# ADR-0070 — Perf-absorption schema chain and packed-lineage migration

Date: 2026-12-30

## Status

Accepted / Implemented (plan record for the 2026-12-30 perf absorption, spec #402 / ticket #403).
All three generations landed as separate releases: **v14 implemented** (2026-12-30, #405 —
`HASH_STORE_VERSION = 14`), **v15 implemented** (2026-12-30, #406 — `HASH_STORE_VERSION = 15`,
served mirror) and **v16 implemented** (2026-12-30, #407 — `HASH_STORE_VERSION = 16`, chunked
lineage). The plan record was filed in T0/#403, where `HASH_STORE_VERSION` stayed 13; v16 (CoW
lineage) is the final schema in the chain — no v17 is planned. The decisions here bind the
Phase 2–4 implementations (#441, #458b/c, #460, #446, ADR-0043, #464a/b, #465), all landed;
final verdict and benchmark summary are in `docs/absorption-plan.md` §Absorption plan 2026-12-30.

Refines [ADR-0062](0062-versioned-store-files.md) (one generation file per
`HASH_STORE_VERSION`, copy-forward adoption, no in-place cross-name migration) and
[ADR-0068](0068-retention-runs-only-on-fresh-snapshot-commits.md) (retention trigger). Relates to
[ADR-0016](0016-store-version-flap-guard.md) (fail-closed newer store), the `line_lineage` DDL in
`src/snapshot-store/lineage-store.ts` (`ensureLineageTables`), and the janitor's
`danglingSnapshots` family in `src/lease-expiry.ts` / `src/store-janitor.ts`.

Related: `src/constants.ts` (`HASH_STORE_VERSION`), `src/hash-store.ts` (`ensureSchema`,
`migrateForward`, `buildStore`, `sweepForeignAnchorGeneration`), `src/snapshot-store/lineage-store.ts`,
`src/snapshot-store/vacuum.ts`, `src/lease-expiry.ts`, `src/store-janitor.ts`.

## Context

Downstream v13 has one atomic, un-stepped `migrateForward(db, storePath)` that stamps the version
after copying the served shell into `served_session_meta`. Three upstream perf commits add schema
work that must be sequenced against it:

- `#441` (`55e3c1c`) replaces row-per-line `line_lineage` with packed lineage records (line id,
  canon u32, raw u32 with the high bit marking an absent raw digest, and 4 ASCII anchor bytes).
  Downstream's `line_lineage` stores `canon_hash` / `raw_hash` as decimal `TEXT` (the `xxh32`
  spellings), so v13 → v14 must parse those columns into uint32.
- `#464a/b` (`c00d9c0`) adds a compact served mirror (`mirror_mode`).
- `#465` (`e67d26d`) adds copy-on-write `lineage_chunks` with a manifest and `lineage_mode`.

Three downstream-only conflicts sit in the same seam:

1. `ensureSchema` calls `ensureV7Tables` → `ensureLineageTables` **before** `migrateForward`, so the
   legacy `line_lineage` DDL runs unconditionally. Once v14 retires that table, every reopen would
   recreate an empty legacy table beside the packed storage.
2. `src/lease-expiry.ts:danglingSnapshotDeletionPredicate` is a downstream-only janitor predicate
   that queries `line_lineage` directly; it has no upstream counterpart and must change with the
   storage it inspects (`src/store-janitor.ts` consumes it as the `danglingSnapshots` family).
3. `sweepForeignAnchorGeneration` (`src/hash-store.ts`), `src/snapshot-store/vacuum.ts` (lineage
   delete/pricing), and the lineage tests (`lineage-store`, `lineage-raw-hash-migration`,
   `checksum-miss-lineage-alignment`) name `line_lineage` directly.

## Decision

1. **Schema chain: v14 → v15 → v16 when released separately; one guarded `13 → 14` bump if one
   release carries all three.** Under ADR-0062 each landed release gets one generation file:
   - **v14 (Phase 2 storage foundation):** packed lineage (`#441`), fused digests and zero-copy
     lineage (`#458b/c`), `LoadedSnapshotView`/splice digests/sparse occupancy (`#460`), the
     trigger-maintained committed-byte counter and O(1) vacuum fast path (`#446`), ADR-0043's
     `file_snapshots.stat_key` column + `idx_snapshots_path_stat` index, and `#464c` undo
     word-membership.
   - **v15 (Phase 3 read/served state):** compact served mirror (`#464a/b`, `mirror_mode`) with
     `outline_folds` preserved.
   - **v16 (Phase 4 CoW lineage):** `lineage_chunks`, manifest, `file_snapshots.lineage_mode`,
     `snapshot_chunk_bytes` generation triggers.
     If all three land in one release, they collapse into a single `13 → 14` bump whose internal
     sub-steps are guarded independently (table/column existence, mode value), so a store already
     carrying an intermediate shape still migrates without pointless generation churn or lost
     rollback slots. Every data step is idempotent: re-running it after a partial or repeated open
     changes nothing, and no step assumes the previous step ran in a different transaction.
2. **Decimal `TEXT` → packed uint32 migration fails closed.** Every non-null `canon_hash` /
   `raw_hash` is validated as a canonical decimal uint32 (`0..4294967295`) before conversion; a
   malformed, out-of-range, or otherwise undecodable value aborts the whole migration inside its
   `BEGIN IMMEDIATE` unit, rolls the transaction back, and surfaces as a corruption-class failure so
   the existing open path quarantines/rebuilds the store. The migration never coerces a bad digest
   to `0`, never truncates modulo `2^32`, and never drops the row silently. The packed record's
   layout is: `line_id` u32, `canon` u32, `raw` u32 (high bit set = raw absent), and the 4 ASCII
   anchor bytes; `anchor` remains validated against `HASH_RE`.
3. **`line_lineage` DDL ordering is fixed, not patched around.** `ensureSchema` may create only the
   DDL a pre-migration store needs to be read; the legacy `line_lineage` `CREATE TABLE` is gated so
   it never runs when the stored stamp is ≥14 (or moves into the pre-v14 migration path), and the
   packed/chunk lineage tables are created for the target version before their data copy. Child
   lineage tables are always ensured after `file_snapshots`, and target-only columns (including
   `outline_folds`) stay column-guarded. After a successful v14 copy the legacy `line_lineage` table
   is removed or retained only as an inert pre-v14 artifact per the ticket's migration decision;
   reopening a migrated store must leave no newly created empty legacy table.
4. **`danglingSnapshotDeletionPredicate` is replaced with storage-native predicates.** For v14 the
   predicate detects `file_snapshots` rows with `line_count > 0` whose packed lineage payload is
   absent or fails packed decoding; for v16 it adds the chunk-aware form (manifest/chunk presence
   and validity). The `danglingSnapshots` janitor family name and its SQL-predicate seam in
   `src/lease-expiry.ts` stay, so `src/store-janitor.ts` keeps one deletion contract. The predicate
   never queries `line_lineage` after v14. `sweepForeignAnchorGeneration`,
   `src/snapshot-store/vacuum.ts` (delete and byte pricing), and the three lineage tests move in the
   same ticket that moves the rows.
5. **`migrateForward` stays the sole stamp writer.** Steps run inside its `BEGIN IMMEDIATE` beside
   the `assertNotNewer` re-check and stamp write; `ensureSchema` runs first and must be safe for both
   the stored and target versions. Each bump updates the pinned assertions in
   `docs/divergence-from-upstream.md` (schema row), `test/arch/ledger-links.test.ts`,
   `test/core/janitor-lifecycle-392.test.ts`, and the store migration/adoption/flap tests, and adds
   v13 → v14 copy-forward, rollback (v14 file left byte-identical), and corrupt-digest refusal tests.

## Consequences

- Separate releases retain one rollback slot per schema generation under ADR-0062; a combined
  release still has one clean generation bump with guarded replayable sub-steps.
- A corrupt v13 digest cannot silently become a different anchor identity: the store quarantines
  and rebuilds rather than serving coerced lineage.
- The janitor, foreign-generation sweep, vacuum, and tests have one storage owner per version; no
  caller reaches for a table whose shape changed underneath it.
- Cost: the v14 migration must parse and validate every legacy digest row, and the corrupt-store
  refusal can quarantine a store where a permissive parser would have opened with wrong anchors.
  That is the intended fail-closed trade-off.
- Final state (2026-12-30, #408): T0–T4 are complete; v14, v15 and v16 landed as three separate
  guarded generations, v16 is the final schema in the chain (no v17 planned), and the upstream
  cursor stays `0b1934c`.

## What this does not do

- It does not bump `HASH_STORE_VERSION` in T0/#403 (`HASH_STORE_VERSION` stays 13 there), does not
  add any v14/v15/v16 table in T0, and does not move the upstream cursor (`0b1934c`).
- It does not add a v17 generation: v16 is the final schema in the chain (see Implementation
  status).
- It does not decide `#465`'s cache/ABA design beyond its schema slot; that landed with v16 in
  #407 (see Implementation status).

## Implementation status (2026-12-30, #405)

Phase 2's storage foundation landed alone as **v14**: `HASH_STORE_VERSION` moved 13 → 14, and v15
(served mirror) and v16 (CoW lineage) remained future, separate generations at this boundary
(decision 1); both landed later (#406, #407).

- **Schema objects:** `file_snapshots.lineage BLOB` holds one 16-byte record per line — `line_id`
  u32, `canon` u32, `raw` u32 (the high bit of anchor byte 0 marks an absent raw digest), and the 4
  ASCII anchor bytes validated against the production anchor alphabet. `file_snapshots.stat_key`
  (`TEXT`) with `idx_snapshots_path_stat` carries ADR-0043 stat identity (upstream's ADR-0043; local
  ADR-0043 is the rejection-serve record). `snapshot_committed_bytes` (`id = 1`) plus three
  `file_snapshots` triggers (`insert`/`delete`/`update`) holds the committed-byte total, pricing
  packed `length(lineage)` and falling back to `16 * max(1, line_count)` exactly as vacuum does.
- **Retirements:** the `line_lineage` DDL is gone from `ensureSchema` (via `ensureLineageTables`),
  so fresh and ≥14 reopens never recreate the legacy table; a successful v13 → v14 migration drops
  it. `danglingSnapshotDeletionPredicate` now tests packed presence only:
  `line_count > 0 AND (lineage IS NULL OR length(lineage) != line_count * 16)`.
- **Migration (`migrateLineageToPackedColumns`, `src/snapshot-lineage.ts`):** runs inside
  `migrateForward`'s `BEGIN IMMEDIATE` beside the stamp write; table/column-guarded, transactional,
  and idempotent. It validates `line_id`, `line_count`, row order and anchor and converts canonical
  decimal uint32 `TEXT` digests into packed uint32. It **fails closed**: any malformed,
  out-of-range (> 4294967295), or non-canonical (leading zero, negative, non-string) digest aborts
  the **whole** migration, rolls back, and surfaces as corruption so the open path quarantines and
  rebuilds the store empty — the deliberate tightening of upstream's per-snapshot row quarantine
  chosen in decision 2, because a coerced digest would silently change anchor identity.
  Copy-forward leaves the v13 source byte-identical (ADR-0062); a later corrupt v14 open
  quarantines and rebuilds.
- **Consumers (same ticket):** `LoadedSnapshotView`/`loadedSnapshotViewFromBlob` row-bound
  provenance, sparse open-addressed anchor occupancy (dense bitset promoted near saturation), fused
  `lineDigestsU32`/`fillLineDigests` over the pure-JS ASCII XXH32 fast path, packed splice and
  anchor-word helpers, the O(1) under-budget vacuum fast path with `protectSnapshotIds` and the pin
  probe deferred until eviction is possible, undo membership via `anchorWordSetOf`/
  `anchorWordOrNull`/`undoAnchorDelta`, and stat identity: `stat_key` is stamped only by
  authoritative reads, a stat hit selects the row then re-validates every per-line canon, and any
  mismatch or miss falls back to the content-hash path rather than serving stale anchors.

## Implementation status (2026-12-30, #406)

Phase 3's read/served state (T3) landed alone as **v15**: `HASH_STORE_VERSION` moved 14 → 15;
**v16 (CoW lineage) was still future at this boundary** (decision 1) and landed later in #407.

- **Schema and migration:** `served_session_meta.hashes` is nullable and gains `mirror_mode`
  (`dense` | `spans` | NULL legacy), `mirror_snapshot_id`, `mirror_snapshot_hash`; every existing
  column (`reported`, `retired`, `canons`, `cards`, `outline_folds`) is preserved. Fresh stores
  create this shape directly. `migrateForward`'s `BEGIN IMMEDIATE` rebuilds a v14 table guarded by
  `PRAGMA table_info` introspection (idempotent on fresh v15), then `migrateLegacyServedMirrors`
  converts legacy JSON rows losslessly: dense when a committed current-epoch snapshot carries the
  exact duplicate-resolved lineage, else spans only when strictly shorter, else legacy untouched
  (corrupt JSON stays readable). Every UPDATE is guarded on the observed raw row.
- **Codec and dense invalidation:** `src/served-mirror-codec.ts` encodes spans payloads
  `{len, at}` (non-null positions only), sniffs legacy/spans payloads, validates length/keys/anchor
  spellings, and fails closed to `undefined`. A dense row is re-verified against its committed
  current-epoch snapshot by id, hash, path, line count and packed-blob validity; a detached or
  corrupt binding returns `[]`, clears the mirror columns and drops that session's served leases
  while preserving the row's unrelated columns.
- **Consumers:** `SessionView` writes compact mirrors through `writeServedMirror` before
  `grantServeLeases` inside the existing `withStore` unit; `mirrorOnly` skips re-granting unless
  the mirror read invalidated. A bounded per-database parsed-mirror cache (validated against the
  exact stored raw payload or the dense binding key + `updated_at`) is invalidated on every served
  meta write/delete/prune/wipe/sweep/rebuild. Vacuum's pin probe additionally pins snapshots
  referenced by a live dense mirror (`updated_at >= now - SERVED_TTL_MS`).
- **Sparse leases (#400, #447a):** grants cover only a committed edit's diff rows and the drift
  rows its notice showed (`leaseRows` on the serve snapshot, plumbed from the edit response's
  `diffServedRows`/`driftServedRows`); the write-before-lease ordering is kept. After absent leases
  retire, the path's remaining active leases are re-stamped to the current snapshot hash in one
  UPDATE, and only when older than `SERVED_LEASE_REFRESH_INTERVAL_MS` (60 s); the 7-day active TTL
  and 1-hour retired grace are unchanged, and `mirrorOnly` skips re-granting unless the mirror read
  invalidated.
- **Count-only decode (#447b):** one `decodeTextPassCounts` pass feeds `normFromText`, `readView`
  and the read-and-serve callers; `NormFile`/`FileView` carry `lineCount`, `fmtReadPreview` accepts
  a precomputed total and slices with `sliceVisLines`, and the visible count matches `visLines`
  parity.
- **Warm stat-hit window (#463a):** a stat-hit page read validates in O(window): the snapshot
  binding, content checksum and line count, then per-line canon and anchor checks over the window;
  any mismatch falls back to the content-hash/fresh path. BOM content, CR/CRLF endings, and
  content over `RAW_RETAIN_MAX_BYTES` (1 MiB) gate the warm path off so the capture budget stays
  bounded. Measured trade-off accepted on the capture host: `warmRead` median 15.67 ms → 14.995 ms
  and the new `warmWindowRead` 20k-line page 32.205 ms → 21.493 ms (`benchmark/runtime.mjs`).
- **`#411` per-hunk dispositions:** `#409` mirror parse cache **PORTED** (bounded parsed mirror
  cache validated against the raw payload/dense key, invalidated on writes); `#406` finalize
  working-buffer anchor reuse **SKIPPED-DECLINED** for T3 (downstream recomputes; collision-shift
  risk deferred to a dedicated follow-up); `#407` compact column-slim lineage reads
  **SKIPPED-DUPLICATE** (T2's packed one-blob-per-snapshot lineage + `LoadedSnapshotView`
  supersede `line_lineage` column reads); `#408` alignment lineIds carry-through
  **SKIPPED-DECLINED** for T3 (needs cross-seam upsert/record API expansion; fail-closed pairing is
  already authoritative; deferred); `#411` benchmark harness/docs **SKIPPED-DECLINED** (downstream
  has its own runtime/retention harness; only `warmWindowRead` was adapted).
- Tests: `test/core/store-v15-migration.test.ts`, `test/core/served-mirror.test.ts`,
  `test/core/sparse-lease-grant.test.ts`, `test/core/read-warm-window.test.ts`, and the dense-pin
  and schema-pin updates across the existing suites. v16 landed later in #407.

## Implementation status (2026-12-30, #407)

Phase 4's CoW lineage (T4) landed alone as **v16**: `HASH_STORE_VERSION` moved 15 → 16; v16 is
the final schema in the chain (no v17 planned).

- **Schema and chunk format:** `lineage_chunks (chunk_hash BLOB PRIMARY KEY, data BLOB NOT NULL)`
  stores the same 16-byte packed records as v14 in 1024-line chunks (`SNAPSHOT_LINEAGE_CHUNK_LINES`);
  a chunk key is 8 bytes — dual-seed XXH32 (seed 0 then seed `0x9e3779b1`, little-endian).
  `file_snapshots.lineage` holds the manifest (8 bytes per chunk, concatenated keys) under
  `lineage_mode = 'chunked'`; a legacy row keeps its packed v14 blob with `lineage_mode IS NULL`.
- **Counter and caches:** `snapshot_chunk_bytes` (`id = 1`, `bytes`, `generation`) is maintained by
  three `lineage_chunks` triggers (INSERT, DELETE, UPDATE) that re-price bytes and bump
  `generation`; readiness re-creates missing or stale triggers and reconciles out-of-band
  `INSERT OR REPLACE` drift against `SUM(length(data))`, bumping the generation when bytes were
  re-priced. Two bounded per-database caches sit on top: validated chunks stamped with a generation
  and an assembled-lineage cache keyed on `generation:lineCount:manifestHex`. ABA and rollback
  discipline: a transaction rollback clears caches and stamps, a generation decrease resets the
  high-water mark and forgets stamps, and a healed in-transaction chunk's stamp stays null until the
  generation proves the transaction committed.
- **Writes:** new snapshots persist chunked manifests; a dirty-chunk write rewrites only the changed
  chunks and reuses unchanged predecessor chunks from the prior snapshot's manifest. A colliding or
  corrupt own-hash row heals with DELETE then INSERT (never `INSERT OR REPLACE`), a self-consistent
  stored row with different bytes throws, and `persistLineageChunks` rolls back its owned
  transaction and clears the chunk cache on failure.
- **Migration:** `migrateLineageToChunked` runs inside `migrateForward`'s `BEGIN IMMEDIATE` after
  `migrateLineageToPackedColumns` and before the served-mirror steps. It is transactional and
  idempotent (re-run issues zero writes); valid packed rows convert to chunked manifests, while
  invalid legacy rows are skipped fail-closed and left packed and readable with `lineage_mode IS
NULL`. Copy-forward leaves the v15 source untouched (ADR-0062); a stale chunked mode beside a
  NULL lineage is cleared first so a downgraded-stamp store reconverts.
- **Read seam and range fetch:** every read (`lineageFor`, snapshot views, stat views, anchor words,
  positions, entries, mirror dense bindings, legacy mirror conversion) resolves through one
  mode-aware resolver, `resolveSnapshotLineageBytes`; `resolveSnapshotLineageRangeBytes` backs the
  store range seams `snapshotRangeFor`/`statSnapshotRangeFor`, which fetch only the chunks
  overlapping the requested line range. Windowed warm validation compares the window's canon and
  anchor records from those range bytes, but `FileView.hashes` still requires full anchor assembly
  for the whole file — a documented deviation from a wholly range-local read contract, kept because
  the hash array is a full-file response.
- **Maintenance:** vacuum prices chunked rows at manifest bytes plus deduplicated chunk bytes (each
  shared chunk counted once), reclaims unreferenced chunks after eviction, and computes
  `pinnedBytes` post-eviction including chunks still shared with pinned survivors; a malformed
  manifest is priced manifest-only with a notice and defers reclaim, and a missing chunk row is
  priced as zero actual bytes. The janitor's `danglingSnapshots` family keeps the mode-aware SQL
  predicate plus JS chunk-presence validation (`danglingChunklessSnapshotIds`) for chunked rows with
  missing or corrupt chunks, reports reclaimed chunk bytes on the notice, and never exposes
  `lineage_chunks` to the batched DELETE path.
- Tests: `test/core/store-v16-migration.test.ts`, `test/core/snapshot-lineage-chunked.test.ts`,
  `test/core/chunk-maintenance-407.test.ts`, `test/core/chunk-range-read-407.test.ts`, and the
  schema/dangling pin updates in `test/core/lease-expiry-389.test.ts`,
  `test/arch/ledger-links.test.ts`, and `test/core/janitor-lifecycle-392.test.ts`.
