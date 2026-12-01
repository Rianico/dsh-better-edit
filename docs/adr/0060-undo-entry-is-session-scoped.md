# ADR-0060 — Undo is session-scoped and content-versioned

Date: 2026-12-01

## Status

accepted (spec #253, lands #254–#258; relates to [ADR-0019](0019-lease-identity-served-span-resolution.md), [ADR-0034](0034-undo-transaction-restores-unwritten-rows.md), [ADR-0047](0047-eol-normalization-normalized-undo-and-the-eol-config.md), [ADR-0051](0051-undo-names-the-abandoned-codec.md), [ADR-0055](0055-served-session-meta-owns-live-state.md), [ADR-0057](0057-session-scoped-per-workspace-store-lifecycle.md); ports upstream `pi-better-edit` ADR-0021)

## Context

`file_undo` held one row per path and the last edit to overwrite it won, whichever session wrote it. Two sessions that edited the same file shared one undo slot: a peer's edit could be reverted by this session's `undo_last_edit`, and a successful revert deleted the row the peer would have used. The tool result named the file and nothing else, so the model could not tell whose edit it reverted.

The model's belief is first-person. It never saw the peer's edit, so when it calls `undo_last_edit` it is asserting "the file still holds the bytes my last edit left; restore the ones before". A path-global row substitutes a different expectation for that assertion. The store's other families are already session-keyed — `served_session_meta` ([ADR-0055](0055-served-session-meta-owns-live-state.md)) and `served_leases` — and sessions share one store handle within a process ([ADR-0057](0057-session-scoped-per-workspace-store-lifecycle.md)). Undo was the remaining path-scoped register.

## Decision

The undo entry is the top — and only — element of this session's undo stack for a path, and exact bytes decide whether it may be popped.

1. **Key the entry by `(session_id, path)`.** One row per session per path, depth 1: an edit replaces it and a successful undo deletes it. The session key comes from the dsh `ToolExecution` (`execSessionKey` → `sessionKeyFor`, the session id) and selects the row; `undo_last_edit` never reads another session's entry.
2. **Gate the pop on exact bytes.** The precondition is that the current raw bytes equal `bom + resultContent` re-encoded at the edit's effective ending ([ADR-0047](0047-eol-normalization-normalized-undo-and-the-eol-config.md)), including the migrated-target arm ([ADR-0051](0051-undo-names-the-abandoned-codec.md)). Pass → restore the pre-image, re-serve the restored rows under the calling session, delete the entry. Fail, or no entry → `[E_UNDO_STALE]` / the no-history refusal, with **nothing written and the entry kept**.
3. **No write hook clears the entry.** Upstream keys its `write` hook and its cut transaction; neither has a carrier here. A peer `edit` or `write` therefore cannot clear this session's entry by writing — the stale gate refuses and keeps it.
4. **A conflict is terminal.** The caller re-reads and issues a new edit; replaying the stored pre-image after observing the peer's change stays unsafe, because the entry is a snapshot to restore, not an inverse edit to re-apply.
5. **Content is the version.** A byte-identical peer write is not a conflict: the model's read-set is content, and aborting on a difference it cannot observe would be a false conflict no re-read resolves.
6. **Undo is a whole-file content CAS, not a rebasable line-intent transaction.** `edit` stores an intent over lines and can transparently rebase it ([ADR-0019](0019-lease-identity-served-span-resolution.md)); the undo entry stores a snapshot, so there is no coordinate to relocate and abort-on-conflict is the only safe resolution.
7. **Ownership follows the session key.** A new session owns nothing until it edits; rows written by an older key persist for that key, so a resumed session still reverts its own entry and no other session can see it.
8. **Legacy rows are unowned.** A `(NULL, path)` row survives the rebuild, is never adopted, and reads as no history for every session; the next edit writes a fresh row. The composite primary key forces a table rebuild, not an `ALTER`, and the migrated-from codec fields ride the copy untouched. `HASH_STORE_VERSION` moves 9 → 10.
9. **Expiry keeps the documented `undo_ttl_s` knob.** Default 604800 s (= `SERVED_TTL_MS`, seven days), `-1` keeps entries forever (README, `docs/specs/issue-24-store-tenancy.md` items 13/42, config schema). Undo rows are pruned on the same store-open janitor pass, before the vacuum. Upstream deletes unconditionally at `now - SERVED_TTL_MS` with no knob.

### Considered options

- **Path-global row plus an owner column.** Rejected: it makes the row attributable but keeps the wrong abstraction, and the tool must still decide whether to warn or refuse a foreign entry. Session keying needs no policy — an entry is either yours or absent.
- **Per-session history of unbounded depth.** Rejected: a pre-image is whole-file text, and depth adds truncation rules for conflicts. Depth 1 satisfies "revert my most recent edit"; depth N is a separate product decision.
- **Rebasing undo like an edit.** Rejected: applying a stale whole-file revert on top of an intervening change is the bug this record closes.
- **Using the store's write sequence as the conflict witness.** Rejected: it aborts on byte-identical writes the model cannot observe, turning a safe undo into an unresolvable refusal.
- **Unconditional `SERVED_TTL_MS` expiry.** Rejected: the knob is documented and shipped, and a user who sets `-1` expects undo history to survive.

## Consequences

Easier: the tool's data matches the model's assertion, so an undo can never revert another session's edit; a peer's write cannot erase this session's entry; and the refusal states a byte fact about the file rather than a guess about its author.

Harder: `file_undo` needs a composite key and a table rebuild; the session key threads through `saveUndo`/`getUndo`/`clearUndo`/`persistUndoAndWrite`; `deleteUndoForPath` survives only as the no-session purge seam; and the existing janitor `undo_ttl_s` predicate now carries acceptance pins (#257).

Residual risk: the byte gate is optimistic. Sessions inside one process are serialized by the per-path mutation queue, but an out-of-process writer can land between the check and the write — the window the mutation pipeline already documents.

Model-facing change: the tool description and guidance move from "the last edit on the file" to "your last edit to a file" — MINOR, description and guidance text only, with no payload change.

## References

- #253 — spec; #254 (nullable `session_id`), #255 (composite key + v10 rebuild), #256 (keep-on-stale + cause-blind wording), #257 (TTL pin), #258 (this record).
- upstream `pi-better-edit` ADR-0021 (`docs/adr/0021-undo-is-session-scoped-and-content-versioned.md`) — the referent.
