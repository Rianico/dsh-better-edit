# Adding a toolview card variant

`edit`/`read` results render as inline diff/read cards in the DSH Web client through the keyed
`tool.call.toolview` slot. The decision record is [ADR-0058](adr/0058-toolview-inline-diff-read-cards.md).
One scaffold serves every variant; adding one is four steps.

## Reuse rule

- One browser entry: `src/client/index.ts` exports `inject = ["slots"]` and one `apply`.
- One DOM-free seam: `src/client/toolview.ts` owns the keys, shadowing ranks, row caps, render-site
  labels, and the pure `meta -> props` models (`editCardModel`/`readCardModel`).
- One registration row per wire tool name. Reuse the host `DiffBlock`/`ReadBlock` atoms; never bundle
  a diff renderer, a theme, or a second build.

## Key ownership

- The key MUST be the wire tool name (`edit`, `read`). A distinct key never renders.
- The built-in row occupies the key at the default rank `0`. Slot ranks are ascending, the LOWEST
  live entry renders, and a second registration at the same key + rank throws. Shadow at a
  numerically lower rank (both cards use `-1`).
- File pointers: `EDIT_TOOLVIEW_PRIORITY` / `READ_TOOLVIEW_PRIORITY` in
  `src/client/toolview.ts`; the `apply` rows in `src/client/index.ts`.
- Cold replay re-derives from persisted metadata identically; never depend on live call state.

## Steps

1. **Register the key.** Add `KEY` / `PRIORITY` / `REGISTRATION` to `src/client/toolview.ts` and
   one `ctx.slots.register(REGISTRATION, View)` row inside the existing `apply`.
2. **Extend the metadata.** Add **optional** fields to the variant's presentation interface in
   `src/presentation-meta.ts`; bump `PRESENTATION_META_VERSION` only for an incompatible shape.
   The write-time output schema may require the field; persisted history is never revalidated
   against it (ADR-0058).
3. **Add the result-kind branch.** Add a pure `<x>CardModel(meta)` in `toolview.ts` that narrows
   through the variant's narrower and returns props or `undefined`, and a component in
   `src/client/index.ts` that renders the host atom for a settled non-error result and falls back
   to the generic/pending row otherwise.
4. **Pin the tests.** Key + rank, chat/details caps, labels, mapping, the decline matrix (future
   version, foreign kind, non-record, throwing getter, empty payload, error result), and the
   bundle shape (`test/arch/client-bundle.test.ts`).

## Decline rule

Persisted metadata is untrusted on replay: narrow defensively, decline to the generic row, never
throw, never blank the row. `test/arch/toolview-decline-matrix.test.ts` is the matrix.

## Build and verification

`pnpm run build` emits one loader-wrapped `lib/client.js` (`window.__ModuleLoader__.load`), with
React and the UI primitives externalized to the host. The live-DOM screenshot against a restored
`0.2.1-rc.2` web profile is an operator-run follow-up (#245 / #25), not a CI gate.
