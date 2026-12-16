# Toolview cards

The web client replaces `read` and `edit` results with inline cards through the keyed `tool.call.toolview` slot, marking each card with `data-dsh-better-edit-view`.

## Sub-features

- `toolview-markers` sets `read`, `diff`, or `generic` on every mounted card.
- `toolview-read` renders the host ReadBlock with the file banner and numbered gutter.
- `toolview-diff` renders the anchored diff rows and `+N −M` totals.
- `toolview-refused` renders a `diff` card with a `refused [E_*]` row for a refused edit.
- `toolview-replay` re-renders identically from persisted result metadata after a page reload.

## How to get to it (user POV)

- Read or edit a workspace file in a chat session and inspect the card inline in the conversation.
- Reload the page or reopen the session to see the same card replayed from history.

## Driving it with ego-browser

Preconditions: rig up and `doctor: OK` ([SKILL.md](../SKILL.md) steps 1-2); the built client bundle matches the profile's installed copy (`doctor.sh` checks the hash when the installed copy exists).

Run each prompt with the [Drive](../SKILL.md) snippet, reveal both disclosure levels, and save the [Evidence](../SKILL.md) artifacts under `.tmp/verify-dsh-better-edit/<run-id>/`.

- **Boot proof.** After `page.goto(url)`, evaluate `({ mode: window.__ModuleLoader__?.mode, pending: window.__ModuleLoader__?.pendingQueue?.length })`. Pass: `mode === "live"` and `pending === 0`.
- **Markers.** Run a read and an edit in one session, reveal the cards, and evaluate `[data-dsh-better-edit-view]`. Pass: one visible `read` card and one visible `diff` card (`checkVisibility() === true`); the read card banner titles `/tmp/dsh-e2e-live-ws/notes.txt`; the diff card shows `+1 −1` for a single-line edit.
- **Refused card.** Use the stale-anchor prompt from [edit.md](./edit.md). Pass: a visible `diff` card contains `refused [E_STALE_ANCHOR]` and has class `dsh-better-edit-refused`.
- **Generic row.** Run `undo_last_edit` from [undo.md](./undo.md). Pass: the row is a visible `[data-dsh-better-edit-view="generic"]` card; `generic` is the expected host default for tools without a custom card.
- **Cold replay.** Reload `page.reload()`, wait for load, open the same session by clicking its `div[role=treeitem][data-row-key="session:<id>"]` row, and repeat the two-level reveal. Pass: the same `read`/`diff`/`refused` markers and totals reappear from persisted metadata.
- **Proof.** Save `dom-markers.json`, `snapshot.txt`, screenshots of the expanded cards, and the `window.__ModuleLoader__` reading.

## Gotchas

- A DOM `.click()` on a workspace or tree parent is a silent no-op; use a real `page.click()` and open the session by its `data-row-key="session:<id>"` row.
- Zero `[data-dsh-better-edit-view]` nodes mean the card never mounted or the wrong session is open; a `generic` marker is a mounted row that declined or has no custom card. A `div.dsh-better-edit-toolview` with no marker is a stale pre-marker bundle.
- Class names are not proof of a live mount; use the marker attribute.
