# Edit by anchors, refusals, batch

Edit applies a replacement selected by served anchors, returns fresh anchors in a diff card, and refuses stale or unsupported requests without touching the file.

## Sub-features

- `edit-single` applies one anchored replacement and returns a diff with fresh anchors.
- `edit-stale` refuses a reused stale anchor with `[E_STALE_ANCHOR]` and leaves the file untouched.
- `edit-batch` applies multiple edits in one call atomically.
- `edit-long` keeps the added/removed tint and scrolls a long diff line horizontally.
- `edit-invisible` discloses an invisible code point as a caret sub-row.
- `edit-dry-run` previews the diff without writing and labels the card `dry run`.

## How to get to it (user POV)

- Ask the agent in a chat session to call the `edit` tool on a workspace file.
- Inspect the anchored diff rows in the chat and the `diff` card in the toolview.

## Driving it with ego-browser

Preconditions: rig up and `doctor: OK` ([SKILL.md](../SKILL.md) steps 1-2); `notes.txt` and `codepoints.txt` hold the seeds listed there.

Each prompt below starts a fresh session unless noted: run the [Drive](../SKILL.md) snippet with the prompt, reveal the two disclosure levels, and save the [Evidence](../SKILL.md) artifacts under `.tmp/verify-dsh-better-edit/<run-id>/`.

- **Single edit diff.** Send: `Use the read tool on /tmp/dsh-e2e-live-ws/notes.txt, then use the edit tool to change the word beta to beta-edited. Then read the file again to confirm. Use only read and edit; do not use bash, write, or any other tool.` Pass: a `-…│beta` / `+…│beta-edited` diff with a fresh anchor on the confirming read, `notes.txt` now contains `beta-edited`, and the card sequence carries `[data-dsh-better-edit-view="diff"]`.
- **Stale anchor refusal.** In a new session send: `On /tmp/dsh-e2e-live-ws/notes.txt do exactly this: 1) call read. 2) call edit once to change the line containing alpha to ALPHA, using the anchor from the read. 3) call edit a second time on the same file, reusing the FIRST read's anchor for the old alpha line (now stale), replacing it with STALE. Do not retry that second edit. Do not use bash or write. Report the exact error text from the second edit.` Pass: the response contains `[E_STALE_ANCHOR]` and `Re-read for fresh anchors.`, `notes.txt` still shows `ALPHA`, and a `diff` card carries `refused [E_STALE_ANCHOR]` (`dsh-better-edit-refused`).
- **Batch atomic.** In a new session send: `On /tmp/dsh-e2e-live-ws/notes.txt, call read once. Then make ONE edit call with TWO edits in the same batch: change alpha to A1 and beta to B1. Report whether both applied and the final file content. Use only read and edit.` Pass: `2 of 2 edit(s) applied`, the diff shows `+2 −2`, and `notes.txt` contains `A1` and `B1`.
- **Long line.** Send: `On /tmp/dsh-e2e-live-ws/notes.txt, call read once, then use edit to replace the gamma line with one line of about 400 characters: gamma-1 through gamma-80, separated by spaces. Do not use bash or write.` Pass: the expanded card's `.dsh-better-edit-diff-body` reports `scrollWidth > clientWidth`, and the changed row's `getBoundingClientRect().width` exceeds that `clientWidth`.
- **Invisible code point.** On a seeded `codepoints.txt` send: `Use the read tool on /tmp/dsh-e2e-live-ws/codepoints.txt. Then call edit once to replace the beta + non-breaking-space + gamma line with beta gamma written with ordinary spaces, using the anchor from the read. Report the exact diff text you received. Use only read and edit.` Pass: the `-` row's sub-row reads `[col 5: U+00A0 NO-BREAK SPACE removed]` with the caret under column 5, rendered inside `.dsh-better-edit-diff-notice`; `codepoints.txt` now holds ordinary spaces.
- **Dry run.** Ask for `edit` with `dry_run: true` on `notes.txt`. Pass: the card shows a `dry run` chip and `would be +N −M`, while the on-disk file is unchanged.
- **Proof.** After mutations, restart the rig (`scripts/e2e-live.sh down` then `up`) to restore the seeded files.

## Gotchas

- The stale-refusal prompt depends on reusing the first read's anchor; if the model re-reads first, the refusal does not fire. Keep the prompt literal.
- `notes.txt` is mutated by these prompts; `scripts/e2e-live.sh down && scripts/e2e-live.sh up` recreates the seed.
