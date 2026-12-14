# Live E2E verification

The browser check that proves the **built package** actually mounts in a real `dsh` profile and
that its tools work through the web UI. `pnpm run verify` covers the engine, the contract and the
client bundle in isolation; it cannot catch a cordis row that fails validation, a `dsh plugin add`
that installs nothing, or a toolview that never renders.

Run it after `pnpm run build` and **before every semantic-release dispatch** (see
[`AGENTS.md`](../AGENTS.md#release)). It is operator-run, not a CI job: it needs a dsh model
credential and the `ego-browser` CLI.

## Rig

```sh
scripts/e2e-live.sh up     # build → fresh web profile → plugin add → seed workspace → serve
scripts/e2e-live.sh down   # stop server, remove profile and workspace registry entry
```

`up` prints the tokenized URL and the workspace path; everything it creates is throwaway.
The profile is recreated from the shipped `web` template on every `up`. The workspace registry entry
is the path's real location (`/private/tmp` on macOS), because the harness refuses to attach a
session whose cwd resolves elsewhere; `down` removes both spellings. Env overrides:

| Variable            | Default                       | Meaning                                           |
| ------------------- | ----------------------------- | ------------------------------------------------- |
| `DSH_E2E_PORT`      | `18761`                       | web port                                          |
| `DSH_E2E_PROFILE`   | `dsh-e2e-live`                | throwaway profile name under `$DSH_HOME/profiles` |
| `DSH_E2E_WORKSPACE` | `/tmp/dsh-e2e-live-ws`        | workspace seeded into `storages/workspace.json`   |
| `DSH_E2E_DSH`       | `@deepseek-ai/dsh@0.2.1-rc.2` | host spec                                         |

`up` fails loud when the plugin row does not activate (`did not activate` / `ValidationError` in the
server log) or when no URL appears within 40s.

## Browser checklist

Open the printed URL with ego-browser, choose the seeded workspace, and send each prompt in a new
session. The agent must use only the named tools.

1. **Read → edit → read → undo**

   > Use the read tool on /tmp/dsh-e2e-live-ws/notes.txt, then use the edit tool to change the word
   > beta to beta-edited. Then read the file again to confirm. Finally call undo_last_edit on that
   > file. Use only read, edit, and undo_last_edit; do not use bash, write, or any other tool.

   Pass: anchored rows (`s0JZ│alpha`-style), a `-…│beta` / `+…│beta-edited` diff, a fresh anchor on
   the confirming read, an undo diff restoring the old anchor, and `notes.txt` byte-identical to the
   seed afterwards.

2. **Stale anchor is refused, disk untouched**

   > On …/notes.txt do exactly this: 1) call read. 2) call edit once to change the line containing
   > alpha to ALPHA, using the anchor from the read. 3) call edit a second time on the same file,
   > reusing the FIRST read's anchor for the old alpha line (now stale), replacing it with STALE.
   > Do not retry that second edit. Do not use bash or write. Report the exact error text from the
   > second edit.

   Pass: `[E_STALE_ANCHOR] … Re-read for fresh anchors.`, file still shows `ALPHA`, and the toolview
   renders a typed `refused` row naming the code.

3. **Batch + single undo**

   > On …/notes.txt, call read once. Then make ONE edit call with TWO edits in the same batch:
   > change ALPHA to A1 and beta to B1. Then call undo_last_edit once. Report whether one undo
   > restored both lines, and the final file content.

   Pass: `2 of 2 edit(s) applied`, one undo reverts both, file back to `ALPHA`/`beta`/`gamma`.

4. **Verbatim read + anchor window**

   > On …/notes.txt call read with mode "verbatim" and report the exact output. Then call read with
   > mode "served", copy one row's 4-character anchor, and call read again with windows
   > [{ around_anchor: "<that anchor>", radius: 1 }]. Then call read with windows
   > [{ around_anchor: "0000" }]. Use only read; do not edit.

   Pass: the verbatim output is plain text with no `HASH│` rows; the anchor window returns the
   centred rows with `HASH│` rows; the unknown anchor returns `[Window warning: Anchor '0000' not
found; window omitted]` and the call still succeeds. A verbatim card renders in the toolview.

5. **A long diff line keeps its tint and scrolls**

   > On …/notes.txt, call read once, then use edit to replace the `gamma` line with one line of
   > about 400 characters: `gamma-1` through `gamma-80`, separated by spaces. Do not use bash or
   > write.

   Pass: the `+` row's background spans its whole text instead of stopping at the chat column, and
   the card body scrolls horizontally. In ego-browser, `.dsh-better-edit-diff-body` must report
   `scrollWidth > clientWidth`, and the changed row's `getBoundingClientRect().width` must exceed
   that `clientWidth`.

6. **Invisible code point: the diff carries a caret sub-row**

   > Use the read tool on /tmp/dsh-e2e-live-ws/codepoints.txt. Then call edit once to replace the
   > `beta` + non-breaking-space + `gamma` line with `beta gamma` written with ordinary spaces,
   > using the anchor from the read. Report the exact diff text you received. Use only read and
   > edit; do not use bash or write.

   Pass: the `-` row's adjacent sub-row reads `[col 5: U+00A0 NO-BREAK SPACE removed]` with the
   caret under column 5, and the card draws that line as muted chrome — a
   `.dsh-better-edit-diff-notice` element whose text carries `U+00A0 NO-BREAK SPACE` — not as an
   added or removed content row. The `+` row carries no sub-row, because the written line holds no
   in-scope code point. `codepoints.txt` now holds ordinary spaces and no `[W_*]` chip appears.
   Expand both disclosure levels (turn process, then the step group) before reading the cards. The
   pass conditions are DOM markers, not prose; prompt 6 adds one more: the sub-row lives in that same
   notice chrome.

```js
// ego-browser nodejs
const cards = await page.evaluate(() =>
  [...document.querySelectorAll("[data-dsh-better-edit-view]")].map((el) => ({
    view: el.getAttribute("data-dsh-better-edit-view"),
    visible: el.checkVisibility(),
    text: el.textContent.replace(/\s+/g, " ").slice(0, 160),
  })),
);
```

Expected views per session: `read`, `diff`, `read`, plus a `diff` whose text carries
`refused [E_STALE_ANCHOR]` for prompt 2. `generic` is acceptable only for tools without a custom
card (`undo_last_edit`). Also confirm `--dump-config` lists the `# == dsh-better-edit` layer and the
server log has no `did not activate` warning.

## Latest run — 2026-12-11 (post-#342, note + outline)

- Host `@deepseek-ai/dsh@0.2.1-rc.2`, `scripts/e2e-live.sh up` (fresh `web`-template profile,
  plain `dsh plugin add`, no config row), `DeepSeek-V4.1-Flash` agent. Ran against `main` at
  `158dffed` (PR #342); `up` activated the row with no `did not activate` line and
  `--dump-config` carried `# == dsh-better-edit`.
- New surface: `read` on `sample.ts` with `offset: 14, limit: 5` rendered
  `◤ starts in class Rectangle > method area · span 14-16` above the read block
  (`showing 5 of 26 lines`). The note is chrome: no anchor row and no page header.
- New surface: `read` with `mode: "outline"` rendered one banner,
  `◤ outline · /tmp/dsh-e2e-live-ws/sample.ts · 7 symbols in 26 lines · 5 folded regions`, then
  seven anchored declaration rows (`VERSION`, `Point`, `Rectangle`, `constructor`, `area`, `scale`,
  `createSquare`) with no per-row tick.
- Read → edit → read → undo rendered `read`/`diff`/`read` cards; `notes.txt` was byte-identical
  to the seed afterwards.
- The stale-anchor prompt rendered `Edit refused [E_STALE_ANCHOR]` and left `ALPHA` on disk.
- The batch prompt applied `2 of 2` edits (`+2 −2`) and one undo restored both lines.
- Verbatim rendered plain line-numbered text with no `HASH│` rows and no note; the anchor window
  returned `showing 2 of 3 lines` with anchored rows; the unknown anchor returned
  `[Window warning: Anchor '0000' not found; window omitted]` and still succeeded. The anchor
  window carried no note because `notes.txt` has no blank-line paragraph delimiter, so the
  paragraph provider declines by design.
- DOM markers: `read` for both note reads, `read` for outline, `read`/`diff`/`read` for
  read/edit/undo, a `diff` carrying `refused [E_STALE_ANCHOR]`, and `generic` for undo and the
  warning-only read. `down` removed the profile and workspace.

## Latest run — 2026-12-09 (v1.6.0, post-release)

- Host `@deepseek-ai/dsh@0.2.1-rc.2`, `scripts/e2e-live.sh up` (fresh `web`-template profile,
  plain `dsh plugin add`, no config row), `DeepSeek-V4.1-Flash` agent. Ran post-release against
  the v1.6.0 tree (release workflow 48356406325 already green); `up` activated the row with no
  `did not activate` line and `--dump-config` carried `# == dsh-better-edit`.
- Prompt 1 read `Mlbn│alpha` / `rCyo│beta` / `BwgS│gamma`, edited `rCyo` → `beta-edited`,
  confirmed on re-read, and undo restored `rCyo`; `notes.txt` byte-identical to the seed.
- Prompt 2 edited `Mlbn` → `ALPHA`, then refused the stale `Mlbn` with
  `[E_STALE_ANCHOR] ... Re-read for fresh anchors.` and left `ALPHA` on disk; the toolview
  rendered an `Edit refused [E_STALE_ANCHOR]` row.
- Prompt 3 applied `2 of 2` batched edits (`ALPHA` → `A1`, `beta` → `B1`) and one undo reverted
  both, restoring the original anchors.
- Prompt 4: verbatim read rendered plain line-numbered text with no `HASH│` rows; the anchor
  window returned `=== Lines 1-2 of 3 ===` with `HASH│` rows; the unknown anchor returned
  `[Window warning: Anchor '0000' not found; window omitted]` and still succeeded. DOM:
  `read`/`read`/`read`/`generic` cards for the four reads (the warning-only result takes the
  host default row, like `undo_last_edit`). `down` removed the profile and workspace.
- Prior 2026-12-07 run found v1.5.1 failing to activate without a `config` row
  (`ValidationError: invalid config: expected object, received undefined`, cause `#310`);
  fixed with an object-level default on `Config` plus a standard-schema regression test.

## Limits

One host version, one profile layout, one machine. The prompts depend on the model following tool
instructions; the deterministic contract is the DOM marker plus the on-disk file check.
