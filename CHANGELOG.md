# Changelog

<!-- markdownlint-configure-file { "MD004": { "style": "asterisk" } } -->
<!-- Bullets stay `*`: semantic-release's preset writes `*`, and this file is excluded from the
     formatters so they cannot normalize them to `-`. Keep `# Changelog` as the FIRST line:
     @semantic-release/changelog rewrites the title in place only while the file starts with
     the configured `changelogTitle`, and prepends release notes above it otherwise. Do not
     move this title below the comments, and do not remove the title. -->

All notable changes to this project will be documented in this file.

## [Unreleased]

### Features

* **read,outline:** render compact chain-level row headers before each anchored outline row — outline symbols carry visibility, decorated spans, shared enclosing chain levels and TypeScript/TSX `type`/`re-export` rows, Markdown headings route through the outline seam, and each chain-level sanitized name is memoized per reused level object with byte-identical output; banner wording, anchors, leases, fold gate and selection note are unchanged. (ADR-0076) (#429)

### Performance Improvements

* **leases,store,read:** skip identical lease upserts with a bounded stat-validated tenancy memo, add typed mirror dedup and snapshot-view loops, hash LUT and sparse occupancy presizing, drift pairing shortcuts, narrow served-meta reads with deferred canons, single-pass line indexing, consolidated warm-read writes and transactions, scoped mirror-cache invalidation, and batched edit lease lookups with atomic retirement. No schema change. (#436)

### Miscellaneous Chores

* **bench:** refresh the runtime benchmark baseline for schema v16 — capture `benchmark/baselines/baa4d449-darwin-arm64-node26.json` with host, commit and command metadata and the `warmWindowRead` scenario, document methodology, gate semantics and reproducibility in `benchmark/README.md`, and record the comparison against the previous v13 baseline in `docs/absorption-plan.md`. (#430)
* **scaffold:** refresh git and CI projections — hardened `changelog-check.yml` (`edited` trigger, masked/fenced `Landing:` parser, stale-draft guard) and `scripts/changelog-gate.py` (title-grammar audit, prose-in-section rejection, `(BREAKING CHANGE) (#N)` attribution; `--stamp` retired for pr-land auto-stamp), add `.gitmessage`, install the canonical PR template, and record divergences holding `commitlint.config.js`, `scripts/release-changelog.mjs` and `ci.yml` (ADR-0044 windows job) against template bytes that would break the comment gate or weaken CI. (#435)

## [1.10.2] - 2026-12-31

### Bug Fixes

* **fs:** write through dsh 0.4.1's required `FsWriteOptions` (`createMode: 0o644` with the legacy intent in `expected`), retrying the write once only on the host's createMode refusal so pre-0.4.1 hosts keep their bare-intent write guards. (#412)
* **commitlint:** disable `footer-max-line-length` so squashed PR bodies whose `Token:`-prefixed evidence lines (e.g. `Before:`/`After:`) are parsed as trailers by conventional-commits-parser no longer fail the release preflight; header length, type, subject, and footer-leading-blank rules stay enforced. (#427)

### Performance Improvements

* **pairing:** trim the provably forced unique common prefix/suffix before the patience engine in `pairSnapshots`/`pairLineage`, keeping `trim?: false` as the differential reference, preserving scan-budget accounting, and pinning identical output over randomized and adversarial corpora (ADR-0071; port of upstream `80bc8d2` ADR-0044). No schema change. (#409)
* **hash:** add the pure-JS ASCII XXH32 fast path with fused lane/tail ASCII validation and wasm fallback for non-ASCII; materialize anchors from a char-code table without the spelling memo; answer hash-space exhaustion from a tracked occupancy count instead of an exhaustive probe. (#410)
* **store:** defer split/canon hashing until after adopt-existing materialization, fail closed on fresh snapshot alignment mismatch, and align checksum-miss content without copying prior lineage rows; add the count-only decode helper `decodeTextPassCounts`. (#410)
* **read,diff,pairing:** single-sort `pairLineage` with reused full-side frequency maps, and zero-split `genDiffFromLines` with direct line arrays on the undo and edit-response callers while preserving the removed-diff cap and card rows projection. No schema version bump. (#410)
* **store:** bump `HASH_STORE_VERSION` to 14 and store snapshot lineage as packed `file_snapshots.lineage` records (16 bytes per line: line id, canon digest, raw digest whose anchor-byte high bit marks an absent raw, and the 4 anchor bytes); add `stat_key` with `idx_snapshots_path_stat` and the trigger-maintained `snapshot_committed_bytes` counter. The transactional, idempotent `migrateLineageToPackedColumns` step converts v13 canonical decimal digests and fails closed — any malformed, out-of-range or non-canonical digest aborts and rolls back the whole migration. Copy-forward leaves the v13 store byte-identical, and `line_lineage` is dropped and never recreated. (#413)
* **store:** fuse canon and raw digests through `lineDigestsU32`/`fillLineDigests` over the pure-JS ASCII XXH32 fast path, bind checked lineage bytes into a zero-copy `LoadedSnapshotView` with row-bound provenance, add packed slice/splice helpers, and hold anchor allocation occupancy in a sparse open-addressed set that promotes to the dense bitset only near saturation — no per-allocation full bitset in the normal edit path. (#413)
* **vacuum:** read the trigger-maintained committed-byte counter for an O(1) under-budget fast path when protected snapshots are supplied, defer the pin probe until eviction is possible, price a missing packed payload as `16 * max(1, line_count)` to match vacuum pricing, and stop deleting a snapshot from touching a child lineage table. (#413)
* **store:** adopt upstream ADR-0043 stat identity — `stat_key` is stamped only by authoritative reads, a stat hit selects the row and re-validates per-line canons with any mismatch or miss falling back to the content-hash path, and edit/undo materializations never stamp — and resolve undo displaced/revived anchor membership from packed anchor words instead of rebuilding a full anchor set. (#413)
* **store:** bump `HASH_STORE_VERSION` to 15 and rebuild `served_session_meta` onto nullable `hashes` plus `mirror_mode`, `mirror_snapshot_id` and `mirror_snapshot_hash` while preserving `reported`, `retired`, `canons`, `cards` and `outline_folds`; the guarded, idempotent migration converts legacy JSON rows losslessly to dense or span mirrors (or leaves them legacy and readable), with every update guarded on the observed row. (#414)
* **store:** fail closed on a dense mirror whose committed snapshot binding is detached or corrupt — clearing the mirror columns and that session's served leases while preserving unrelated meta columns — pin live dense-mirror snapshots during vacuum, and cache parsed mirrors in a bounded per-database cache validated against the stored payload or dense key and invalidated on every served-meta write. (#414)
* **leases:** grant served leases only for a committed edit's diff rows and the drift rows its notice showed instead of every served row, refresh the path's remaining active leases to the current snapshot hash in one update once they pass a 60 s horizon, and keep the 7-day active TTL, 1-hour retired grace and write-before-lease ordering unchanged. (#414)
* **read,decode:** wire the count-only decode helper into normalizing, read-view and read-and-serve callers so a read counts, slices and previews visible lines from one decode pass instead of re-splitting the text, keeping visible line counts and preview output at parity. (#414)
* **read,warm:** serve a paged read that hits the stat-identity snapshot through an O(window) check of the snapshot binding, content checksum, line count and per-line canon/anchor pairs, falling back to the content-hash/fresh path on any mismatch and gating the warm path off BOM content, CR/CRLF endings and content past the retained-byte budget. (#414)
* **store:** bump `HASH_STORE_VERSION` to 16 and move snapshot lineage to content-addressed 1024-line chunks in `lineage_chunks`, keyed by an 8-byte dual-seed XXH32 hash, with `file_snapshots.lineage` holding the per-chunk manifest under `lineage_mode = 'chunked'`; the guarded, transactional, idempotent `migrateLineageToChunked` converts valid packed rows, leaves invalid rows packed and readable, runs inside `migrateForward`, and copy-forward leaves the v15 store byte-identical. (#415)
* **store:** write only dirty lineage chunks and reuse unchanged chunks from the predecessor snapshot's manifest, and cache validated chunks and assembled lineage on the `snapshot_chunk_bytes` generation counter with rollback and ABA discipline — a rollback clears caches and stamps, a generation decrease resets the high-water mark, and healed in-transaction stamps stay null. (#415)
* **vacuum:** price chunked snapshots at manifest bytes plus deduplicated chunk bytes so each shared chunk counts once, reclaim unreferenced chunks after eviction, compute pinned post-eviction bytes including chunks shared with pinned and dense-mirror-pinned snapshots, and price a malformed manifest at its manifest bytes with a notice while deferring reclaim. (#415)
* **janitor:** reclaim unreferenced lineage chunk bytes and report them on the pass outcome and maintenance notice, extend the mode-aware dangling-snapshot predicate with JS chunk-presence validation so chunkless chunked rows are deleted under `danglingSnapshots`, and keep `lineage_chunks` off the batched DELETE path. (#415)
* **read,store:** resolve every lineage read through the single mode-aware seam, fetch only chunks overlapping a requested line range for the store range reads, and validate the warm stat-hit window from those range bytes; full `FileView.hashes` still assembles full anchors, a documented deviation from the range-local contract. (#415)
* **store:** quarantine and rebuild on use-time SQLite corruption through guarded handle, statement, and iterator wrappers, caching prepare/exec/get/all/run/iterate wrappers with lazy own-override bindings and routing the one armed heal through the downstream rebuild slot. The contention budget moves to `store-retry` with a precomputed default and an allocation-free fast path while preserving the downstream 4300 ms envelope; no schema change. (#424)
* **read,store:** serve warm stat-hit page and window reads from chunk range bytes with window-scoped anchors only — `FileView.hashes` carries the requested merged ranges and `statWindow`, rendering slices those ranges, and serving derives canons and adopts the existing stat snapshot with range-revalidated leases instead of full anchor assembly. Missing, corrupt, BOM/CRLF or over-budget ranges keep the existing full-validation fallback; no schema change. (#425)
* **edit,mutation:** reuse the mutate loop's working-buffer anchors in edit finalize instead of re-running the stable-anchor map for the applied result, removing one full-file hash pass and its path-seed lookup per edit. The result snapshot still persists on live edits, dry-run keeps no-persist, and removed-hash collision fencing, duplicate-line identity, promotion, and preview anchors stay byte-identical. (#426)
* **edit,hash,store:** carry checksum-miss alignment line identities through snapshot materialization so drifted content is paired once instead of twice; malformed or absent identity evidence falls back to authoritative pairing, and anchors, duplicate-line identities, leases, drift notices and preview/no-persist behavior stay unchanged. No schema change. (#428)

### Documentation

* **absorption:** complete the 2026-12-30 perf-absorption chain (spec #402, T0–T4; ADR-0070, ADR-0071) with pairing boundary trim, pure-JS ASCII XXH32 hashing, char-code anchors and counted occupancy, single-sort pairing and zero-split diffing, v14 packed lineage with stat identity and a counter-driven vacuum, v15 compact served mirror with sparse leases and an O(window) warm read, and v16 chunked copy-on-write lineage with chunk-aware maintenance; upstream cursor unchanged at `0b1934c`. (#416)
* **perf:** record the perf-absorption schema chain and digest-migration decisions in ADR-0070, add the `#445`/`#444` ledger notes, and add the macOS-runnable runtime benchmark (`benchmark/runtime.mjs`) with the `55711340` baseline JSON. (#409)

## [1.10.1] - 2026-12-29

### Bug Fixes

* **read preview:** detach preview lines in every mode at the presentation seam so retaining multiple pages no longer pins a full copy of the file per page, on every supported Node version. (#401)

## [1.10.0] - 2026-12-28

### Features

* **janitor:** lifecycle wiring — steady-state passes run through `Agent.runMaintenance()` at the `agent/status` idle boundary with its synchronous busy throw guarded, and shutdown passes run inside the per-agent effect teardown under the slot scope before store detach, never opening a cold store; effect-owned listeners re-arm on reload with the persistent stamp deduping sweeps, and no tool hot-path event is subscribed. (#394)
* **janitor:** gated post-sweep compaction and one maintenance notice — after a successful GC pass whose deep check passes, SQLite `VACUUM` runs only in autocommit when free pages are at least 25% of the file and at least 1 MiB, under a short busy budget restored afterward; structured outcomes (`completed`/`skipped`/`in-transaction`/`no-free-pages`/`below-threshold`/`busy`/`failed`) with bytes before/reclaimed never throw out of the pass, and one contained plugin notice summarizes deleted families, compaction, and any heal when observable work happened (silent on a clean no-op, safe with no live console at teardown). No schema version bump. (#394)
* **janitor:** throttled batched store pass — one entrypoint sweeps expired/foreign/dangling lease, snapshot, undo, and served-meta families in batches of at most `janitorBatchSize` through the busy-retry path, reports per-family counts, stamps a persistent throttle in the store meta map (off/throttled/failed runs never mark; single-flighted in process), and deep-checks after marking with quarantine/rebuild routing; config seam `janitor`/`janitorIntervalMs`/`janitorBatchSize` with per-key env overrides. No schema version bump. (#394)
* **janitor:** shared lease-expiry semantics — one owner (`src/lease-expiry.ts`) defines the 7-day active cutoff and 1-hour retired grace consumed by grant resolution, the snapshot pin probe, store-open pruning, and the foreign-generation sweep; expired active leases are treated as absent at resolution (boundary equality still resolves), and explicit SQL deletion predicates for expired-active, retired-past-grace, foreign-generation, and dangling lease/snapshot families are exported for the janitor pass. No schema version bump. (#394)

### Bug Fixes
* **commitlint:** disable `body-max-line-length` so squashed PR bodies carrying markdown bullets no longer fail the release preflight; header length, type, and subject rules stay enforced. (#398)

* **janitor:** claim a corrupt store's whole file family at one quarantine suffix before moving any of it — a collision on the main file or any `-wal`/`-shm`/`-journal` sibling rolls the group back and retries at the next suffix instead of scattering siblings or overwriting earlier quarantine evidence; any non-`ENOENT`/`EEXIST` link failure falls back to the exclusive-create placeholder claim; contained claim-phase failures roll back, leave sources untouched, clean up placeholders, and report on the notice channel without throwing (a move-phase rename/unlink failure is contained per sibling, but earlier siblings may already have moved). (#397)
* **janitor:** seed a rebuild-exclusive hold's counted depth from zero rather than the enclosing outer scope's depth, so a stale continuation that outlives both the hold and the outer scope awaits a drain normally instead of being spuriously rejected as its own scope, while a scoped descendant entered during the hold remains counted and still fails loud on drain-sensitive calls. (#397)
* **janitor:** review round 3 — a load landing during a rebuild quarantine no longer deadlocks against the exclusive hold (the reopen opens directly; the waiting load adopts the reopened handle), exclusive passthrough scopes are counted and bounded to the live hold, a draining close no longer settles ahead of a notified waiter, every assembled plugin notice is sanitized centrally, and quarantine claims its target atomically so a cross-process collision cannot overwrite an earlier quarantine. (#394)
* **janitor:** review round 2 — the production heal seam now runs through the store-lifecycle slot's rebuild-exclusive barrier, so a heal refuses (reporting `rebuilt: false`) while another owner's scope is in flight instead of closing its handle mid-transaction, and quarantines every store sibling (`-wal`/`-shm`/`-journal`) with a collision-safe rename; one shared notice sanitizer (C0/C1/bidi controls, bounded) covers every lifecycle/rebuild failure notice, unprobeable due-probes report instead of silently skipping, and a failed busy-timeout restore on the compaction error path downgrades to `failed`. (#394)
* **janitor:** review-round remediation — production now binds the per-path quarantine/rebuild heal seam (only corruption-class deep-check failures route there; transient throws are a distinct non-heal outcome), the per-agent teardown cleanup returns its promise so Cordis awaits pass-then-detach (cold/off/throttled still closes synchronously), safe-integer bounds cap the janitor interval/batch config, a failed busy-timeout restore after `VACUUM` downgrades compaction to `failed`, and a permanently failing pass reports a contained sanitized notice instead of discarding its error. (#394)

## [1.9.0] - 2026-12-27

### Features

* **canonical:** memoize `canonicalAsync` by lexical path with a one-`lstat` device/inode validation (60 s TTL, 1024-entry FIFO eviction, `canonicalSync` unmemoized, test-only fs/clock seam), so a warm edit pays one `lstat` per hashing call instead of one per path segment; records ADR-0069 and divergence D-38. (#377)

### Bug Fixes

* **toolview:** set the path chip on the host secondary type scale (`--dsh-content-font-size-secondary`), so the collapsed edit row's path matches its `Edit` title and the `+N −M` totals instead of inheriting the 16px document default. (#383)
* **write:** clarify in the READMEs and `dsh-unique-design.md` that built-in `write` keeps the host's default overwrite behavior (blind/stale rejection depends on the host's `fs/write-intent` / observation policy; the plugin only guards `HASH│` echoes pre-execute and auto-reads post-execute), fix the `E_BLIND_REPLACE` retry wording so it does not say "retry the edit" for `write` callers, and refresh stale project-structure entries. (#387)

## [1.8.0] - 2026-12-14

### Features

* **edit:** disclose invisible code points on the edit path — every removed and added diff row carrying an in-scope code point gains one caret sub-row naming its 1-indexed code-point column, code point and Unicode name, from a frozen classifier held as in-repo data (no new dependency); the disclosure covers batch sections, foreign-cut member sections, dry-run previews and undo diffs, and the toolview card renders the sub-row as muted notice chrome that an older build declines honestly to the generic row; context rows are never scanned and the edit always applies (ADR-0067). (#364)

### Bug Fixes

* **undo:** cap the revert diff with the edit card's budget (400 lines / 80 KiB) and append the same truncation hint, so a large `undo_last_edit` answer can no longer spend its whole response on diff rows it could name; the file is restored either way and a short diff is byte-identical to before. (#366)

### Documentation
* **adr:** revise ADR-0069 after review — memoize `canonicalAsync` only (`canonicalSync` excluded because its callers own store identity), name the two retargets a one-`lstat` hit cannot see with the TTL as their bound, and replace the false fail-closed claim with what verification actually does (a stale window coerces a coherent older anchor space; only a seed transition refuses). (#372)


* **divergence:** record D-37 in the divergence register — the model-facing diff cap exists here and not upstream — and file the upstream report as pi-better-edit#390, naming the shared-seam decision rather than the symptom. (#368)
* **adr:** record ADR-0069, which proposes memoizing the canonical path with a device/inode validated hit — one `lstat` instead of one per path segment, with a stale entry costing a fail-closed `E_STALE_ANCHOR` rather than a wrong write — and refresh the register's ADR numbering pin to `0001..0069`. (#369)

### Performance Improvements

* **store:** run snapshot retention only when a materialization inserts a fresh snapshot row, so a cache-hit read that adopts an already-committed version pays no store-wide pin scan; add the covering `(file_path, served_snapshot_hash, retired_at, updated_at)` lease index (store version 13) so a fresh commit's sweep stays cheap on a large lease table. Retention policy — 50 MB budget, per-path floor, 7-day lease TTL and 1-hour grace — is unchanged (ADR-0068). (#365)

### Tests

* **test:** split the four size-bound soak files into a dedicated `test:soak` lane at full counts, while the default suite runs the same files, seeds and invariants at reduced counts selected by a `DSH_SOAK_FULL`/`DSH_SOAK_ITERS` seam — composed with the single-path de-flake from #366 — so the store-bound fuzz file stays inside its budget at default worker load (ADR-0069). (#370)
* **toolview:** pin an unknown row marker as its own decline family, so the historic older-build path is asserted literally instead of only through the anchored-`sub` family; the generic row still re-prints the tool's bytes. (#371)
* **tests:** stop the two property suites timing out on correct runs — both paid fs-bound path canonicalization per `lineHashes` call and minted a missing path per iteration, so each now reuses one existing path and its budget is a liveness net. (#366)

## [1.7.1] - 2026-12-13

### Bug Fixes

* **diagnostics:** route every plugin notice through one leaf sink, `emitPluginNotice` in `src/notice-channel.ts` (`console.warn` in a try/catch, no local imports), so host-logger-only diagnostics — install record, health row, self-heal, write-hook, preset-probe fallbacks, guidance, registration, reclaim — and the scattered store/config/lease `console.warn` notices reach stderr on a real 0.2.2 boot; keep the probe-fallback lines because the record's `fallback` is only a code, delete the logger plumbing and five install-site reporters, and pin the rule with source-level plus per-class console-capture tests that fail if a site reverts (ADR-0032, ADR-0066, ADR-0067 amendments). Text unchanged; no tool, store, or guidance change. (#360)
* **install:** announce the per-agent install record and the inactive-row health warning on the process warning channel (`console.warn`, the channel the plugin's other notices use) instead of the host root logger, which prints nothing on a real 0.2.2 boot; a successful install emits exactly one `dsh-better-edit: tool set {…}` line per created agent, a disabled main row emits one "did not install" line per agent, the retained in-process record stays the contract of record, and a host logger receives neither line (ADR-0032 and ADR-0066 amendments). No tool or store change. (#353)
* **self-heal:** unwrap a 0.2.2 scoped-layer entry's registration record to its definition before classifying ownership, so an unrelated `tools/change` — a delegated child's install, a sibling or peer registration — no longer deletes and re-registers `read`/`edit`/`undo_last_edit` and an in-flight step keeps admitting them; a genuine takeover (including a conditional record wrapping our definition) still heals in the noticing turn, a host that stores the definition directly is unchanged, and install-time collision detection reads the same shape (ADR-0032 amendment). (#351)
* **install:** warn once per created agent when the bundle row stayed inactive because an injected service such as `fs` is missing, through a second fs-free `dsh-better-edit/health` row that reads the shared install record and names the missing service; a healthy profile still logs only its `tool set` line, and a profile that disables the plugin must disable both rows (ADR-0066). No tool-set or store change. (#346)

* **preset:** decline the hashline `read` for an agent whose delegation filter denies a `read` the bound preset composes — no registration, no `tool:read` guidance, no self-heal entry — while every fallback (no `agentPresets`, preset-free, probe failure, a preset composing no tools) still installs it; the probe now reads the bound generation and the agent view as two keys, and the install record gains `readComposed`/`readAdmitted` (ADR-0032 amendment). A filter that denies only `edit` still gets `read`. (#347)
* **toolview:** align the `edit` card with the host chrome — the diff body becomes one horizontal scroll port with max-content columns, host line/body padding and `min-height: 1lh`, so a long line's `+`/`-` tint reaches its own end; the header gains the host dot, a plugin-drawn chip whose full path the host `Tooltip` reveals on hover or focus (replacing `PathLabel`, whose `title` folded with the text), and code-font totals; a leading `..` run folds to `…` for display in a new `displayPath` beside the untouched `path`. (#352)

## [1.7.0] - 2026-12-11

### Features

* **read:** absorb the selection-range note and outline mode (ADR-0065) as leading chrome — one `◤` line per annotated block, leased declaration rows with a banner, an optional digest-pinned `web-tree-sitter` host, the outline fold record with its `E_STALE_RANGE` gate, store schema 12's `outline_folds`, and the read-card note. (#342)

## [1.6.0] - 2026-12-09

### Features

* **read:** accept upstream's read payload members this host can honour — `mode: "served" | "verbatim"` (verbatim renders plain rows, allocates no anchors, records no served rows and leaves reported drift alone) and `around_anchor` windows resolved through the session's served lease, centred on the anchor's current line and clamped to the file, with `limit`/`radius` defaulting to 50/10; an unresolved anchor omits only its window and warns once in request order, the union merge still runs after resolution, and `outline` is not advertised (ADR-0064, ADR-0029 amendment). (#331)

### Bug Fixes

* **anchors:** start a taken base's probe at that base's own stride-chain position instead of a per-run cursor that began at index 0, so a fresh line can no longer be served the alphabet's first spelling (`AAAA`) when its base is carried; `lineHashesAligned`, `lineHashesPure` and `mapStableHashes` share the per-base cursor, and uniqueness, stride and pairing are unchanged. (#332)
* **tooling:** add the suite-wide `testTimeout`/`hookTimeout` that #328's message described but did not merge, so the rest of the I/O-bound arch-guard class measured at 5.1-6.4 s on a loaded runner stops running against vitest's 5 s unit-test default; the slowest guard keeps its own explicit budget. (#329)

* **tooling:** run `vitest` and `@vitest/coverage-v8` at one version (the tool itself refused the mixed pair as unsupported), take the arch suite off the 5 s unit-test default measured at 5.1-6.4 s on a loaded runner, add `scripts/flake-probe.sh` for a load-only repro, and make the two anchor/row goldens name the store, epoch and pairing decision when they break. No served message and no coverage threshold changes. (#328)

* **vacuum:** report an expected in-transaction deferral as a counted pass with one debug breadcrumb instead of a warning, key materialization reports by store identity so files in one workspace share a context, and bound the deferral counter with the existing report-ledger cap; genuine pressure and failing sweeps still warn with their payload. No store schema, budget, pin, eviction, or transaction change. (#330)

* **read:** stop `E_LARGE_FILE` carrying another arm's remedy — a `read` refusal names the read limit and the one-anchor-per-line capability, pointing at a non-line-based reader, while `edit` keeps "use write"; the allocator's `hash-space` arm is tool-blind and the context-free default names no arm. No cap change. (#319)

### Documentation

* **read:** teach the adopted read payload in the model-facing surfaces — `READ_DESCRIPTION` and the seeded `read.md` now state `mode: "served" | "verbatim"`, line and `around_anchor` windows with their 50/10 defaults and the anchor-miss warning, and name `outline` as unsupported; the glossary gains the render-mode/window terms and the host-only design notes cover resolution-before-merge and the hashless verbatim projection. Guidance and docs only; no payload change. (#333)

## [1.5.2] - 2026-12-07

### Bug Fixes

* **install:** accept the bundle row's absent `config` — the object-level default keeps a plain `dsh plugin add` (and every existing profile whose patch row carries no `config`) mountable instead of failing cordis validation, so the hashline tools install again; `toolPolicy` still defaults to `shadow` and the env override is unchanged. No store or anchor migration. (#315)

* **e2e:** seed the live rig's workspace registry entry with the path's real location, because the harness refuses a session whose cwd resolves away from it (`/tmp` vs `/private/tmp` on macOS), and remove both spellings on teardown. Tooling only; no package change. (#316)

## [1.5.1] - 2026-12-07

### Bug Fixes

* **guidance:** ledger the pre-ledger `edit.md` seed that `0.2.1`–`0.3.0` shipped (`e580f4a6…`) with a `v0.2.1` fixture, so an unedited `0.2.x`/`0.3.0` override refreshes instead of counting as customization; ADR-0052 §6 counts and its first-tag list are corrected, and a genuine customization still stays `preserve`. No store migration (closes #288). (#312)

* **install:** probe the agent's bound preset generation and register the decided tool set once — `read` is unconditional and the mutating tools follow the composition the agent actually joined, never the preset definition's current generation; the claim/reconcile gate is gone, so no advertised tool is removed after a step resolved. Adds explicit `toolPolicy: shadow | provide` (or `DSH_BETTER_EDIT_TOOL_POLICY`), one structured install record per agent, and a post-install `read` assertion. No store or anchor migration. (#310)

* **store:** give each schema generation its own `hash-store-v<schema>.sqlite` inside the unchanged tenancy directory, copy the newest store this build understands forward with `VACUUM INTO` (the source stays byte-identical), start an empty current generation when only a newer one exists, count every generation in the janitor while retaining the current plus previous in live directories, and name `storeDir`, `DSH_BETTER_EDIT_STORE_DIR` and the config path in `E_STORE_NEWER_VERSION`. (#304)

* **store:** give the adoption install fallback an owner token and a bounded, non-stealing wait, and treat a zero-length generation file as crash residue only when it is older than the crash threshold; add subprocess flap and hot-WAL evidence. (#309)

* **edit:** declare the root targets the contract cannot act without — `edit.file`, `edit.edits`, `read.path` — in the live wire schema and fold the documented `path`/`file_path` spellings inside `execute` before the host argument gate, so an omitted target fails fast as `INVALID_ARGS` while legacy aliases keep working; an explicit `null`/`""` still refuses with our `E_BAD_PAYLOAD` sentence, and the dead documentary schema literal is deleted (ADR-0063). (#314)

## [1.5.0] - 2026-12-05

### Features

* **toolview:** compose the `edit` row from the host `DisclosureRow`/`PathLabel` atoms — collapsed summary with a path chip, one section per file with its own `+N −M` for multi-file calls, anchored rows rendered verbatim from the v2 payload, `dry run` and warning-count state chips (titles list the `[W_*]` codes), and a typed `refused` row naming the tool's exact `[E_*]` code with its own text; `read` keeps `ReadBlock`, and syntax highlighting stays host-owned. (#283)
* **edit:** adopt the flat item contract — an item is `{ anchor_from, anchor_to, text }` plus optional `at: "in-place" (default) | "before" | "after"`; `before`/`after` splice at a zero-width point adjacent to a single-line target and refuse a multi-line target with `E_BAD_PAYLOAD`. Canonical payload is `text`; `remove_from`/`remove_to`/`replacement_text` still fold, while `replace_with` is refused with the admitted item shape. No store migration (`HASH_STORE_VERSION` stays 10); the engine keeps `replace_with` internally. (#265)
* **edit:** accept a same-file `text_ref` copy payload — each item carries exactly one of `text` or `text_ref` (`{ anchor_from, anchor_to, file?, mode }`); a same-file `mode: "copy"` reference verifies like a target range and lands byte-exact, while a foreign `file` or any `"cut"` refuses with `E_BAD_PAYLOAD` and writes nothing (E3). No store migration (`HASH_STORE_VERSION` stays 10). (#271)
* **edit:** accept a foreign `text_ref` copy/cut — a `text_ref` naming another served file lands the span bytes at the target, and a `"cut"` retires the source span under one ordered-commit transaction: the target insert is renamed before the source retires, the members share one transaction id with a durable `cut_intent` row that repairs on the next live apply, and undo of a cut member is correlated (`E_UNDO_TRANSACTION_OPEN`, `E_UNDO_REVERT_FAILED`). Store migration `HASH_STORE_VERSION` 10 → 11; PRE is each member's canonical image, no `raw_pre` (the foreign/cut arms E2 refused land here). (#273)

### Bug Fixes

* **read:** give `E_LARGE_FILE` a per-tool remedy — the lines arm carries an optional `context`, so a `read` refusal names the read limit and says to split the file or use a non-hashline tool, while `edit` (and an unthreaded context) keeps "edit limit" and "use write". Shares the upstream wording discussion ([pi-better-edit#373](https://github.com/Rianico/pi-better-edit/issues/373)) but resolves it locally; no cap change and the hash-space arm is untouched. (#291)

* **read:** map `FS_NOT_REGULAR_FILE` by the real path kind — a directory now reports `E_UNSUPPORTED_FILE` "Path is a directory" and a FIFO/socket/device reports "not a regular file (e.g. FIFO, socket or device)" with no encoding advice; `FS_NOT_TEXT` keeps the `read({encoding})` hint, and the host-filesystem fallback maps raw `EISDIR` to the same directory refusal. (#291)

* **edit:** claim `edit`, `str_replace_editor` and `undo_last_edit` synchronously on `agent/created` and fail closed behind a preset-policy guard, so the first composed schema names the definition dispatch will resolve while a read-only preset's transient `edit` is refused as a tool error and a declined name refuses terminally for the session; the probe then reconciles and unregisters every name it declines, and the write hook, the self-heal set and the guidance follow the policy's answer. `installAgentTools` owns the whole registration turn (ADR-0032 decisions 10-11). (#290)
* **self-heal:** replace an externally taken-over tool in the same `tools/change` turn — host `replace` when the registry exposes one and the installed identity verifies, else one synchronous reclaim + register, restoring the previous definition only when the name is empty — and back off exponentially (1s to 60s, reset after a stable window) instead of disabling after two heals. A suppressed heal arms one retry timer (cleared by an admitted heal and dispose), nested events coalesce, and each transition or suppressed attempt logs one final-state line naming the active tool with the armed delay and any gap. (#290)
* **edit:** state the served-echo refusal in the `text` rule — a replacement line that begins with the `HASH│` anchor served for its line is refused (`E_SUSPICIOUS_TEXT`) — completing the ported upstream text rule (anchor hashes and `HASH│` prefixes stay out of `text`, replaced lines are not repeated, insertion uses `at`; producers are `read`, `write`, or a diff). The bare-anchor sibling (`W_SERVED_BARE_TOKEN`) applies verbatim with one counted hint per call, never blocking. The compiled `edit.md` default moves to v1.7.0, so an override carrying the v1.6.0 default refreshes instead of counting as customization (closes #182). (#274)
* **guidance:** refresh the v1.3.0/v1.3.1 `edit.md` seeds instead of preserving them — both bodies enter `EDIT_HISTORY` with fixtures from their own tags, so unedited 1.3.x overrides upgrade. The divergence footer names the schema-wins rule (live anchor width; `text` or `text_ref` plus optional `at`) and, when the override claims a retired width, names that claim and the live width; the model-facing `edit` description and v1.8.0 body drop `replace_with`/`remove_from`/`remove_to`/`replacement_text`. The `f3d4890…` hash stays out: every published tarball from 0.3.1 to 1.4.0 was unpacked and its identity recomputed, none yields it, and allowlisting needs the reporter's confirmation, asked in #275 (closes #275). (#289)
* **edit:** drop two redundant prompt statements — `[USER]` lines are now described as informational rather than human-only, and the echoed-rows bullet is gone because the refusal text already states what to do with the rows it echoes; a `replace_with` item's refusal no longer restates the shape the description already shows. The compiled `edit.md` default moves to v1.8.0, so an override carrying the v1.7.0 default refreshes instead of counting as customization. (#285)

### Documentation

* **docs:** table all eleven warning codes in both READMEs — the ten applied-tier codes plus the read-tier `W_MIXED_EOL` — with a fourth Audience column (`MODEL`/`USER`, `—` for the read notice), and a parity test derives the set from `WARNING_REGISTRY` plus the `ReadWarningCode` union so the tables cannot drift again. (#291)

* **docs:** state that the `str_replace_editor` shadow exists only when the composed preset mounts `@deepseek-ai/dsh-tool-str-replace-editor`, cross-reference the built-in's `FS_ALREADY_EXISTS`, and correct the shadow's blind-edit description to `E_BLIND_REPLACE` (#268)

## [1.4.0] - 2026-12-02

### Features

* **undo:** scope `undo_last_edit` to the calling session: `file_undo` is keyed by `(session_id, path)` (store v10; legacy rows stay unowned), a stale refusal keeps the entry and says "the file changed since your last edit; nothing was written", and the help/guidance now say "your last edit"; undo expiry stays on the documented `undo_ttl_s` knob. No payload change (ADR-0060). (#253) (#259)
* **toolview:** mark rendered `edit`/`read` rows with `data-dsh-better-edit-view` (`diff`/`read`/`generic`) so a live check can tell a row that mounted without a card from one that never mounted; record the pinned-host live verification and its two probe traps, with the captured readings in `docs/evidence/2026-11-30-toolview-live-verification.md` (#250) (#251)
* **toolview:** register the `read` ReadBlock card on the same loader-wrapped bundle (key `read`, shadowing priority `-1`, 8-row chat cap) with `readCardModel` label/lines/totalLines/lang and a decline-to-generic rule, plus the `yaml` language mapping. (#248) (#251)
* **toolview:** register the `edit` DiffBlock card on a loader-wrapped web-client bundle (key `edit`, shadowing priority `-1`, 9-row chat cap), with the pure `editCardModel` seam and its decline-to-generic rule; the live-DOM screenshot is deferred to an operator-run 0.2.1-rc.2 check (T4, #245). (#247) (#251)
* **toolview:** emit replay-safe semantic metadata from `edit`/`read` — per-file `diffs` and a versioned `presentationMeta` the future slot view narrows on cold replay (#246) (#251)
* **anchor:** widen line hashes to 4 base62 characters and reserve the 10,000 all-digit spellings, so a bare anchor can never be misread as a line number. The base index is `xxh32(rawLine, xxh32(canonicalAbsolutePath)) % HASH_SPACE`, so identical bytes in two files derive different anchors and a cross-file paste fails `E_STALE_ANCHOR` instead of resolving. `ANCHOR_GENERATION` moves 2 → 3 (epoch key `4:3:<checksum>`), so every pre-generation-3 row is reclaimed at store open while `HASH_STORE_VERSION` stays 9 (ADR-0058, closes #240). (#244)
* **anchor:** split the allocator's ceiling from the read path's admission bound. `read` and `edit` admit 200,000 lines (`[E_LARGE_FILE]` with `limitKind: "lines"`), while allocation exhausts the 14,766,336 usable spellings (`limitKind: "hash-space"`), and every shipped string names the width from `HASH_LEN` (ADR-0058, closes #241). (#244)
* **anchor:** hold the model to three arch guards — one width owner, one occupancy initializer that seeds every allocation path with the digit reservation, and one test oracle derived from the canonical absolute path — with core and tool-seam cells for the epoch, geometry, seeding and cross-file refusals (ADR-0058, closes #242). (#244)
* **lifecycle:** public releaseHashStore + root dispose (T4) (#237)
* **lifecycle:** attach agents on tool calls, detach on dispose (T3) (#237)
* **lifecycle:** wire per-store slots into the store map (T2) (#237)
* **comment-gate:** enforce settled comment grammar across repo (#236)
* **lifecycle:** per-storePath slot registry (T1) (#237)
* **comment-gate:** hold every comment in the repo to the settled grammar with one shared predicate and two parsers. `harness/no-comments` is armed as `"error"` over root configs, `src/`, `test/` and `scripts/`, the `@babel/parser` generator owns the suppression file, and the arch suite pins the rule to Babel with a literal ceiling. `src/` and `test/` drain to zero legacy violations, so the baseline is empty and the ceiling is `0`; `benchmark/**` is out of scope and `pi-lens-ignore` is not accepted (ADR-0056, closes #232, #233, #234, #235). (#236)

### Bug Fixes

* **lifecycle:** gate release epochs per path and contain dispose rejection (T4R) (#237)
* **lifecycle:** keep close retryable and shut down every path (T2R) (#237)
* **lifecycle:** prune-on-reject hardening (T1R) (#237)

### Documentation

* **toolview:** record the B1 inline diff/read card decision (ADR-0059), the one-row-per-variant extension checklist, and the decline-safety matrix; note the deferred operator-run live-DOM screenshot (T4, #245 / #25). (#249) (#251)
* **lifecycle:** record the store lifecycle port (T5) (#237)
* **docs:** record the 4-char, digit-reserved, file-scoped anchor model — ADR-0058, the divergence ledger (`D-09` reclassified `ADAPTED-PORT`), the absorption-plan lane section, `AGENTS.md` and the guard inventory. (#244)

## [1.3.1] - 2026-11-26

### Bug Fixes

* **read:** keep the intrinsic 200 KiB line cap apart from the multi-window response budget. A later window whose first row fits a lone read but misses what is left of the budget is omitted with a `[Section does not fit in the remaining … read budget; not shown. Re-read it on its own.]` notice and honest byte truncation, spending only the notice so smaller windows still render; an intrinsically oversized row cites `200.0KB` instead of the shrunken budget, and the warning names only rows the shown prefix reached (closes #229). (#231)

* **edit:** give both unserved-interior messages one structural shape. One zero-import formatter owns the summary, run compression, plural agreement and remedy for the strict refusal and the hint; the hint names the replaced file-line count and the exact unserved file lines instead of a `min..max` envelope that could name served lines. Strict facts are unchanged, and a single line prints `Unserved file line: N` (ADR-0053, closes #223). (#227)

* **canon:** fence stored canon evidence by the full `CANON_VERSION:ANCHOR_GENERATION` snapshot epoch. The latest-snapshot lookup, the edit's lease source and the undo pin refuse a prior-epoch `line_lineage`/`served_leases` row; raw anchors stay generation-only. `src/snapshot-store/epoch.ts` owns the key shape and both predicates, and a canon-only undo pin is kept and re-derived on the current epoch. No migration or schema change (ADR-0054, closes #221). (#227)

* **edit:** one batch-rejection assembler owns build → record → throw, so a refusal that shows rows always leases them; a multi-item call renders one `Batch rejected: K of N edits failed; nothing was written.` verdict and one `- edits[i] (path) [E_CODE]:` bullet per failure, and a one-item call throws that item's bare diagnosis instead (ADR-0046 amended). (#225)

* **errors:** name where the standing encoding-migration consent lives — `$DSH_HOME/plugins/dsh-better-edit/config.yaml` — in the `[E_ENCODING_UNWRITABLE]` message and remedy, so the model is not left to guess the config location; the per-call `allow_encoding_migration` route is unchanged (#220)

* **edit:** a no-op-loop refusal joins the batch grammar and records the rows it shows, so a retry with a shown anchor resolves without a re-read; the changed-buffer variant stays rowless and names the read (ADR-0046 amended). (#225)

* **edit:** admission refusals state the fault plus one `Edit payload: { … }` shape line instead of a 972-character canonical-payload paragraph and a `Received:` echo of the model's own input — a malformed payload drops from 1201 to 171 characters, and anchor reasons lose their terminal period so the registry supplies exactly one. (#225)

### Tests

* **arch:** pin the rejection surface — ten full-message goldens through the real `edit` tool, the structural assembler/recorder ratchet, a producer ratchet for rejection and applied-tier warning headers, a region-oracle cell for the no-op-loop arm, and the admission budget at the tool boundary; each guard is demonstrated red by an injection that is then reverted. (#225)

### Documentation

* **docs:** record the batch-rejection grammar in `GLOSSARY.md`, amend ADR-0046 (arity-one rule, the assembler seam, the no-op-loop lease, the `edits[i]` deviation from upstream, the served-prompt clause), align the README error tables, and add the served-prompt clause the model reads (spec #214). (#225)

### Code Refactoring

* **store:** consolidate live v7 state onto `served_session_meta` and retire the v6 shells from every v7 path. Store version 9 copies `served` → `served_session_meta` once inside the existing transaction (`ON CONFLICT DO NOTHING`); `served`, `snapshots` and `undo` keep their exact v6 shapes and are no longer read, written, swept or pruned by v7. The legacy snapshot adapter and JSON importer are removed, `file_undo` is the sole undo row, and prepared statements drop 43 → 33 (ADR-0055, closes #222). (#228)

## [1.3.0] - 2026-11-25

### Bug Fixes

* **guidance:** track seed provenance in `.seeded.json`, refresh unedited legacy seeds on upgrade, retire default static `order:`, and disclose prompt divergence (ADR-0052, closes #177). (#212)

## [1.3.0] - 2026-11-25

### Features

* **edit:** admit an optional per-call encoding-migration consent on the `edit` payload — `allow_encoding_migration: "refuse" | "utf8" | "utf8bom"` (payload > `allowEncodingMigration` / `DSH_BETTER_EDIT_ALLOW_ENCODING_MIGRATION` > legacy `normalizeToUtf8` > `"refuse"`) — so one file can convert without changing fleet policy and `"utf8bom"` yields the Windows-readable target; byte-faithful ASCII stays silent and the memo records the chosen target (ADR-0052). (#213)

* **edit:** announce an explicit encoding migration on the applied result — one `[MODEL] [W_ENCODING_MIGRATED]` per migrated file, pushed after the write lands, so the abandoned codec and its BOM state are visible where the write happened. (#198)

* **edit:** add an opt-in `spanMode: hint|strict` served-span policy (`DSH_BETTER_EDIT_SPAN_MODE`, default `hint`). `strict` refuses an edit whose leased span replaces an interior line this session never served — before any write, with a rowless `[E_UNSERVED_RANGE]` that counts the replaced span and lists the unserved file lines; default `hint` still accepts and now discloses via a blank diff gutter and one `[W_UNSERVED_INTERIOR]` applied warning, removing the false blanket-refusal promise (ADR-0045, closes #141). (#173)

* **eol:** resolve one effective line ending per write from a four-rung ladder — `DSH_BETTER_EDIT_EOL` > the new `eol` config (`AUTO` | `LF` | `CRLF` | `CR`, default `AUTO`) > the file's dominant terminator (whole-file; ties prefer LF, then CRLF, then CR) > the system ending (`\r\n` on Windows, `\n` elsewhere) — from terminator counts taken once at decode, so a file with no terminator gets the platform one and a forced rung names its own source (ADR-0047). (#175)
* **read:** append a bare `[W_MIXED_EOL]` notice — whole-file counts in CRLF/LF/CR order and the ending the next edit will use — after the rows of a read whose pre-image spells more than one terminator kind, so the mixture is disclosed before the first write collapses it; the notice is chrome, never a served row or an anchor (ADR-0047). (#175)
* **edit:** admit an optional `dry_run` boolean on the `edit` payload — absent or `null` normalizes to `false` and a non-boolean is refused at admission — the contract half of the read-only preview flag (upstream `56047a3`, #145). (#186)
* **edit:** make `dry_run: true` a read-only preview of `edit` — the would-be diff is answered, while no bytes are written, no undo row is appended, and the noop-loop counter stays untouched; nothing derived from the hypothetical result is published — no served rows or leases for that result, no anchor snapshot persisted for it, and the drift scan neither records nor retires — while a refusal's reject-and-serve rows describe the current file and stay recorded; added rows print the blank gutter, context rows keep their real anchors, and the live path is unchanged (upstream `56047a3`, #145). (#186)
* **edit:** lead a `dry_run` answer with a `[DRY RUN]` header and "would be applied"/"would be made" wording, and set `details.dryRun` on the result, so a preview can never be mistaken for a committed edit; metrics keep the applied/noop vocabulary because it names the outcome the bytes would have had (ADR-0049, upstream `56047a3`, #145). (#186)

### Bug Fixes

* **errors:** rewrite `[E_ENCODING_UNWRITABLE]` so its message and remedy name a value a caller can actually send — the per-call `allow_encoding_migration: "utf8" | "utf8bom"` value and the standing `allowEncodingMigration` setting — and drop the bare `normalizeToUtf8: true` phrase that read like a payload key; no shell, command-line or OS token is named (#213)

* **undo:** name the codec a migration edit abandoned when the revert lands — `Restored as UTF-8; the pre-edit <codec> encoding[ and its BOM] is not restored.` — from a verdict taken once at the save seam and carried on the undo pair as additive nullable columns (no version bump), so silence can no longer read as restoration (ADR-0051). (#198)

* **store:** align checksum miss and carry anchors across homogeneous runs (#197)
* **edit:** render `E_BATCH_ABORT` as one verdict line plus one bullet per failing item, stop re-echoing served rows, and state the failure count against the submitted total (#174)

* **edit:** write every edit at one resolved effective EOL and disclose the rewrite with `[MODEL] [W_EOL_REWRITTEN] ... N terminators changed. Undo restores normalized content.` only after the write landed, so a mixed file no longer loses its mixture silently while the bytes it kept are re-spelled at the new ending; a terminator a new line introduces is not counted, and `write`/`str_replace_editor` bytes are unchanged (ADR-0047). (#175)
* **undo:** restore the pre-edit content at the ending the EDIT wrote, compare staleness against that same ending, and say `Restored at <ending>; the pre-edit mixture is not restored.` when the pre-image was mixed — the record gains `effective_ending` + `pre_image_mixed` on both undo halves as additive nullable columns (idempotent ALTER, no version bump), and an old row falls back to `ending` and never claims a mixture (ADR-0047). (#175)
* **edit:** pair duplicate lines in applied and undo diffs by anchor identity instead of Myers text position, so a removed row names the line actually removed and survivors keep their own anchor; the dead single-file `buildChanged` builder is retired, leaving `buildBatchResult` as the one batch projection (#176)

### Documentation

* **readme:** document the encoding-migration consent surface in both READMEs — payload key vs config setting vs legacy spelling, and `"utf8"`/`"utf8bom"` described by the bytes they write — and add the `encoding migration consent` glossary entry (#213)

* **readme:** scope the undo promise to content-at-effective-EOL-as-UTF-8 with the migrated codec+BOM named and the original bytes unrecoverable, and document the encoding surface — refusal, the `normalizeToUtf8` opt-in, `read({ encoding })`, the auto-guess gate, the codec list and the byte-faithful ASCII case — in both READMEs. (#198)
* **glossary:** add the `encoding migration` entry and the applied-tier `W_ENCODING_MIGRATED` entry beside the EOL disclosures. (#198)

* **adr:** record ADR-0047 — EOL normalization, normalized undo and the `eol` config, with the upstream `aa10e61`/ADR-0019 §1–§4 referent and the downstream deviations named. (#175)
* **readme:** replace the "exact line endings" undo promise with the effective-EOL contract, document `eol`/`DSH_BETTER_EDIT_EOL`, and state the `[W_MIXED_EOL]`/`[W_EOL_REWRITTEN]` disclosures in both READMEs and the glossary. (#175)
* **adr:** record ADR-0048 — diff alignment follows anchor identity (#176)
* **edit:** document `dry_run` in the model guidance — when to preview (complex multi-range or high-risk, not routinely), that added rows print a blank gutter and grant no new anchors, and that a preview costs an extra turn — and record ADR-0049 covering admission, execution and the serve rulings. The seeded `<preset>/edit.md` guidance is written once and never re-rendered on upgrade, so an existing install sees the new bullet only after resetting that file to blank. (#186)
* **docs:** name how to choose `spanMode` — `strict` for audit, CI or review sessions where an unreviewed interior must never be replaced, `hint` for interactive work where the model usually knows the span — and state that `eol: AUTO` falls back to the system ending (`\r\n` on Windows, `\n` elsewhere) for a file that spells no terminator, with `eol: LF` advised for cross-platform repositories relying on `.gitattributes`; the seeded `config.yaml` comments carry the same guidance, and both READMEs mirror it. (#203)

### Tests

* **test:** drive `read`/`edit`/`undo_last_edit` over the 11-case encoding matrix — opt-in migration, byte-faithful silence, BOM control, refusal, restart, abort, pre-change row, staleness, multi-item notice and EOL-before-encoding order — pinning on-disk bytes and result text per case. (#198)

* **eol:** drive the public `read`/`edit`/`undo_last_edit` tools over the end-to-end matrix — three mixed majorities, three uniform endings, a zero-terminator file (the `system` rung), and the `env` > `config` > `file` precedence on one mixed fixture — pinning the read notice, post-edit bytes, applied warning, post-undo bytes and undo mixture clause per case. (#175)

* **test:** await the xxhash seam in the three hashing specs added by #197, so a pure spec cannot reach its first digest before the async wasm init settles on a cold runner (#202)

## [1.2.7] - 2026-11-24

### Bug Fixes

* **read:** report an oversized line as a fact — its size, the byte limit, and that the read tool cannot show it — instead of advising a Bash `sed`/`head` command and a path placeholder that a PowerShell-only Windows preset or a remote backend cannot run; anchors, served rows, pagination, and truncation are unchanged, and a regression test pins the absence of `bash`, `sed`, `head -c`, PowerShell, and `<path>` (#162)
* **edit:** record a rejection's echoed current-file rows as a serve (#161)
* **edit:** make changed-buffer batch rejections served-or-absent (#159)
* **test:** close the hash store before temp-dir removal in the encoding fixture (#158)

### Documentation

* **agents:** record the defect-driven targeted port and refresh the freshness gate (#161)
* **adr:** name the retired preview arm in ADR-0043 (#161)
* **readme:** state the served-vs-rowless rejection rule in both READMEs and the glossary (#161)
* **adr:** record ADR-0043 — rejection rows are a fresh read (#161)
* **adr:** sharpen ADR-0042 referent and residual-gap wording (#159)
* **adr:** record ADR-0042 — shifted-buffer rejections are served-or-absent (#159)

### Continuous Integration

* **ci:** add a focused `windows-latest` smoke job so Windows-only filesystem and resource-lifetime regressions fail before release while Linux stays the release gate — the job runs the encoding teardown that carries the #140 `EBUSY` class plus undo, create-guard and hashline read/write/cleanup (ADR-0044). (#160)

## [1.2.6] - 2026-11-21

### Bug Fixes

* **str-replace-editor:** make `create` create-or-fail end to end — the tool now hands the provider `{ kind: "createIfAbsent" }` and the local backend opens the target exclusively, so a competitor's file created inside the stat→write window is never overwritten, and both paths reject with `E_FILE_EXISTS`. (#136)
* **canon:** narrow the canon to trim-only over the frozen 28-code-point whitespace class and bump `CANON_VERSION` to 4, so an external writer's interior whitespace change — inside a string literal too, `"a b"` -> `"ab"` — retires the lease and the edit rejects instead of overwriting those bytes with a success report; re-indents and trailing-whitespace strips still fold, while an interior operator reformat now rejects deliberately (ADR-0040). (#139)
* **anchors:** derive anchors from the line's raw materialized bytes and introduce `ANCHOR_GENERATION = 2`, so a canon-equal sibling no longer shares a derivation base and a canon-unchanged edit serves the line's own anchor instead of a probe spelling; `canon` is now alignment-only, survivor pairing stays canon-keyed so edge-whitespace formatter churn still keeps a held anchor valid, and the undo gate plus an open-time sweep reclaim pre-change anchor-bearing state (ADR-0041; ADR-0002 derivation half and ADR-0017's schema-only boundary amended). (#139)

## [1.2.5] - 2026-11-18

### Bug Fixes

* **noop-guard:** scope the noop-loop counter per `(session, file)` so one session's repeated no-op can no longer reject another session's first submission of the same edit, and delete the dead `runNoopPolicy`/`runNoopPolicySync` copy of the live decision (ADR-0039). (#133)
* **encoding:** give each file one memo identity — the encoding and auto-guess footer memos are keyed by the slash-normalized absolute path, so the dual-key writes and their three-spelling probe ladders are gone (ADR-0038). (#133)
* **install:** claim tools synchronously in `agent/created` turn, isolate per-step failures, and reclaim contested entries on collision (#123) (#131)
* **mutation:** restore the undo row of every file a failed write never wrote, so a multi-item edit's failure no longer leaves `undo_last_edit` reporting `E_UNDO_STALE "modified"` for the tool's own failed write (ADR-0034). (#133)
* **read:** stop a paged read that happens to cover every line from clearing retired anchors, hazard cards and the served canon map — the full-read verdict is FileView's alone, and the lease grant stays unconditional because a shown anchor must remain editable (ADR-0035). (#133)
* **retired-anchors:** append a retirement as an object entry instead of rewriting the column into bare strings, so an existing retired anchor keeps its death position and the incremental hazard sweep can free it again rather than accumulating until a full read (ADR-0036). (#133)

### Code Refactoring

* **hashline:** retire the six `hashline` shims (`alphabet`, `apply`, `hasher`, `parse`, `pure`, `resolve`) with every test importer re-pointed at the owning module and the `parse` barrel edge moved to `anchor-pipeline`; the now-dead `noRestrictedImports` guard and its two disablers go, and the test-only `resolveDisplayPath`/`snapshotIdFor` mutation exports are deleted (ADR-0033 amendment). (#133)
* **dead-code:** retire the duplicate-name shims and the dead FileView sub-graph — `edit-engine`, `preview-controller`, the five `file-view` re-export shims, and the `mutation.ts` deprecated re-export block go, and `SUPPORTED_ENCODINGS` becomes the one encoding roster (ADR-0033). (#133)
* **dead-code:** retire the four `register*Tool` bypasses, the stray `tests/` tree (unique cases ported into `test/`), the duplicate guidance barrel and the `paths.ts → store/index.ts` barrel edge; `pnpm run build` now cleans `lib/` first, so a stale module cannot ride the output. (#133)
* **hashline:** extract the served-evidence verdict into `served-evidence.ts` — one entry point (`verifyServedRange`), one row renderer behind `fmtServedRows`/`fmtRegion`, one `[... N more — …]` frame — and cut both import cycles the mixed seam held: `store-lifecycle` types its store face structurally and `EditMode` moves to a leaf, leaving only `file-view ↔ fs-bridge` (ADR-0037). (#133)
* **hashline:** split the anchor-space-exhaustion test into two named predicates in the error's own module — `isAnchorSpaceExhaustion` types the failure, `isPromotableAnchorSpaceExhaustion` decides whether clearing retired anchors could cure it — so the uncurable line-cap refusal rethrows before the read path touches hazard state; the windowed `served` record stops de-masking duplicate positions, the private `hashline/served` shim retires, and the stale `anchor-pipeline` prose cites re-point at `served-evidence`. (#133)

## [1.2.4] - 2026-11-17

### Tests

* **edit:** pin the applied-vs-rejection notice tier (#115) (#121)

### Bug Fixes

* **edit:** reject an unnamed file at admission instead of guessing it from anchors (#117) (#120)
* **domain-errors:** route `W_NOOP` to `MODEL` so the second identical no-op carries "Resend will reject" to the model that would resend, not a human-only `[USER]` notice — warnings are now guarded by an audience oracle that refuses model-directed text on a `USER` warning (ADR-0014 amendment) (#122)
* **install:** gate the hashline tools on the composed preset's own tool policy — `read` stays unconditional, while `edit`, `str_replace_editor`, `undo_last_edit` and the write hook follow the preset's layer, and self-heal heals exactly the installed set; ADR-0032 records the async scope seam and the fail-open fallback (#110) (#125)
* **edit-undo:** restore the pre-edit anchor strings on undo — the restore reuses the pre-edit assignment, revives it, and retires the superseded post-edit anchors in the same store unit, reversing ADR-0017's named deviation (#111) (#126)
* **encoding:** consume the encoding recorded by `read({ encoding })` in every mutating read, and refuse a write the text seam cannot reproduce byte-faithfully with the typed `E_ENCODING_UNWRITABLE` instead of transcoding silently; ADR-0012 amended (#112) (#127)

## [1.2.3] - 2026-11-16

### Bug Fixes

* **hashline:** stop naming unverified anchors in `E_MALFORMED_ANCHOR` hints — a multi-line paste is refused by shape with the block redacted to `<n>-line block`, and `diagRef`'s `wUp`/`AU6` defaults are gone (#108) (#118)
* **write-hook:** record the `fs/observed` observation on the post-write auto-read, so an `edit` using an auto-read anchor no longer fails the host read-before-write gate with `E_BLIND_REPLACE` / `E_STALE_RANGE` — the emit is unconditional and fail-open, and the serve seam stays emission-free (ADR-0030) (#109) (#119)

## [1.2.2] - 2026-11-15

### Bug Fixes

* **edit-diagnostics:** count and name distinct anchors in a stale/ambiguous rejection instead of repeated bounds, so one anchor submitted as both bounds reports one stale anchor rather than two — port of `pi-better-edit@3b22008` (#107) (#113)
* **read:** merge overlapping windows into their union, so every line requested by overlapping windows renders and is served once per call (#114)

## [1.2.1] - 2026-11-04

### Bug Fixes

* **edit-undo:** derive undo-summary counts from the source line multisets, not the rendered rows, so a collapsed deletion reports the same restored-line count as an expanded one — port of `pi-better-edit@665a05d` (#96) (#103)
* **drift:** key drift-notice episodes on the drifted line's rebased position, so a duplicated anchor no longer silences a distinct line and a lease rotation no longer re-notices one (#98) (#103)
* **mutation:** retire an edit's and an undo's freed anchors after the write, and commit the undo's retirement with its restore transaction — a failed write no longer leaves live anchors marked dead (#98) (#103)
* **drift:** namespace drift-episode keys outside the anchor alphabet, so a stale pre-upgrade hash can never suppress a fresh drift notice; the store reader accepts both grammars (#105)
* **mutation:** keep a landed edit landed when post-write retirement faults — warn and continue instead of throwing for bytes already on disk (#105)
* **edit-undo:** map anchor-space exhaustion on the undo rehash to the typed `E_LARGE_FILE` refusal with promotion retry, mirroring the edit path (#105)

### Code Refactoring

* **errors:** retire the dead `tombstone` range cause and speak one vocabulary for the freed-hash concept — the rename to upstream's name is declined in ADR-0028 (#97) (#103)

### Tests

* **edit:** pin the `{file, edits}` wire shape against third-party shape adapters, and pin duplicate-line occurrence counting in the undo summary (#100) (#103)
* **arch:** pin the install surface (one built entry through `main`/`exports`, the tarball shipping the declared bundle patch, fail-loud `prepare`/`prepublishOnly`) and fault-inject the undo restore transaction so its all-or-nothing claim rests on a test (#101) (#103)

### Documentation

* **absorb:** close the `0925f1a`..`0b1934c` range — all 19 upstream commits carry a disposition (five tickets ported or adapted: #96, #97, #98, #100, #101; three declined: #97's rename half, #100's typebox peer, #101's bundle; #102 confirms the release-ledger defect is absent), and eleven docs/deps/pi-lens/release/merge commits are deliberately not absorbed. No downstream version bump rides the absorb; the cursor moves to `0b1934c` (#102) (#103)
* **release:** confirm upstream's ledger-clearing defect cannot occur here — the gate has no `clear` subcommand and the promotion plugin empties `[Unreleased]` after promoting it (#102) (#103)

## [1.2.0] - 2026-10-29

### Features

* **edit-diff:** formalize single-projection contract with counted span markers (#92)

### Bug Fixes

* **edit-diff:** render ctx-0 middle gaps marker-only with correct skip (#92)
* **edit-diff:** render small middle gaps whole, keep anchors aligned (#92)

### Documentation

* **agents:** replace CONTEXT with GLOSSARY single-context (#86)
* **absorb:** record the upstream v2.3.0 gap-projection range — basis `b92e0ec`..`v2.3.0`, 3 semantic commits ported (`31d67d8` small middle gaps render whole with aligned anchors, `71e0107` single-projection contract with counted span markers, `ab06895` ctx-0 middle gaps marker-only with correct skip); the release commit `0925f1a` is deliberately not ported and no downstream version bump rides the absorb (#92)

## [1.1.0] - 2026-10-22

### Bug Fixes

* **dsh:** follow the session's live working directory instead of the immutable creation header - a `working_directory` change now retargets relative-path resolution and the per-workspace store (the 0.2.1 `workingDirectory` service; the header stays as the pre-0.2.1 fallback) (#83)
* **guidance:** derive each tool section's default order from the harness's canonical slot (`systemPrompt.getSectionOrder` for `TOOL_READ`/`TOOL_EDIT`, with a `1100`/`1300`/`1310` fallback) and seed the shipped `ptc` preset in place of the retired `code` (#83)

### Documentation

* **docs:** state and document dsh `0.2.0+` support in both READMEs, and sync the plugin-authoring skill for `0.2.1-rc.2` - `agent/created`, the 1000-band section orders, the `workingDirectory` seam, the shipped preset ids, and `sandboxPermissionsDescription` (#83)

### Miscellaneous Chores

* **deps:** upgrade the `@deepseek-ai/dsh-*` dev baseline to `0.2.1-rc.2` and `@deepseek-ai/cordis` to `4.0.5` (#83)

## [1.0.0] - 2026-09-27

### Features

* **absorb:** land the upstream v2 line-identity redesign on this branch - seam ports, lease identity, and served-span verification across 177 gated, mutant-proven commits (#81)
* **errors:** address headers to the addressee - `[TO MODEL]`/`[TO USER]` rendering so a cold reader tells addressee from channel; codes, remedies, and the sole composer unchanged (#81)
* **read:** enforce test-tree typechecking in the gate - the test config overrides the inherited base exclude, closing the zero-file coverage hole with 146 loaded test files (#81)

* **served:** a rejected edit now answers with the current rows of exactly the region the submitted anchors name (region-matched serve); the payload never re-binds another region, and re-read stays the recovery
* **store:** v7 content-addressed line identity — lines carry stable ids with lineage, leases key on identity, and materialization/undo resolve through it instead of position

### Bug Fixes

* 对齐 DSH 0.1.6-alpha.2 并修复本地测试
* **edit:** a stale served span no longer heals silently onto a look-alike line — verification is exact-position and fail-closed (`E_STALE_RANGE` / `E_UNSERVED_RANGE`), removing the position-misaligned accept path
* **edit:** a rejected edit records and grants nothing, so the next fresh read cannot turn the rejection into a duplicate anchor
* **store:** the version-flap guard refuses an out-of-order store write instead of letting it clobber the newer version
* **store:** corrupt lineage repairs terminate, and store writes land as atomic snapshot+lineage pairs — no half-written families
* **errors:** the copied-anchor echo is one deny code (`E_SUSPICIOUS_TEXT`) across edit/write with a diagnosis that names the served line; the range family's re-read remedy is now truthful
* **read:** gate the positionless pseudo-previous reuse on the dense served mirror, so interleaved windowed reads no longer reshuffle anchors of a byte-identical file (#62)
* **hashline:** write 0-matched HASH│ content through literally — the bare-prefix guard now rejects only a line-start hash that is a real anchor of the file, and #63 deliberately supersedes #24's 0-matched arm (see ADR-0025) (#63)

### Performance Improvements

* **snapshot-store:** an LRU vacuum bounds snapshot retention — global and per-path budgets with lease/undo pins honored; the deferred state is reported, never resolved by evicting a pin

### Code Refactoring

* **errors:** the domain-error registry is the single source — declaration-only codes with no producer are deleted, and deferred upstream producers are gated per code by a producer oracle
* **served:** the orphaned-serve healing and candidate-span enumeration are gone; lease identity is the span-verification authority

### Documentation

* **docs:** the v2 absorb's decisions are recorded — ADR-0016 through ADR-0025 landed (0025 records #63's deliberate supersession of #24's 0-matched strip arm; 0024's Landing forward-contract section now describes the wired reader), stale code names in older ADRs and the glossary are annotated as historical with their rename chain, the dangling supersession in ADR-0003 is annotated in place, upstream-numbered ADR cites are qualified, and the absorb plan carries the upstream-to-local ADR mapping
* **docs:** the FU follow-up lane (`absorb/follow-upstream`, base `map/absorb-v2` @ `da4a177`) is recorded — a conformance re-audit of the v2 absorb against upstream `b92e0ec81db0bbcf38849e2cacadb0b5ccb635e5`, not a version-range absorb: `00f8c34..b92e0ec` is scaffold/CI-only and stays unabsorbed by design. What the lane ported/corrected, commit by commit: FU-1 `5fb9141` applied-diff removal capping at `DIFF_REMOVED_CAP`; FU-2 `36d9d48` `sessionKeyFor` fails loud without a session (no minted preview key); FU-3 `edc516d` upstream ADR-0024 interior-`null` acceptance on the leased route with the granular `details.cause` headlines; FU-4 `b65d437` (+`7299bfe` ledger re-measure, `554f874` residual-note corrections) the granular rejection codes `E_UNKNOWN_ANCHOR`/`E_FOREIGN_ANCHOR`/`E_TARGET_LOST`/`E_UNVERIFIED_RANGE` behind the lease-first boundary interception; FU-5 `c6fa426` the two `W_SERVED_*` warning producers, emptying `DEFERRED_PRODUCERS`; FU-6 `e79f9e0` multi-window reads and read-path stats consolidation (`2334352`, superseding ADR-0023's decline); FU-7 `a2b211d` batch envelope cause semantics; FU-8 the spec refresh and the full mutate-ledger sweep (53 cells; one moved set re-anchored, T5M14). Cursor moved to `b92e0ec`; the lane's decisions ride on ADR-0014/0019/0022/0023/0025 amendments, each in its own behavior commit

### Continuous Integration

* **ci:** the changelog ledger is curated, not projected — one gate (`scripts/changelog-gate.py`) checks both CI boundaries (PR run and durable `main` run) with the waiver as the only recorded escape; the amending pre-push hook is retired and the local signal is the read-only `check` probe
* **ci:** the release job no longer runs Python — the handoff `clear` step and the now-consumer-less `setup-python` pin are deleted, and release notes come from the curated `[Unreleased]` block through the release-changelog plugin
* **ci:** the PR run reads the `Landing:` declaration — `scripts/changelog-gate.py` validates `--landing` (`squash|merge`) and `changelog-check.yml` forwards the PR-body line; the two deliberate holds live in `.config/scaffold-divergence.txt` as recorded drift, and the typecheck-budget projection is dropped now that its component went opt-in

### Miscellaneous Chores

* **scaffold:** re-project the changelog script and `.gitignore` to the skill's bytes and adopt the `Related issues` footer in the PR template — keeping the `Landing:` declaration and declining the `CODE_AUTHORS` block

## [0.8.2](https://github.com/Rianico/dsh-better-edit/compare/v0.8.1...v0.8.2) (2026-09-14)

### Bug Fixes

* **str-replace:** stamp the sandbox policy on shadow writes ([#72](https://github.com/Rianico/dsh-better-edit/issues/72)) ([1afaa53](https://github.com/Rianico/dsh-better-edit/commit/1afaa53bfd65dbcbebdcffb673a6c3923abc3045))

## [0.8.1](https://github.com/Rianico/dsh-better-edit/compare/v0.8.0...v0.8.1) (2026-09-11)

### Bug Fixes

* **str-replace:** record real fs version so view/read authorizes str_replace/insert ([#70](https://github.com/Rianico/dsh-better-edit/issues/70)) ([06b76ff](https://github.com/Rianico/dsh-better-edit/commit/06b76ffec4c0393f790d2195c06910328b611059))

### Documentation

* add PR template and document PR requirements via git scaffolding ([#68](https://github.com/Rianico/dsh-better-edit/issues/68)) ([b341fbc](https://github.com/Rianico/dsh-better-edit/commit/b341fbc778868496bdee2e49801c5cf3745d1c99))

## [0.8.0](https://github.com/Rianico/dsh-better-edit/compare/v0.7.1...v0.8.0) (2026-09-09)

### Features

* **edit:** accept object-form edits entries ({remove_from, remove_to, replacement_text}), closes [#64](https://github.com/Rianico/dsh-better-edit/issues/64) ([#66](https://github.com/Rianico/dsh-better-edit/issues/66)) ([a14ef4c](https://github.com/Rianico/dsh-better-edit/commit/a14ef4cee1c4d8126f40516624b6811d57041bf8))
* **str-replace:** add governed editor shadow ([#67](https://github.com/Rianico/dsh-better-edit/issues/67)) ([a015629](https://github.com/Rianico/dsh-better-edit/commit/a0156296ce615069f10acf60e3d96c4dc3fa9e14))

### Bug Fixes

* **script:** correct repo inference and headless dispatch for gh-release ([b517646](https://github.com/Rianico/dsh-better-edit/commit/b5176465f8363ff80bb48e96cdfa86e6254f2ebf)), closes [#51](https://github.com/Rianico/dsh-better-edit/issues/51)

### Documentation

* **agents:** sync AGENTS.md — remove tag-first releasing, fix git guide and upstream cursor ([d1088d1](https://github.com/Rianico/dsh-better-edit/commit/d1088d1f43f151f80f204fc5189268a5945066f8))

## [0.7.1](https://github.com/Rianico/dsh-better-edit/compare/v0.7.0...v0.7.1) (2026-09-06)

### Bug Fixes

* **hashline:** retired hazard GC and stable reuse for anchor-space deadlock ([#59](https://github.com/Rianico/dsh-better-edit/issues/59)) ([2487c43](https://github.com/Rianico/dsh-better-edit/commit/2487c43e6d0ec8e5af15b42495bc4f8d7e3ca89a)), closes [#51](https://github.com/Rianico/dsh-better-edit/issues/51) [#51](https://github.com/Rianico/dsh-better-edit/issues/51) [#51](https://github.com/Rianico/dsh-better-edit/issues/51)

### Documentation

* **context:** retired anchor replaces tombstone; add hazard card and epoch glossary ([#58](https://github.com/Rianico/dsh-better-edit/issues/58)) ([287b68e](https://github.com/Rianico/dsh-better-edit/commit/287b68efc97bea940fd881a8ca1e8755b2da311a)), closes [#51](https://github.com/Rianico/dsh-better-edit/issues/51)

## [0.7.0](https://github.com/Rianico/dsh-better-edit/compare/v0.6.3...v0.7.0) (2026-09-06)

### Features

* **session-view:** canon-deficit drift instead of hash rotation (Closes [#46](https://github.com/Rianico/dsh-better-edit/issues/46)) ([#50](https://github.com/Rianico/dsh-better-edit/issues/50)) ([44ba1b3ea3c33759c879363a7e18b4d718edd4d9](https://github.com/Rianico/dsh-better-edit/commit/44ba1b3ea3c33759c879363a7e18b4d718edd4d9)), closes [#68](https://github.com/Rianico/dsh-better-edit/issues/68)
* user/model audience split + glossary error codes ([#49](https://github.com/Rianico/dsh-better-edit/issues/49)) ([1559fc5](https://github.com/Rianico/dsh-better-edit/commit/1559fc5d135d006faa86aa656c166a5e3fa3be08)), closes [#48](https://github.com/Rianico/dsh-better-edit/issues/48) [#45](https://github.com/Rianico/dsh-better-edit/issues/45)

### Bug Fixes

* **edit:** Gemma-4 tool-call bleed hardening + prompt channel wording (Closes [#47](https://github.com/Rianico/dsh-better-edit/issues/47)) ([#52](https://github.com/Rianico/dsh-better-edit/issues/52)) ([55e8d21](https://github.com/Rianico/dsh-better-edit/commit/55e8d21bcc57e87ee674c4d7484da0cd200e2e03)), closes [#55](https://github.com/Rianico/dsh-better-edit/issues/55)
* review follow-ups from 1.6.0 absorb (Closes [#55](https://github.com/Rianico/dsh-better-edit/issues/55)) ([#56](https://github.com/Rianico/dsh-better-edit/issues/56)) ([d6a9cbb](https://github.com/Rianico/dsh-better-edit/commit/d6a9cbb5ae071892dd88aefdaa6b9d875aa091e7))
* **served:** epoch lifecycle belongs to full reads (Closes [#48](https://github.com/Rianico/dsh-better-edit/issues/48)) ([#54](https://github.com/Rianico/dsh-better-edit/issues/54)) ([959f355](https://github.com/Rianico/dsh-better-edit/commit/959f355b0866a6a892dda2a149cc20c6505fc9ad)), closes [#69](https://github.com/Rianico/dsh-better-edit/issues/69)
* **served:** refresh canons on truncated serve records (Closes [#53](https://github.com/Rianico/dsh-better-edit/issues/53)) ([#57](https://github.com/Rianico/dsh-better-edit/issues/57)) ([1f8601c](https://github.com/Rianico/dsh-better-edit/commit/1f8601cc8b3608bc79acb82130abbe37990aef75))

### Documentation

* **absorb:** record v1.6.0 checkpoint 87a17eb after T1-T4 ([8afba98](https://github.com/Rianico/dsh-better-edit/commit/8afba9842628e44a011c266956d8746725295c11))
* migrate CLAUDE.md to AGENTS.md with symlink ([4706b6e](https://github.com/Rianico/dsh-better-edit/commit/4706b6e15f6a0ca627059087e3f05953b7b2ae6e))

## [0.6.3](https://github.com/Rianico/dsh-better-edit/compare/v0.6.2...v0.6.3) (2026-09-05)

### Bug Fixes

* **self-heal:** restore hash-anchored read/edit after external takeover ([#43](https://github.com/Rianico/dsh-better-edit/issues/43)) ([#44](https://github.com/Rianico/dsh-better-edit/issues/44)) ([b53fc75](https://github.com/Rianico/dsh-better-edit/commit/b53fc753bcd71f1950bde61ad81e1b7b94758273))

## [0.6.2](https://github.com/Rianico/dsh-better-edit/compare/v0.6.1...v0.6.2) (2026-09-03)

### Bug Fixes

* **deps:** upgrade dsh dependencies to 0.1.1-rc.2 ([30e6029](https://github.com/Rianico/dsh-better-edit/commit/30e6029888fa517f20c640b7a38523a8a6148ccd))

### Documentation

* **readme:** compact rewrite — pos-free hero, round-trips, tokens ([dc468c5](https://github.com/Rianico/dsh-better-edit/commit/dc468c5ce9799ddf9578d92e715905701b2a95a1))

## [0.6.1](https://github.com/Rianico/dsh-better-edit/compare/v0.6.0...v0.6.1) (2026-09-01)

### Bug Fixes

* **hashline:** prevent freed anchor reuse ([#31](https://github.com/Rianico/dsh-better-edit/issues/31)) ([#42](https://github.com/Rianico/dsh-better-edit/issues/42)) ([19724a4](https://github.com/Rianico/dsh-better-edit/commit/19724a4083afcfc104172d5ce71bb6ab198026b7)), closes [GH#41](https://github.com/Rianico/GH/issues/41)

## [0.6.0](https://github.com/Rianico/dsh-better-edit/compare/v0.5.1...v0.6.0) (2026-08-31)

### Features

* **edit:** render diff card after tool calling ([df7712c](https://github.com/Rianico/dsh-better-edit/commit/df7712cef265dfec424feefb60c19f833d380f9f))
* **hashline:** remove boundaryDups auto-fix (Closes [#38](https://github.com/Rianico/dsh-better-edit/issues/38)) ([54d0bc6](https://github.com/Rianico/dsh-better-edit/commit/54d0bc6c9078fbcffa6f7a531e80e005774156a4))

### Bug Fixes

* **ci:** add neural version check to Verify and Release ([7f85b56](https://github.com/Rianico/dsh-better-edit/commit/7f85b5605e228d19bcde802ce2b10affc90fbde7))

## [0.5.1](https://github.com/Rianico/dsh-better-edit/compare/v0.5.0...v0.5.1) (2026-08-30)

### Bug Fixes

* **encoding:** support non-UTF-8 text files via VS Code model ([#34](https://github.com/Rianico/dsh-better-edit/issues/34)) ([#35](https://github.com/Rianico/dsh-better-edit/issues/35)) ([dd3e553](https://github.com/Rianico/dsh-better-edit/commit/dd3e553a3877e47b08aa2ba6336115e80b5d96f5))
* **lint:** address biome blockers for release ([00b9270](https://github.com/Rianico/dsh-better-edit/commit/00b92704ac4093a627754e698bb1968acdc3d4e8))
* remove unused exitHandlerRegistered ([f6a29f3](https://github.com/Rianico/dsh-better-edit/commit/f6a29f3f1dd694e4bb7c55a98d0eba80bc32a58f))
* **scripts:** map fix to Fixed for Keep a Changelog ([bcd1850](https://github.com/Rianico/dsh-better-edit/commit/bcd18501e280b10d5075108c034de7352ece6922))

# Changelog

All notable changes to the `dsh-better-edit` plugin will be documented in this file.

Entries link to the originating spec issue in [pi-hashline-edit-lsz](https://github.com/Rianico/pi-hashline-edit-lsz) where one exists.

## [0.5.0] - 2026-08-29

### Features

* **edit:** route drift signals to user-facing details (pi-better-edit@6ec52f2)
* scaffold verify→release with biome+coverage 80%

### Bug Fixes

* **ci:** lower coverage threshold to 75 and add SAFETY for hash-store cast
* **tests:** align drift expectations with user-facing routing (6ec52f2)
* **hashline:** add E_EDIT_HASH_ECHO guard for served echo (pi-better-edit@65b8eb1)
* clarify HASH vs content without served
* **edit:** clarify HASH vs HASH│content and downgrade bare prefix warnings (pi-better-edit@a837e9d)
* **fs-write:** log stale-temp and sync failures (pi-better-edit@671c66d)
* **hashline:** heal multi-line staleness and stable anchoring (f94fb88)
* **git:** wire pre-push hook via husky path

## [0.4.1] - 2026-08-27

### Fixed

* Refuse a built-in `write` before dispatch when a candidate line starts with the exact hashline anchor served for the same session, canonical path, and line. This prevents copied `HASH│` preview chains from entering Markdown while leaving the file byte-identical; unrelated hash-like text is not generically stripped (#29).

## [0.4.0] - 2026-08-24

### Added

* Configurable store tenancy with central default (`$DSH_HOME/plugins/dsh-better-edit/runtime/<name>-<hash8>/`), `workspace` legacy opt-in, and custom `/abs` root — yaml at `$DSH_HOME/plugins/dsh-better-edit/config.yaml` (`storeDir` — where the store lives, `autoGitignore` — workspace .gitignore handling, `undo_ttl_s` — undo TTL in seconds (-1 = forever), `storeMaxAgeS` — central janitor max idle age in seconds (default 30 days), `storeMaxTotalBytes` — central janitor max total bytes) + god envs `DSH_BETTER_EDIT_STORE_DIR`/`DSH_BETTER_EDIT_AUTO_GITIGNORE` (`env > yaml > central`) with malformed fallback to central and warnings. DB files are disposable caches — safe to delete, rebuilt on next `read` ([#24](https://github.com/Rianico/dsh-better-edit/issues/24)). Thanks to [@MrWeiCodes](https://github.com/MrWeiCodes) for the proposal and design discussion.
* Readable `runtime/<name>-<hash8>/` with `.wsPath` sidecar for collision proof.

### Changed

* Default store location moved from workspace-co-located to central `runtime/` to eliminate git pollution and zip privacy leakage — `workspace` now requires explicit `storeDir: workspace`.
* Store lifecycle now plugin-owned for central/custom (throttled janitor on `apply` + `agent/session-start` >24h, `mtime>storeMaxAgeS` (default 30 days / 2592000 s, unified to seconds with `undo_ttl_s`) then LRU to `count<100 && sum<500MB`, never deleting live `hash(workspaceCwd)`), `wal_checkpoint(TRUNCATE)` on close/janitor, `undo` TTL `undo_ttl_s` (default 7d, `-1` = forever, seconds), `pruneMissing` batch 64 — workspace mode remains user-owned with row TTL only. DB files are disposable caches — safe to delete, rebuilt on next `read`.

### Fixed

* `.gitignore` pollution warning for `workspace` mode and idempotent `autoGitignore` opt-in (yaml+env `true|false`).

## [0.4.0-rc.1] - 2026-08-24

### Added

* Configurable store tenancy with central default (`$DSH_HOME/plugins/dsh-better-edit/runtime/<name>-<hash8>/`), `workspace` legacy opt-in, and custom `/abs` root — yaml at `$DSH_HOME/plugins/dsh-better-edit/config.yaml` (`storeDir` — where the store lives, `autoGitignore` — workspace .gitignore handling, `undo_ttl_s` — undo TTL in seconds (-1 = forever), `storeMaxAgeS` — central janitor max idle age in seconds (default 30 days), `storeMaxTotalBytes` — central janitor max total bytes) + god envs `DSH_BETTER_EDIT_STORE_DIR`/`DSH_BETTER_EDIT_AUTO_GITIGNORE` (`env > yaml > central`) with malformed fallback to central and warnings. DB files are disposable caches — safe to delete, rebuilt on next `read` ([#24](https://github.com/Rianico/dsh-better-edit/issues/24)). Thanks to [@MrWeiCodes](https://github.com/MrWeiCodes) for the proposal and design discussion.
* Readable `runtime/<name>-<hash8>/` with `.wsPath` sidecar for collision proof.

### Changed

* Default store location moved from workspace-co-located to central `runtime/` to eliminate git pollution and zip privacy leakage — `workspace` now requires explicit `storeDir: workspace`.
* Store lifecycle now plugin-owned for central/custom (throttled janitor on `apply` + `agent/session-start` >24h, `mtime>storeMaxAgeS` (default 30 days / 2592000 s, unified to seconds with `undo_ttl_s`) then LRU to `count<100 && sum<500MB`, never deleting live `hash(workspaceCwd)`), `wal_checkpoint(TRUNCATE)` on close/janitor, `undo` TTL `undo_ttl_s` (default 7d, `-1` = forever, seconds), `pruneMissing` batch 64 — workspace mode remains user-owned with row TTL only. DB files are disposable caches — safe to delete, rebuilt on next `read`.

### Fixed

* `.gitignore` pollution warning for `workspace` mode and idempotent `autoGitignore` opt-in (yaml+env `true|false`).

## [0.3.2] - 2026-08-23

### Fixed

* Preserve a stripped UTF-8 BOM across `ctx.fs`-backed `edit` and `undo_last_edit` writes while retaining the file's original line endings (#23).

## [0.3.1] - 2026-08-21

### Changed

* Deepen `Mutation` owns edit lifecycle (C01, #21): collapse `tool-edit` orchestrator (260→121 lines) into `mutation.ts:execute()` deep seam — one interface owning `applySequence → commit → buildBatchResult → recordServedTruncated` with correct `undoUnavailableMessage`/`restoreUnwrittenUndos` branching; `tool-edit` thin adapter `validate → execute`.

* Heal guidance ghost (C02, #21): remove `batch_edit` seam — `GUIDANCE_SECTIONS` 4→3, `materialize.ts` ghost `batch_edit.md` cleanup (shipped + custom presets, `ENOENT`-tolerant), keep `BATCH_EDIT_*` as `@deprecated` aliases; order gap `132` preserved.

### Fixed

* Dense `servedRows` port `pi-better-edit@7b91958` (post-v1.1.4): `edit-response:buildChanged/buildBatchResult` and `tool-undo` now emit dense `0..n-1` `servedRows` instead of sparse diff rows; `firstChangedLine` fallback to `undoDiffResult` — fixes `E_RANGE_UNVERIFIED` on chained edits.

* Fix `tool-undo` SAFETY cast `canonical as unknown as FsEscalationArgs` + `withWorkspace` indentation (2→4 tabs) and `edit-response` biome fixes (no behavior change).

* Fix `guidance/resolve.ts` double-tab indent left by `batch_edit` removal on `tool:undo_last_edit` entry.

### Added

* Docs: `CLAUDE.md` upstream sync section — last absorbed checkpoint `7b91958` (dense `servedRows`), procedure, checkpoint history, `upstream` remote.

## [0.3.0] - 2026-08-20

### Changed

* **BREAKING** — `edit` now requires `{ path, edits: [[remove_from, remove_to, replacement_text], ...] }` tuple payload (ADR-0003); `batch_edit` removed — single `edit` covers single and batched edits via `edits` arity (ADR-0007). `EDITS_MAX_ITEMS=32`, path nullable (`null` infers from anchors). Old top-level `{remove_from,remove_to,replacement_text}` shape now fails with `[E_BAD_SHAPE]`.
* Whitespace-insensitive anchors (ADR-0002): `canon()` strips all ASCII whitespace `[ \t\r\n]` (`CANON_VERSION=2`, memoized `getCanon`), snapshot cache versioned so pre-upgrade caches invalidate; formatter-only drift (prettier/black) no longer rotates anchors. String-internal whitespace caveat documented.
* Orphaned serve healing & served robustness (ADR-0004): `SessionView.patchServed` eagerly heals stale duplicates, `verifyServedRange` disambiguates candidate spans, truncation on rejection-echo/external-shrink ends the `E_RANGE_UNVERIFIED` self-loop.
* Hashline purity & store seams (ARCH C1-C4): `HashSnapshotIO` injection keeps hashing pure, `recordDiffServes` helper, one `applyOneEdit` composition, `DebouncedPreview` (150ms) extracted, noop-loop folded, per-domain stmt slices.
* Notices & prompts hygiene: Zed-style terse drift/noop/rejection notices (codes unchanged), lean guidelines (dedupe tool descriptions), tool schema descriptions trimmed to one-liners.
* README brooks-lint reorg + CONTEXT glossary merge: hook, shining points, Why Hashline before Tools, benchmark section referencing `pi-better-edit/benchmarks/results/` (same hashline algorithm).

## [0.2.2] - 2026-08-19

### Added

* Guidance reset & restore defaults (issue #17): emptying or deleting an override file — or deleting its whole `<preset>/` directory — restores that section's compiled default guidance and order: the default renders at session-start and the file re-seeds at next boot (shipped presets; a deleted custom-preset override stays absent). A whitespace-only file with no front-matter fence means "I want the default"; any well-formed fence (even keyless, even an empty body) is a deliberate-intent signal and is never reset. Malformed fences now fast-fail instead of degrading to prose: a missing closing `---`, a non-integer `order`, or an unknown key rejects the file — the compiled default renders, a warning names the file and the reason, and the file is left untouched on disk for repair.

## [0.2.1] - 2026-08-18

### Added

* Configurable per-preset tool guidance (issues #7, #8; tickets #9–#13): the four `tool:*` prompt sections resolve from plain-markdown override files keyed by agent preset — `$DSH_HOME/plugins/dsh-better-edit/<preset>/<section>.md` — with an optional `order` front-matter. On first boot the plugin seeds each shipped preset (`standard`, `code`, `minimal`, `cordis`) with its guidance as editable files plus a root README documenting the scheme. Per section the chain is `<preset>/<section>.md` → compiled default; files are read once per agent at session-start, so edits apply to new sessions. Deployments without the `agentPresets` service keep the compiled defaults untouched.
  Default orders sit at 130–133, above the built-in tool-guidance band (100–116 in the shipped
  dsh), so a same-order section merge with unrelated tool guidance cannot occur out of the box; the
  seeded preset files expose that `order` as editable front-matter.
* Default guidance text simplified per the writing-for-agents principles; the `*_GUIDELINES` constants unified on `*_GUIDANCE`.
* Thanks to [@R-LEI2536](https://github.com/R-LEI2536) for requesting configurable per-preset prompts and for the design input that shaped this release (issue [#7](https://github.com/Rianico/dsh-better-edit/issues/7)).

### Changed

* Benchmark extended to a third arm, `@oh-my-pi/hashline`: same corpus, same 12 replacements, two modes (per-edit `seq` with renumbered lines + one-document `batch` fixed to original line numbers). Payloads are built from the package's published grammar and validated before counting (the package is Bun-only, so it cannot run under the Node benchmark). Honest result, reported as such: hashline saves 31% vs `str_replace` on the session (43% on multi-line ranges) and remains the plugin's claim; the compact patch language saves 42% per edit / 53% batched — and this README says so. `npm run benchmark` stays byte-deterministic (verified over repeated runs).
* READMEs (English and 中文) refined along ponytail-style lines: "How It Compares" gains an `@oh-my-pi/hashline` column plus a same-lineage/different-jobs comparison; the Benchmark section documents all three arms, adds an honest "regenerate, don't trust" reproducibility note, and widens the scope-and-honesty block with what the payload numbers do _not_ capture (renumber/tag-chase cost, block ops, Bun-vs-Node, tool-pair vs patcher library).
* `package.json` keywords now include `oh-my-pi` alongside `hashline`.
* Roadmap gains a first-class decision item: close or justify the gap vs `@oh-my-pi/hashline` (payload-lighter by 42%/53% vs 31%, with block ops / registers / `REM`/`MV` / multi-hunk documents / pluggable fs we do not support — against correctness costs: unverified line numbers, renumber-per-edit, best-effort merge on stale tags, model skill floor). A reference record lives at `../oh-my-pi.md` (workspace-level, outside this repo): the token comparison, the correctness asymmetry, the ability-by-ability status, and the decision rationale.

## [0.2.0] - 2026-08-16

### Changed

* Architecture deepening across six refactors (GitHub issues #1–#6), with the model-facing contract unchanged — every `[E_…]` code and message byte-identical, full suite green (615 → 626 tests):
  * Served state (what the model has been shown) now lives in one async module: the doubled sync/async store interface (whose sync half had zero production callers) is gone, and the served-row merge invariant — stale tail / duplicate anchors — is one shared helper with a regression test.
  * `edit` and `batch_edit` run on one edit-sequence engine — apply-one, the multi-edit sequencer, the noop-loop guard, and the persist-undo → write → restore transaction — replacing `batch_edit`'s duplicated 685-line pipeline with a thin orchestrator. Batch apply, atomic batch rejection, and undo revert are now covered by end-to-end tests.
  * The hashline anchor math is a pure module (no store imports); persistence is a thin wrapper over it. The public hashline interface shrank to the consumer call surface.
  * The `read` tool and the write auto-read share one read-and-serve operation; canonical path resolution moved out of the write module into the path helpers.
  * All four tools validate requests through one contract module — field sets and the `[E_BAD_SHAPE]` vocabulary declared once.
  * The hash store exposes domain APIs (snapshots / undo / served) instead of raw prepared statements; corruption handling and cross-table cleanup are owned by the store, and the import graph is acyclic.

## [0.1.9] - 2026-08-15

### Changed

* READMEs (English and 中文): added a concise "Why you need this" opening section — the transcription cost and 46–51% patch-failure rate of `str_replace`, the 31%/43% edit-token savings, verified landing, and the leaner-context benefit (the model's attention stays on the code, not on re-transcribing it) — placed before Quick Start so the demo stays immediately visible. Fixed the stale static version badge.

## [0.1.8] - 2026-08-15

### Added

* This CHANGELOG (Keep-a-Changelog style, following the pi-interactive-shell layout), shipped in the npm tarball.
* Git tag / GitHub release automation: a `postpublish` hook (`scripts/tag-current.mjs`) reads the version from `package.json`, creates an annotated `vX.Y.Z` tag at HEAD and pushes it, so every successful `npm publish` stays in sync with git; a GitHub Actions workflow (`.github/workflows/release.yml`) turns any `v*` tag push into a release with auto-generated notes.
* Backfilled `v0.1.0`–`v0.1.7` git tags and GitHub releases at their version-bump commits.

## [0.1.7] - 2026-08-15

### Added

* `assets/logo.svg` and `assets/banner.svg` (file.ts → read → hashed lines → edit by hash → diff), shipped in the npm tarball.
* READMEs (English and 中文) restyled in a centered, image-led layout: badge row, harness-problem pull-quote, example-driven Quick Start, a hashline-vs-`str_replace`-vs-line-number comparison table, project-structure tree, roadmap, acknowledgments, and a star-history chart.

### Changed

* The published tarball now includes `assets/` alongside `README.md` and `README.zh.md`.

## [0.1.6] - 2026-08-15

### Added

* Chinese README (`README.zh.md`) — a full translation mirroring the English one (pillars, diagrams, benchmark, tools, error codes, lineage).
* Reciprocal language links at the top of both READMEs; `README.zh.md` shipped in the npm tarball.

## [0.1.5] - 2026-08-15

### Added

* Reproducible token-cost benchmark (`benchmark/run.mjs` + frozen 103-line corpus + methodology): hashline vs `str_replace` on the same file with the same 12 replacements — 31% fewer output tokens over the session (43% on multi-line ranges), ~1.4× cheaper on effective cost at the 5× output-token rate. Deterministic: content-addressed self-checking edit script, pinned `js-tiktoken` `cl100k_base` devDependency. Run with `npm run benchmark`.
* README rewritten around the three pillars — token-saving, correctness, and the modern content-addressed edit pattern — with Mermaid diagrams, a `str_replace` comparison table, and an inspiration/lineage section (The Harness Problem, pi-hashline-edit, pi-hashline-edit-pro, pi-hashline-edit-lsz).

## [0.1.4] - 2026-08-15

### Fixed

* `E_RANGE_UNVERIFIED` ("served at N positions") on edits after a shrinking write: the served-state array was upserted by position but never truncated to the file's current line count, so a stale tail kept a surviving line's hash at its OLD position while the current serve held it at its new one. `recordServed`/`recordServes` now take the current line count and truncate before upserting, threaded from every whole-file serve — read, write auto-read, drift rows, and all rejection-echo sites. Regression test covers the 8-line→2-line write case ([Rianico/pi-hashline-edit-lsz#27](https://github.com/Rianico/pi-hashline-edit-lsz/issues/27)).
* The fix is a candidate to upstream into pi-hashline-edit-lsz / upstream, whose `upsertServed` has the same never-truncate behavior (tracked in [Rianico/pi-hashline-edit-lsz#27](https://github.com/Rianico/pi-hashline-edit-lsz/issues/27)).

## [0.1.3] - 2026-08-15

### Fixed

* Sandboxed sessions rejected in-workspace edits while the built-in `write` succeeded: the shadowed mutating tools called `fs.writeText` without the per-call sandbox policy, so a confined backend fell back to the deployment root. Tools now mirror `@deepseek-ai/dsh-tool-fs`'s `FsSandboxController` — resolve the policy with the session cwd as the workspace root, advertise `sandbox_permissions`/`justification`, pass the policy to `fs.writeText`, and map `FS_SANDBOX_DENIED` to the shared `[sandbox: …]` marker.

## [0.1.2] - 2026-08-15

### Changed

* The hash store moved from `$DSH_HOME/plugins/dsh-better-edit` to a per-workspace location: `<workspace>/.dsh_better_edit/hash-store.sqlite`, carried per tool call via an AsyncLocalStorage workspace context (`src/workspace.ts`). Parallel sessions in different workspaces no longer share anchors or undo history. The shared home path remains the fallback for tests/previews.
* Undo history from before 0.1.2 is not migrated to the new layout.

## [0.1.1] - 2026-08-15

### Fixed

* Shadowed tools silently never registering, leaving sessions on the built-ins: per-agent installation failed with `cannot get property "fs" without inject` at `session-start`. The plugin now declares `inject = ['tools', 'systemPrompt', 'fs']` and resolves the host `fs` service from the plugin's own `rootCtx` (the agent fiber chain does not carry the plugin's inject list).

## [0.1.0] - 2026-08-14

### Added

* Initial dsh port of pi-hashline-edit-lsz: hash-anchored `read` / `edit` / `batch_edit` / `undo_last_edit` tools for DeepSeek Harness. Every line gets a unique 3-character content hash; edits target `remove_from`/`remove_to` hashes. The hashline core is ported byte-for-byte; the tool layer is rewritten on dsh's plugin API ([batch_edit spec: Rianico/pi-hashline-edit-lsz#19](https://github.com/Rianico/pi-hashline-edit-lsz/issues/19)).
* Built-in replacement via scope-layered registry shadowing: on `agent/session-start` the tools and the `tool:read`/`tool:edit` prompt sections are registered on the agent's own layer (own-layer-wins), unwinding automatically on disposal; a `tools/post-execute` listener appends the auto-read to built-in `write` results.
* Served-state range verification with reject-and-serve: every line of the resolved range is checked against what the model was shown; stale/never-served/unverified ranges are hard-rejected with the current `HASH│content` rows echoed back (retry needs no `read`). Drift notices report served territory changed outside the edit range ([reject-and-serve spec: Rianico/pi-hashline-edit-lsz#13](https://github.com/Rianico/pi-hashline-edit-lsz/issues/13)).
* Chained edits without re-reading: post-edit diff rows and rejection echoes count as serves, so follow-up edits verify cleanly.
* Error-code contract (`[E_*]` codes, README-documented and test-enforced) including the noop-loop guard ([Rianico/pi-hashline-edit-lsz#18](https://github.com/Rianico/pi-hashline-edit-lsz/issues/18)); `undo_last_edit` surviving restarts; and safe writes preserving permissions, line endings, BOMs, symlinks, and hard links via `ctx.fs`.
* Test suite ported from pi-hashline-edit-lsz (614 tests at release), driving the dsh tool builders directly over a local filesystem bridge.
