# Adding a toolview card variant

`edit`/`read` results render as inline diff/read cards in the DSH Web client through the keyed
`tool.call.toolview` slot. The decision record is [ADR-0059](adr/0059-toolview-inline-diff-read-cards.md).
One scaffold serves every variant; adding one is four steps.

## Reuse rule

- One browser entry: `src/client/index.ts` exports `inject = ["slots"]` and one `apply`.
- One DOM-free seam: `src/client/toolview.ts` owns the keys, shadowing ranks, row caps, render-site
  labels, and the pure `meta -> props` models (`editCardModel`/`readCardModel`).
- One registration row per wire tool name. Reuse the host atoms: `DisclosureRow` + `Tooltip` (wrapping
  the plugin-drawn path chip) compose the `edit` row and `ReadBlock` renders `read`. The `edit` body
  renders the server's v2 `rows` verbatim (`marker` + anchor + `│` + content) inside the host
  `DiffBlock` body/line geometry; never bundle a diff algorithm, a highlighter, a theme, or a second
  build.

## Key ownership

- The key MUST be the wire tool name (`edit`, `read`). A distinct key never renders.
- The built-in row occupies the key at the default rank `0`. Slot ranks are ascending, the LOWEST
  live entry renders, and a second registration at the same key + rank throws. Shadow at a
  numerically lower rank (both cards use `-1`).
- File pointers: `EDIT_TOOLVIEW_PRIORITY` / `READ_TOOLVIEW_PRIORITY` in
  `src/client/toolview.ts`; the `apply` rows in `src/client/index.ts`.
- Cold replay re-derives from persisted metadata identically; never depend on live call state.
- Every variant MUST set `data-dsh-better-edit-view` on its root — `diff`, `read`, or `generic`
  (`TOOLVIEW_VIEW_ATTRIBUTE` / `TOOLVIEW_VIEW_MARKERS` in `src/client/toolview.ts`). The marker is
  the only way a live check can tell a row that mounted without a card (a pending phase or a
  declined result) from one that never mounted; class names are not a substitute.

## Steps

1. **Register the key.** Add `KEY` / `PRIORITY` / `REGISTRATION` to `src/client/toolview.ts` and
   one `ctx.slots.register(REGISTRATION, View)` row inside the existing `apply`.
2. **Extend the metadata.** Add **optional** fields to the variant's presentation interface in
   `src/presentation-meta.ts`; bump `PRESENTATION_META_VERSION` only for an incompatible shape.
   The write-time output schema may require the field; persisted history is never revalidated
   against it (ADR-0059).
3. **Add the result-kind branch.** Add a pure `<x>CardModel(meta)` in `toolview.ts` that narrows
   through the variant's narrower and returns props or `undefined`, and a component in
   `src/client/index.ts` that renders the variant's host atom (or, for `edit`, the server's rows)
   for a settled non-error result and falls back to the generic/pending row otherwise. Every branch that renders also sets its variant's marker
   (`data-dsh-better-edit-view="<variant>"`) on the root.
4. **Pin the tests.** Key + rank, chat/details caps, labels, mapping, the decline matrix (future
   version, foreign kind, non-record, throwing getter, empty payload, error result), and the
   bundle shape (`test/arch/client-bundle.test.ts`).

## Decline rule

Persisted metadata is untrusted on replay: narrow defensively, decline to the generic row, never
throw, never blank the row. `test/arch/toolview-decline-matrix.test.ts` is the matrix.

## Build and verification

`pnpm run build` emits one loader-wrapped `lib/client.js` (`window.__ModuleLoader__.load`), with
React and the UI primitives externalized to the host.

### Live verification (pinned `0.2.1-rc.2`)

Verified 2026-11-30 (#250): the operator check #245 / #25 deferred.

- Boot the bundle and confirm `window.__ModuleLoader__.mode === "live"`,
  `pendingQueue.length === 0`, and zero console errors.
- Open the session with a real click on `div[role=treeitem][data-row-key^="session:"]`. A DOM
  `.click()` on a workspace/tree parent is a silent no-op, and an unopened session yields zero
  `dsh-better-edit` nodes — a probe fault, not a rendering failure.
- Expand the two-level disclosure, turn process first: the turn-process toggle
  (`button[data-turn-process]` with `aria-expanded="false"`, labelled "Completed in Ns") clears
  `data-turn-process-hidden` / `hidden="until-found"` on the flow items, then the inner
  `button.O_Ebla_title` activity group ("Searched code, ran commands, read files" / "Edited files")
  is the required second step — its body stays `hidden="until-found"` until that group is
  expanded. While either level is collapsed the card is in the DOM but `checkVisibility()` is
  `false` (collapsed ancestors also carry `content-visibility: hidden; height: 0`) and
  `elementFromPoint()` hits the assistant markdown.
- After a read and an edit, assert exactly one `[data-dsh-better-edit-view="read"]` and one
  `[data-dsh-better-edit-view="diff"]`, both `checkVisibility() === true`; the ReadBlock banner
  (text, title, numbered gutter) plus the "showing N of M" line when truncated, and the DiffBlock
  `+n -n` totals, path header, del/add rows and fold.
- Cold reload re-renders both cards identically from persisted metadata.
- A `[data-dsh-better-edit-view="generic"]` row is a row that mounted without a card (a pending
  phase or a declined result: old record or malformed payload), NOT a registration failure; zero
  nodes mean the view never mounted (stale boot or wrong session).
- A `div.dsh-better-edit-toolview` carrying NO `data-dsh-better-edit-view` attribute is a stale
  (pre-marker) bundle, not a decline: compare
  `shasum -a 256 <profile>/node_modules/dsh-better-edit/lib/client.js` with the hash in
  [`docs/evidence/2026-11-30-toolview-live-verification.md`](evidence/2026-11-30-toolview-live-verification.md)
  (or rebuild and reinstall) before concluding anything. Zero nodes stay ambiguous — never mounted
  (stale boot / wrong session) versus the wrong page.
