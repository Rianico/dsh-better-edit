# ADR-0061 — Foreign text_ref cut as one ordered-commit transaction

Date: 2026-12-03

## Status

accepted (spec #260 E3, lands #263; relates to [ADR-0003](0003-merged-edit-payload-hoisted-path.md) (E1/E2 amendments), [ADR-0019](0019-lease-identity-served-span-resolution.md), [ADR-0034](0034-undo-transaction-restores-unwritten-rows.md), [ADR-0047](0047-eol-normalization-normalized-undo-and-the-eol-config.md), [ADR-0060](0060-undo-entry-is-session-scoped.md); ports-and-adapts upstream `pi-better-edit` archived ADR-0028)

## Context

E2 admitted `text_ref` only as a same-file `"copy"`: a `file` naming another file, and any `"cut"`, refused `E_BAD_PAYLOAD` before any write. E3 admits both arms, so one call now mutates two files: the request's file receives the span bytes at the target anchors, and the named source file retires the span.

The engine writes files per path (temp file plus rename). Two files mean two renames with a real crash window between them, and no filesystem atomicity is claimed anywhere in this design. The honest requirement is three-part: after a crash in the window the next run must converge to a state that lost no content, the model must never be told half a transaction succeeded, and undo must never revert one file of the pair alone.

The referent is upstream's archived `ADR-0028 — Durability and recovery of the correlated multi-file cut transaction` (`docs/.archive_adrs/0028-correlated-multifile-cut-transaction-durability.md` in the `../pi-better-edit` checkout): ordered target-first commit, a durable intent record, repair on a later run, and correlated undo.
This record adopts that shape and adapts its storage to the downstream store (per-member endings, no `raw_pre` column, session-scoped undo). Decisions 1-4 adapt its prose and shape; the storage deviations are Decision 7 and ADR-0060's session scope. Symbols are cited, line numbers are not.

## Decision

1. **Ordered commit — the spine.** The target insert is durably renamed BEFORE the destructive source retirement. A crash in the window then leaves the span bytes present at BOTH files — duplication, which repair and the model can both live with. The inverse ordering would leave the bytes at neither: data loss, unrecoverable by any intent record.
2. **Durable intent record.** Before the first rename, every member's `file_undo` row is saved with a shared `transaction_id`, and one `cut_intent(txn_id, target_path, direction, created_at)` row is written naming the transaction. `direction` is NULL for a forward cut and `"revert"` for an interrupted correlated undo. After the last rename the intent row is deleted, so presence of an intent row marks a half-applied transaction — forward or revert, the record itself says which. Durable here means process-crash durable (WAL with `synchronous = NORMAL`; the renames themselves ride `fsync`): an OS crash may still lose the intent row, and the design accepts that because the failure mode it leaves is duplication, never loss.
3. **Repair on the next live apply, never on preview.** Repair runs on every live `apply`; previews skip repair entirely — a preview writes nothing and both members appear in the preview diff. For each orphaned intent the resolver is idempotent and image-only: it compares canonical images only and never reconstructs a lost mixed pre-image (`pre_image_mixed` names the loss; repair restores at the member's own ending). Every member at POST → the transaction actually landed, drop the intent and keep the undo rows (correlated undo stays available); target at POST with some member at PRE → complete the cut by writing POST to the members still at PRE, never the inverse; target at PRE → restore each member's PRE candidate; the target's undo row gone (a later ordinary edit re-anchored it) → drop the intent and write nothing, because an intent that can no longer act must not accumulate; any member at NEITHER (outside modification, or deleted) → touch nothing and KEEP the intent row, because a repair that guesses would destroy user content that appeared after the crash.
4. **Correlated undo reverts every member or none.** `undo_last_edit` on a file whose undo row carries a `transaction_id` reverts EVERY member of the transaction — never one file alone. A single-file undo of a member while the pair is open refuses with `E_UNDO_TRANSACTION_OPEN`; a revert that is itself interrupted records a revert intent (`direction: "revert"`), and only a defeated completion refuses with the typed `E_UNDO_REVERT_FAILED` naming that member, with the undo rows and the revert intent left intact for the next run's repair.
5. **Validation precedes the first rename.** An unserved or unknown source, a stale source or target, and cross-session anchors refuse with the `error.code` refusal before any write, persisting no undo rows and no intent.
6. **Store v10 → v11, additive — no rebuild.** The `transaction_id` column and the `cut_intent` table land by additive `ALTER`/`CREATE IF NOT EXISTS` on a v10 store; only pre-v10 stores ride the single forward rebuild; no second migration path is kept.
7. **Per-member endings, no `raw_pre`.** The PRE candidate is the canonical serialization (`bom` + ending + content) at each member's own ending (`row.ending`/`originalEnding`); `effective_ending` feeds POST only ([ADR-0047](0047-eol-normalization-normalized-undo-and-the-eol-config.md)). Upstream's `raw_pre` byte capture and its lossy-text admission guard are not ported: the canonical PRE at the member's ending is the image this store already restores, so no second pre-image column is carried.

### Considered options

- **Target-last ordering (rejected).** Retiring the source before the insert lands risks the bytes at neither file after a crash — data loss no intent record can repair.
- **A second byte-image journal beside `file_undo` (rejected).** The undo rows already ARE full pre/post images keyed by the transaction id; a parallel journal adds a consistency surface without shrinking the rename window.
- **Single-file undo of one cut member (rejected).** Reverting the target without the source (or the reverse) manufactures exactly the half-applied state the transaction exists to forbid; the refusal keeps the pair revertible.
- **Upstream's `raw_pre` + lossy-text guard verbatim (rejected).** A raw-bytes column duplicates the canonical images the undo rows already persist, and the guard answers an admission question this tree never asked. Per-member canonical PRE closes the same repair arms.

## Consequences

Easier: a crash between the two renames converges instead of losing bytes; the model is never told a half-applied cut succeeded; and undo cannot split the pair. Harder: `file_undo` carries the correlation key, the store rebuilds to v11, and every repair arm needs a witness (acceptance plus `error.code` refusal coverage for unserved/unknown source, stale source/target, and cross-session anchors).

Residual risk: the window between the pre-rename validation and the renames stays open to an out-of-process writer — the same pre-existing concurrency class the mutation pipeline already documents, now spanning two paths instead of one.

Model-facing change: foreign `text_ref` copy/cut is admitted (E2's refused arm is deleted for these shapes), and the cut answers with sections for BOTH files so the model holds fresh anchors for the file it did not name — MINOR: every E2-shaped call still validates, the migration is one forward copy, and nothing persisted migrates except through it.

## References

- #260 — spec (E3); #263 — this lane.
- Upstream `pi-better-edit` archived ADR-0028 (`docs/.archive_adrs/0028-correlated-multifile-cut-transaction-durability.md`) — the referent, adapted per Decision 7 and the session-scoped undo of [ADR-0060](0060-undo-entry-is-session-scoped.md).
- `src/cut-repair.ts`, `src/hash-store.ts`, `src/mutation.ts`, `src/mutation/engine.ts`, `src/tool-undo.ts`, `src/undo-edit.ts`, `src/domain-errors.ts`, `src/contract.ts`, `src/constants.ts` (`HASH_STORE_VERSION` 10 → 11).
