# Undo last edit

Undo restores the session's last edit for one file at its effective EOL as UTF-8, persists across restarts, and refuses without writing when the file changed since that edit.

## Sub-features

- `undo-single` reverts the last single edit and restores the previous content.
- `undo-batch` reverts all lines from one batched edit with one call.
- `undo-persist` keeps history across a session restart.
- `undo-stale` refuses with `[E_UNDO_STALE]` when the file changed since the edit and keeps the entry.
- `undo-session-scoped` reverts only this session's edit, never a peer session's.

## How to get to it (user POV)

- Ask the agent in a chat session to call `undo_last_edit` on a workspace file.
- Read the reverted content in the chat; the row renders the host `generic` card because `undo_last_edit` has no custom card.

## Driving it with ego-browser

Preconditions: rig up and `doctor: OK` ([SKILL.md](../SKILL.md) steps 1-2); `notes.txt` holds the seed lines `alpha`, `beta`, `gamma`.

Each prompt below starts a fresh session unless noted: run the [Drive](../SKILL.md) snippet with the prompt, reveal the two disclosure levels, and save the [Evidence](../SKILL.md) artifacts under `.tmp/verify-dsh-better-edit/<run-id>/`.

- **Read, edit, read, undo.** Send: `Use the read tool on /tmp/dsh-e2e-live-ws/notes.txt, then use the edit tool to change the word beta to beta-edited. Then read the file again to confirm. Finally call undo_last_edit on that file. Use only read, edit, and undo_last_edit; do not use bash, write, or any other tool.` Pass: anchored rows, a `-…│beta` / `+…│beta-edited` diff, a fresh anchor on the confirming read, an undo result restoring the old anchor, and `notes.txt` byte-identical to the seed afterwards (`cat` and `shasum -a 256`).
- **Batch undo.** In a new session send: `On /tmp/dsh-e2e-live-ws/notes.txt, call read once. Then make ONE edit call with TWO edits in the same batch: change alpha to A1 and beta to B1. Then call undo_last_edit once. Report whether one undo restored both lines, and the final file content. Use only read, edit, and undo_last_edit.` Pass: `2 of 2 edit(s) applied`, one undo restores both lines, `notes.txt` returns to `alpha`, `beta`, `gamma`.
- **Stale undo refusal.** Edit `notes.txt` once in a session, then change the file outside the browser (`printf 'alpha\nbeta\nchanged\n' > /tmp/dsh-e2e-live-ws/notes.txt`). In that same session ask the agent to call `undo_last_edit` on that file. Pass: `[E_UNDO_STALE]` refusal, nothing written, and the changed content remains on disk.
- **Proof.** Save the post-undo file hash (`shasum -a 256`).

## Gotchas

- Undo history is keyed by session and path; a new session cannot undo a previous session's edit.
- An external write after the edit makes the undo stale; the entry is kept and nothing is written. Restart the rig to restore the seed.
- A pre-edit mixture of line endings is not restored byte-for-byte; undo writes one effective EOL and says so.
- `generic` on the undo row is expected; do not report it as a toolview failure.
