# Live verification — inline diff/read cards on the pinned host (2026-11-30)

Durable record of the operator-run live check that refutes the #250 "zero nodes / externals throw"
report, and the evidence behind the 2026-11-30 amendment in
[ADR-0058](../adr/0058-toolview-inline-diff-read-cards.md). Every reading below was captured on
2026-11-30; the one section marked as design is not a capture.

## Environment

- Host: `@deepseek-ai/dsh` `0.2.1-rc.2` (the pinned basis).
- Profile: throwaway `tview-245`, web rig on port `18745`.
- Probe date: 2026-11-30.
- Bundle under test: this package's built `lib/client.js` (`lib/` is gitignored; `pnpm run build`
  reproduces it).

## Bundle under test

- `sha256(lib/client.js)` = `7a3ffbf127c0c29724d19f0cb7ac02f350c4973664feda5331ccda76aa63048f`,
  9342 bytes.
- Deterministic: two consecutive `pnpm run build` runs produced that same hash, and the profile's
  installed copy (`~/.dsh/profiles/tview-245/node_modules/dsh-better-edit/lib/client.js`) matched it
  (`shasum -a 256` equal) before the probe.
- `grep -c 'data-dsh-better-edit-view' lib/client.js` → `1`: one hoisted literal; the computed key
  is written once per branch, and the arch test pins 3.

Reproduction command pair (the second must print the hash above):

```sh
pnpm run build && shasum -a 256 lib/client.js
shasum -a 256 ~/.dsh/profiles/tview-245/node_modules/dsh-better-edit/lib/client.js
```

## Boot proof

Fresh page load, no cached SPA state:

- `window.__ModuleLoader__.mode === "live"`, `window.__ModuleLoader__.pendingQueue.length === 0`.
- Console messages and `pageerror`s observed during load and session switching: **0**.
- The tab title changed to the opened session's title, proving the SPA mounted.

## Reveal recipe (the crux of the false negative)

1. Sidebar workspace rows are `div[role=treeitem][data-row-key^="workspace:"]`; click one ONLY when
   `aria-expanded="false"` (re-clicking an expanded row collapses it and hides every session row).
2. Open a session with a real click on `div[role=treeitem][data-row-key="session:<id>"]`.
3. Tool rows live inside a two-level disclosure. Expand BOTH levels, turn process first:
   `button[data-turn-process][aria-expanded="false"]` (label "Completed in Ns") and then
   `button.O_Ebla_title[aria-expanded="false"]` (labels "Searched code, ran commands, read files" /
   "Edited files"). While either level is collapsed the card IS in the DOM but an ancestor carries
   `hidden="until-found"` with `content-visibility: hidden; height: 0`, so `checkVisibility()` is
   `false` and `elementFromPoint()` hits the assistant markdown instead.

## Session A — cold replay, no live turn in this page

Session `a602b296-f33c-4773-ba52-a4b3dd345c4a` (the session named in #250). After the reveal:

- `[data-dsh-better-edit-view]` → `["read", "diff"]`
- `checkVisibility()` → `[true, true]`
- Read banner title `tview-demo.txt`; diff totals `+1 -1`.

Excerpts, verbatim (the attribute is on the root of each card; classes unchanged from the pre-marker
bundle):

```text
<div class="dsh-better-edit-read" data-dsh-better-edit-view="read"><div class="_card_1pq26_1 _block_1ay0u_21" data-read="" data-code-wrap="false" style="--dsl-read-gutter: 3ch;"><div class="_header_1pq26_10" data-code-block-banner="true">…
<div class="dsh-better-edit-diff" data-dsh-better-edit-view="diff"><div class="dsh-better-edit-diff-totals">+1 -1</div><div class="_card_1pq26_1 _block_17vb8_1" data-diff="" data-code-wrap="false">…
```

## Session B — fresh live turn in the same profile

Session `2b881099-27c6-4974-8a38-5f53c6391161`, prompt: "Call the read tool on tview-demo.txt and
then call read on a file named definitely-missing-xyz.txt." After the reveal:

- `[data-dsh-better-edit-view]` → `["read", "generic"]`
- `checkVisibility()` → `[true, true]`

The generic row carries the failure text — an errored result declines to the generic path:

```text
<div class="dsh-better-edit-toolview" data-dsh-better-edit-view="generic"><pre>Error: [TO MODEL] [E_NOT_FOUND] File not found: /Users/zhengxk/development/ai/dsh-better-edit/definitely-missing-xyz.txt. Check the "file" value …
```

## Design note — records written before `presentationMeta`

Design, not a capture: a persisted record written before `presentationMeta` existed declines to
`generic`. The September session in the same profile rendered 23 `.dsh-better-edit-toolview` rows on
the pre-marker bundle, which is the same decline path.

## Non-durable attachments

Operator-local screenshots, deliberately not committed:

- `/tmp/tview250/final-read-visible.png`
- `/tmp/tview250/final-diff-visible.png`
- `/tmp/tview250/markers-read.png`
- `/tmp/tview250/markers-diff.png`
- `/tmp/tview250/evidence-a602-visible.png`
- `/tmp/tview250/evidence-generic-visible.png`

## Limits and falsifier

- Scope: one host version (`0.2.1-rc.2`), one profile (`tview-245`), one machine, one date
  (2026-11-30).
- The hash pins the built artifact, not the server's in-memory module registry.
- Falsifier: if any of `["read", "diff"]` were absent, `checkVisibility()` false after the two-level
  reveal, or `mode !== "live"`, the registration claim fails.
