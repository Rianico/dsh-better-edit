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

Expand both disclosure levels (turn process, then the step group) before reading the cards. The
pass conditions are DOM markers, not prose:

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

## Latest run — 2026-12-07

- Host `@deepseek-ai/dsh@0.2.1-rc.2`, `scripts/e2e-live.sh up` (fresh `web`-template profile,
  plain `dsh plugin add`, no config row), `DeepSeek-V4.1-Flash` agent.
- **Found:** v1.5.1 did not activate on a plain `dsh plugin add` (or any profile whose patch row has
  no `config`): `ValidationError: invalid config: expected object, received undefined`. Cause:
  `#310` exported a zod `Config`, and cordis validates a bundle `insert` row with `undefined`.
  Confirmed in the published artifact (`dsh-better-edit@1.5.1/lib/tool-policy.js`).
- **Fixed:** object-level default on `Config` plus a standard-schema regression test.
- **Post-fix run:** `up` activated the row with no `did not activate` line and `--dump-config`
  carried `# == dsh-better-edit`. Prompt 1 read `Mlbn│alpha` / `rCyo│beta` / `BwgS│gamma`, edited
  `rCyo` → `P7z3│beta-edited`, confirmed on re-read, and undo restored `rCyo`. Prompt 2 refused the
  stale `Mlbn` with `[E_STALE_ANCHOR]` and left `ALPHA` on disk. Prompt 3 applied `2 of 2` edits and
  one undo reverted both. DOM: 6 visible `read`/`diff` cards plus one `diff` reading
  `refused [E_STALE_ANCHOR]`, zero `.dsh-better-edit-toolview` fallbacks (the `undo_last_edit` row
  is the host's default row), no console errors. `pnpm run verify` green.

## Limits

One host version, one profile layout, one machine. The prompts depend on the model following tool
instructions; the deterministic contract is the DOM marker plus the on-disk file check.
