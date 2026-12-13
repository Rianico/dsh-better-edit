# ADR-0059 — Inline diff/read cards on the Web client via the keyed toolview slot

Date: 2026-11-29

## Status

accepted (spec #245, option B1; lands #246–#249. Relates to ADR-0032 and the host client surface
pinned at `0.2.1-rc.2`.)

## Context

`edit`/`read` results reached the DSH Web chat as generic text. Issue #25 proved that a live-only
`presentResult` presenter regresses on cold history replay: the preset standing key resolves the
built-in schema before any presenter runs, and a presenter is not part of the persisted log. The
host Web client instead selects a view by wire tool name through the keyed `tool.call.toolview`
slot, deriving card props from raw call arguments, result content, failure state, and **persisted
metadata**. Metadata survives replay; presenters do not.

Pinned basis (host `0.2.1-rc.2`): the `DiffBlock`/`ReadBlock` prop tables; chat caps 9 diff / 8
read, primitive default 16; the `256` is the Myers `maxEditLength` edit-budget, not a fold;
theming via host `--dsw-*`/`--shiki-*` tokens, with no bundled theme.

## Decision

- **B1 only.** Compose the host `DiffBlock`/`ReadBlock` atoms through `tool.call.toolview`. No
  `react-diff-view`, no custom diff component, no `presentResult`/`presentCall`.
- **Persisted semantic metadata.** `edit` emits
  `{ diffs:[{path, oldText|null, newText}], presentationMeta:{version:1, kind:"diff"} }`; `read`
  emits `{ label, lines:[{number, text}], totalLines, lang?, presentationMeta:{version:1, kind:"read"} }`.
  Both are projected by `output.presentationMeta` from the canonical value and persisted on
  `tool/result`. `src/presentation-meta.ts` is the one owner of the version and the narrowers.
- **Key ownership.** The key is the wire tool name; a distinct key never renders. The built-in
  `edit`/`read` rows register at the default rank 0. Slot ranks are ascending, the lowest live
  entry renders, and a second registration at the same key + rank throws. Both rows register at
  `-1` (`EDIT_TOOLVIEW_PRIORITY`/`READ_TOOLVIEW_PRIORITY`), so they shadow the built-ins. Cold
  replay re-derives identically from persisted metadata.
- **One scaffold, one row per variant.** One browser entry (`src/client/index.ts`, `inject =
["slots"]`, one `apply`) and one DOM-free seam (`src/client/toolview.ts`) serve every variant;
  adding a key is one `ctx.slots.register` row, not a new component or build. The extension path
  is [the checklist](../toolview-extension-checklist.md).
- **Client platform.** `package.json` declares `dsh.client = { platform: "web", inject:
["@deepseek-ai/dsh-client-ui-primitives"] }` and `exports["./client"] = "./lib/client.js"`.
  `vite.client.config.ts` plus `scripts/build-client.mjs` emit the loader-wrapped
  `window.__ModuleLoader__.load({ id, factory })` bundle, with React and the UI primitives
  externalized to the host; `tsconfig.client.json` gives DOM types to the entry only.
- **Phase and decline rule.** A settled, non-error result narrows its persisted metadata to card
  props and renders the atom; preparing/start, error results, an unknown/future version, a
  malformed shape, or an empty payload fall back to the persisted content text. Narrowing never
  throws and a row is never blanked.

### Why the output schema marks `presentation` required, while persisted fields stay optional

The declared output schema is a **write-time contract** on the canonical value a tool returns now;
the registry validates every new successful call against it, so every new result must carry
`presentation`. Persisted history is **never revalidated against that schema**: a `meta` written by
an older or newer build may omit the field or carry an unknown version. Replay narrows defensively
(`narrowEditPresentation`/`narrowReadPresentation`) and declines any mismatch to the generic row.
The "additive, optional persisted fields" ruling therefore constrains the **reader**, not the
write-time schema; making the write-time field optional would weaken the live contract without
making old records safe.

## Consequences

- `edit`/`read` render inline cards in the Web client, and a cold restart re-renders the same card
  from history alone.
- The bundle is part of the package (`lib/client.js`) and is built by `pnpm run build`; a missing
  bundle fails host activation loudly.
- The built-in rows for `edit`/`read` are replaced for these agents; the fallback chrome for a
  declined result is owned by this plugin.
- New variants are additive: a new key + optional metadata + a result branch + tests, with no new
  scaffold.
- The live-DOM screenshot against a restored `0.2.1-rc.2` web profile is an operator-run follow-up
  (#245 / #25); verified live on 2026-11-30 (#250 — see the amendment below).

## What this deliberately does not do

- It does not add `presentResult`/`presentCall`.
- It does not ship a custom diff renderer, a bundled GitHub theme, or a second build tool.
- It does not register sidebar tabs, `read_image`, or `batch_edit` rows; each is one future row on
  the same scaffold.
- It does not revalidate persisted history against the output schema.
- It does not move the upstream absorption cursor.

## Amendment 2026-11-30 — live verification passes; view markers (#250)

- **Outcome.** B1 is verified live on the pinned host (`0.2.1-rc.2`, profile `tview-245`) with a
  client bundle byte-identical to the `lib/client.js` built from `2de0a36d`: the loader runs in
  `live` mode with an empty pending queue and no console error, and a cold replay of session
  `a602b296-f33c-4773-ba52-a4b3dd345c4a` renders one `div.dsh-better-edit-read` and one
  `div.dsh-better-edit-diff` from persisted metadata alone. The #250 "zero nodes / externals throw"
  report is **refuted**: `require("react")` and
  `require("@deepseek-ai/dsh-client-ui-primitives")` resolve through the host module system (the
  first-party `dsh-client-ui-trajectory` bundle uses the same bare requires), the factory executes,
  `apply` registers both keys at rank `-1`, and the host atoms render. Keys, ranks, the
  phase/decline rule, and the externalized React/primitives decision are unchanged. The durable
  readings behind this bullet — bundle hash, boot proof, the two-level reveal recipe, and the session
  A/B DOM excerpts — live in
  [`docs/evidence/2026-11-30-toolview-live-verification.md`](../evidence/2026-11-30-toolview-live-verification.md).
- **Why the false negative.** Two probe traps, not a registration fault. Tool rows sit behind a
  two-level disclosure that needs both toggles, turn process first: clicking
  `button[data-turn-process]` with `aria-expanded="false"` (labelled "Completed in Ns") clears
  `data-turn-process-hidden` / `hidden="until-found"` on the flow items, and the inner
  `button.O_Ebla_title` activity groups ("Edited files" / "Searched code, ran commands, read files")
  are a required second click — their body stays `hidden="until-found"` until its own group is
  expanded, so turn process alone is not enough. While either level is collapsed the
  card is in the DOM but `checkVisibility()` is `false` (collapsed ancestors also carry
  `content-visibility: hidden; height: 0`) and `elementFromPoint()` hits the assistant markdown.
  And opening a session needs a real click on `div[role=treeitem][data-row-key^="session:"]`;
  a DOM `.click()` on a workspace/tree parent is a silent no-op, and an unopened session yields
  zero `dsh-better-edit` nodes. Both traps are recorded in the checklist's live-verification
  section.
- **View markers (new, additive).** Every rendered root carries
  `data-dsh-better-edit-view="diff" | "read" | "generic"` (`TOOLVIEW_VIEW_ATTRIBUTE` /
  `TOOLVIEW_VIEW_MARKERS` in `src/client/toolview.ts`). `generic` marks a row that mounted without a
  card (a pending phase or a declined result); the attribute's absence proves it never mounted. The
  rationale is verifiability, not styling: class names are unchanged, and the persisted metadata
  contract is unchanged (`src/presentation-meta.ts` remains the version owner).
- **Consequence update.** The earlier operator-run follow-up bullet is satisfied: the live check
  ran on 2026-11-30 (see the checklist's "Live verification (pinned `0.2.1-rc.2`)"), so no
  screenshot claim is outstanding for this lane.

## Amendment 2026-12-03 — composed row, anchored rows, state chips (#279–#282)

B1's atom choice still holds for the row chrome; its "render only `DiffBlock`" reading does not.

- **What still holds.** Metadata is persisted on the canonical value and narrowed defensively on
  replay; the keyed slot and the `-1` shadow ranks are unchanged; `presentationMeta` stays the one
  version owner; `read` still renders the host `ReadBlock`; there is no `presentResult`/`presentCall`,
  no bundled theme, and no second build; the cold-replay decline rule is intact.
- **What changed.** The `edit` row is composed from the host `DisclosureRow` atom (the same atom the
  host's own `ToolRow` wraps) plus `PathLabel` for the path chip. The expanded body renders the
  server's v2 `rows` verbatim (`marker` + 4 anchor chars + `│` + content); it does not diff, hash or
  re-derive anchors in the browser. A single-file row is collapsed by default with a summary line;
  a multi-file call renders one section per file with its own `+N −M`; a dry run adds a `dry run`
  chip, a dashed frame and `would be +N −M`; warnings add a count chip whose title lists the `[W_*]`
  codes; an `[E_*]` refusal draws a typed row (`refused`, the exact code, `nothing written` when the
  tool said so) over the tool's own text.
- **Why `DiffBlock` no longer renders the edit body.** Anchored rows are the point of the card, and
  `DiffBlockProps` accepts only `oldText`/`newText` — it cannot draw the anchor gutter, and it always
  draws its own path header inside the body. Moving the path out into a chip therefore forced the
  move off `DiffBlock`. This is a thin renderer over server-produced rows, not a second diff engine:
  no client-side diffing or hashing, no syntax highlighting, no theme.
- **Accepted limit: no `lang`.** `DiffBlockProps` has no `lang` (only `ReadBlockProps` does), and the
  row renderer deliberately carries no highlighter. Syntax colouring stays host-owned and out of
  scope; a plugin highlighter would reopen B1's "host atoms only" for no model-facing gain.
- **Extern evidence.** `DisclosureRow`, `PathLabel` and `IconEditOutlineRegular` were verified against
  `@deepseek-ai/dsh-client-ui-primitives@0.2.1-rc.2` (tarball sha256
  `576dc4a46ed55db70ae45b4b956e0d886a5700da32aeaed5bafb478f043f59ff`); the type shim carries the
  citation.

## Amendment 2026-12-13 — card surface alignment and the chip off `PathLabel` (#348)

The 2026-12-03 amendment chose `PathLabel` for the path chip. That choice is retired; the row atom,
the keyed slot, the `-1` ranks and the persisted metadata contract are unchanged.

- **Why the chip moves off `PathLabel`.** `PathLabel` hard-wires `title={path}` to the string it
  draws, so folding a leading `..` run for display would fold the native tooltip with it. The chip
  is now a plugin-drawn `directory`/`filename` span pair: the directory ellipsizes, the filename
  never shrinks, and the host `Tooltip` supplies the affordance with the **full** persisted `path`
  as its `label` (`side: "top"`, `portal: true`, `delayMs: 400`, `focusDelayMs: 0`, a `maxWidth`
  cap for very long paths). No `title` attribute remains anywhere on the card. `Tooltip` clones its
  anchor in place, so the header's flex row gains no wrapper; `HoverCard` was rejected because its
  `display: block` root would fight the row's sizing.
- **Cost accepted.** One more primitive is a runtime export of the pinned tarball, and the chip is
  plugin-owned markup rather than a host atom — the shim now declares `TooltipProps` so the type
  surface is explicit. `PathLabel`'s `ResizeObserver` left-fade is not reimplemented; the full path
  stays one hover or focus away.
- **Body geometry returns to the host.** The edit body copies `DiffBlock.module.css`: one
  `overflow-x: auto` grid with `minmax(max-content, 1fr)` columns, `6px 0 20px` body padding,
  `var(--dsw-font-markdown-code-block)`, and per-line `box-sizing: border-box`, `min-height: 1lh`,
  `padding: 0 22px`, `white-space: pre`. A line longer than the card now paints its `+`/`-` tint
  across its own text instead of stopping at the container edge. `DiffBlock` itself still cannot
  draw the anchor gutter, so the body stays a thin renderer over server rows.
- **Header scale.** The collapsed header takes the host `ToolRow` rules: the 13px secondary tier,
  the 2x2 dot (`margin: 0 8px`, `--dsw-alias-label-caption`) between title and chip only, the chip
  as the filling item, and the totals in `--ds-font-family-code` at
  `calc(var(--dsh-content-font-size-secondary, 13px) - 2px)` with `margin-left: 10px`. The bare
  custom-property form inside `calc()` would drop the declaration, so the `var(…)` form is pinned.
- **Compaction is display-only.** The narrowed card carries `path` (full, for the tooltip) and
  `displayPath` (folded, for the chip). `compactDisplayPath` is a pure exported function in the
  DOM-free seam: only a leading run of whole `..` segments folds (`..foo` is an ordinary name), the
  separator that followed the run is kept (`../` → `…/`), and absolute, UNC, drive-relative,
  `~`-prefixed, already-folded and interior-`..` paths are unchanged. The persisted metadata and its
  version owner are untouched. Geometry constants live in `src/client/card-style.ts`, which imports
  only a `CSSProperties` type, so vitest pins them without a DOM.

## References

- #245 — the B1 spec; #246 (metadata), #247 (edit row + scaffold), #248 (read row), #249 (this
  record and the decline matrix).
- #25 — the original rendering gap and the `presentResult` replay regression.
- [Extension checklist](../toolview-extension-checklist.md).
- `src/presentation-meta.ts`, `src/client/toolview.ts`, `src/client/index.ts`,
  `vite.client.config.ts`, `scripts/build-client.mjs`.
- `test/tools/toolview-presentation.test.ts`, `test/tools/toolview-edit-card.test.ts`,
  `test/tools/toolview-read-card.test.ts`, `test/arch/client-bundle.test.ts`,
  `test/arch/toolview-decline-matrix.test.ts`.
- [`docs/dsh-unique-design.md`](../dsh-unique-design.md) §U-17.
