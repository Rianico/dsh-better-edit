# ADR-0058 — Anchor model: 4-char, digit-reserved, file-scoped, generation 3

Date: 2026-11-28

## Status

accepted (reverses the `D-09` design choice — 3-char content-only anchors; amends [ADR-0041](0041-anchor-identity-from-raw-bytes.md)'s generation/seed paragraph; relates to [ADR-0002](0002-whitespace-insensitive-anchors.md), [ADR-0017](0017-content-addressed-line-identity.md), [ADR-0054](0054-snapshot-epoch-fence.md))

## Context

The 3-char content-only anchor model carried three defects.

- **Copy stability.** A 3-char base62 fragment sits across BPE boundaries: the same anchor tokenizes as 2–4 tokens depending on surrounding context, so a model copying an anchor copies an unstable token sequence rather than one fixed reference. Upstream `pi-better-edit` measured this and widened its anchors (`docs/.archive_adrs/0030-widen-anchors-to-4-characters-for-tokenizer-stable-references.md`).
- **Capacity coupling.** `62^3 = 238,328` was both the allocator's ceiling (`MAX_HASH_LINES`) and the read path's admission cap (`maxLines: MAX_HASH_LINES` in `src/file-view.ts` and `src/mutation/engine.ts`). Two unrelated facts shared one number, so a capacity change could silently change how large a file `read` admits.
- **Numeric ambiguity.** A 3-char spelling such as `833` is indistinguishable from a line number. A pasted line number addresses a real line and verifies, so the dangerous direction is undetectable: only never serving an all-digit spelling defends it.

`D-09` in the divergence ledger recorded the resulting gap: downstream anchored on 3-char content-only spellings while upstream used 4-char file-scoped anchors.

## Decision

- **Width 4.** `HASH_LEN = 4` in `src/hashline/geometry.ts` is the single owner; `ANCHOR_LEN`, `HASH_SPACE = 62^4 = 14,776,336`, `HASH_CLASS`/`HASH_RE` and every shipped source string that names the width derive from it. `package.json`'s description is the one whitelisted literal, and a typed width anywhere else in `src/`, the manifest or `cordis.patch.yml` fails `test/arch/anchor-width-owner.test.ts`.
- **All-digit reservation through one bitset.** The 10,000 spellings made only of digits (`10^4`, `0000`..`9999`) are reserved in `DIGIT_RESERVED_BITS`, and every allocation path starts from `newOccupancy()` — fresh (`lineHashesPure`), carried-plus-fresh (`lineHashesAligned`) and survivor-mapped (`mapStableHashes`) — so no derivation can hand one out. `USABLE_HASH_SPACE = MAX_HASH_LINES = 62^4 - 10^4 = 14,766,336`. The reservation governs allocation only: there is no resolve-time refusal of a numeric-shaped submitted token, and the existing numeric-anchor note steers the model away from line numbers.
- **File-scoped seed.** The base index is `xxh32(rawLine, xxh32(canonicalAbsolutePath)) % HASH_SPACE` (`anchorSeedForPath` → `lineBaseIndex`). The one persistence seam is `fileAnchorSeed(absolutePath)` in `src/hashline/hash.ts`, which seeds on `canonicalAsync(absolutePath)`. This is a deliberate deviation from upstream, which seeds on bare `resolve(path)`: here a symlink and its target share anchors, and an anchor minted through either path names the same line.
- **Derivation split.** A path-bound caller passes the file's seed. The pathless fallback stays `(xxh32(line) >>> 14) % HASH_SPACE` in `lineBaseIndex` and is documented as the fallback only — direct unit use, or a caller that names no file.
- **Generation 3 with no schema bump.** `ANCHOR_GENERATION` moves 2 → 3. The epoch key shape is unchanged, `${CANON_VERSION}:${ANCHOR_GENERATION}:${checksum}` (`src/snapshot-store/epoch.ts`), so the live prefix is `4:3:` and `HASH_STORE_VERSION` stays 9. The open-time `sweepForeignAnchorGeneration` in `src/hash-store.ts` deletes every foreign-prefix snapshot, its orphaned lineage, its leases, the served mirror wholesale and every undo pin that is not current-epoch, once, under the `anchor_generation` stamp. The shape gates (`HASH_RE`, 4 characters) refuse a 3-char row on every load path.
- **Two caps, one fact each.** Read and edit admission stay `SERVED_MAX_LINES = 200,000` (`limitKind: "lines"`); allocator exhaustion reports `E_LARGE_FILE` with `limitKind: "hash-space"` and `MAX_HASH_LINES`. `SERVED_MAX_LINES < MAX_HASH_LINES` is pinned by `test/core/anchor-geometry.test.ts`.
- **Bounded anchor cache.** `HASH_CACHE_MAX = SERVED_MAX_LINES`; `hashAt` clears the cache when full, so a read of a long file cannot retain one string per index it walks.
- **One test oracle.** `test/support/anchors.ts` derives a file's expected anchors from its canonical absolute path. `test/arch/anchor-oracle-discipline.test.ts` fails an undeclared content-only call at a tool seam; `test/arch/anchor-digit-reservation.test.ts` pins the single occupancy initializer and refutes the digit predicate.
- **Diagnosis ratified.** A cross-file paste is `E_STALE_ANCHOR`: the anchor is not among the target file's derived anchors (`throwUnknownOrForeign` decision comment in `src/hashline/served-evidence.ts`). `E_FOREIGN_ANCHOR` survives only when the anchor resolves in the target file yet is leased to another path — a symlink/target path-key divergence.
- **Probe stride unchanged.** `HASH_PROBE_STRIDE = 62^2 + 62 + 1 = 3,907`, coprime with both `HASH_SPACE` and `USABLE_HASH_SPACE`, so probing covers either space fully.

## Tokenizer evidence and its limits

A 4-char base62 anchor tokenizes as about three tokens in at least 99% of upstream's measured samples, so the copy target stays stable wherever the row sits; a 3-char fragment splits unpredictably with its surrounding context. The framing is raw BPE only: no chat-template or tool-envelope effects were measured, gated model families are unmeasured, and the GPT-2-era effect sizes are modest.

The rationale stands on the published tokenizer-stability literature — TokDrift (Yinxi Li, Yuntian Deng, Pengyu Nie, 2025, arXiv:2510.14972) — and on upstream's measurement, not on a project harness. This repository ships no measurement harness as an artifact of this decision, so the claim is literature- and upstream-backed, not re-measured here.

## Consequences

- Every pre-generation-3 anchor-bearing row is reclaimed at store open: snapshots, lineage, leases, the served mirror and undo pins are deleted, never replayed. Pre-change anchors are never applied to content this build derives differently.
- Anchors are path-dependent. A rename re-serves fresh anchors, and an anchor minted under the old path fails closed with `E_STALE_ANCHOR` — pinned by `test/integration/anchor-seeded-seam.test.ts`.
- A 3-char token is malformed: it is refused as `E_MALFORMED_ANCHOR` with the bare 4-char anchor as the remedy. There is no legacy-width acceptance path.
- `E_FOREIGN_ANCHOR` narrows to a lease-versus-path-key divergence. A paste from another file is a staleness refusal, not a foreign-lease error — pinned by `test/integration/anchor-cross-file.test.ts`.
- Identical bytes in two files derive different anchors, and a symlink shares its target's anchors — pinned by `test/core/anchor-seeding.test.ts`.
- An upgrading install takes the new guidance body through the `.seeded.json` `recorded` hash, never through the frozen fixture ledger: the ledger's no-orphan rule (`test/guidance-seed-history.test.ts`) requires every registered hash to be backed by a fixture, so an outgoing body cannot be registered without touching history.
- The allocatable set per file grows from 238,328 to 14,766,336 spellings, while read admission remains the separate 200,000-line bound.

## What this deliberately does not do

- It does not accept a 3-char anchor or offer a dual width; a 3-char token is malformed.
- It does not bump the schema or `HASH_STORE_VERSION`; the generation lives in cache keys, as [ADR-0041](0041-anchor-identity-from-raw-bytes.md) decided.
- It does not change any setting or config surface (`eol`, encoding, guidance overrides).
- It does not re-measure tokenization or ship a harness.
- It does not move the absorption cursor. #239–#243 are targeted ports outside it.

## References

- #239, #240, #241, #242, #243 — the 4-char anchor lane.
- upstream `pi-better-edit` ADR-0002 (`docs/adr/0002-tokenizer-stable-4-character-anchors-canon-v3.md`), ADR-0013 (`docs/adr/0013-anchor-identity-derives-from-raw-bytes.md`), and archived ADR-0030 (`docs/.archive_adrs/0030-widen-anchors-to-4-characters-for-tokenizer-stable-references.md`) — the 4-char, digit-reserved, file-scoped model and its tokenizer evidence.
- [ADR-0002](0002-whitespace-insensitive-anchors.md) — the canon and the whitespace tolerance this model keeps.
- [ADR-0017](0017-content-addressed-line-identity.md) — the snapshot/lineage/lease families the sweep reclaims.
- [ADR-0040](0040-canon-v4-trim-only.md) — canon v4, the alignment-only digest.
- [ADR-0041](0041-anchor-identity-from-raw-bytes.md) — raw-byte identity and the generation axis this record amends.
- [ADR-0054](0054-snapshot-epoch-fence.md) — the epoch fence the new generation rides.
- `test/arch/anchor-width-owner.test.ts`, `test/arch/anchor-digit-reservation.test.ts`, `test/arch/anchor-oracle-discipline.test.ts` — the width owner, the reservation initializer and the single oracle.
- `test/core/anchor-generation3.test.ts`, `test/core/anchor-geometry.test.ts`, `test/core/anchor-seeding.test.ts`, `test/core/anchor-reservation.test.ts`, `test/core/anchor-space-core.test.ts`, `test/core/anchor-cache-bound.test.ts`, `test/core/anchor-raw-identity.test.ts`, `test/integration/anchor-seeded-seam.test.ts`, `test/integration/anchor-cross-file.test.ts` — the epoch, geometry, seeding, reservation, space, cache, identity and tool-seam cells.
- [README §How Anchors Work](../../README.md#how-anchors-work) and [GLOSSARY](../../GLOSSARY.md) — the user-facing model; [divergence ledger](../divergence-from-upstream.md) — the `D-09` row naming the 3-char content-only model this record supersedes.
