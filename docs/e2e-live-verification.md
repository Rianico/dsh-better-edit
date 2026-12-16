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

## Feature recipes

Prompts, selectors, DOM markers, and pass conditions live in the verification skill:
[.agents/skills/verify-dsh-better-edit/SKILL.md](../.agents/skills/verify-dsh-better-edit/SKILL.md)
and its feature map
[features/README.md](../.agents/skills/verify-dsh-better-edit/features/README.md).
Run its doctor before driving, and store artifacts under
`.tmp/verify-dsh-better-edit/<run-id>/`.

This page remains the rig reference and the record of past live runs.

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
