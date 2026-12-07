# Merged edit payload with hoisted path

Date: 2026-08-20 (adapted for dsh-better-edit from pi-better-edit)

## Status

accepted (adapted for dsh-better-edit — same hashline algorithm; tool layer is dsh plugin API); supersedes [ADR-0006](0006-compact-json-edit-payload.md) — **that link is a verbatim carry from upstream and does not resolve in this tree; the number now points at an unrelated local ADR. Kept as a historical record, not repointed; see the Amendment**

## Context

The ADR-0006 tuple payload broke `edit` in two ways: `parameters` as a bare array was rejected by OpenAI-compatible transports ("schema must be of type object"), and the object-wrapped `{ "edit": [...] }` shape dropped top-level `path`, which crashed `tool_call` hooks such as pi-permission-lsz that read `event.input.path` on the `edit` tool (`path.isAbsolute(undefined)` → `ERR_INVALID_ARG_TYPE`). Google's Gemini API also requires `items` to be a single schema object, not a tuple array. We needed an object-root schema that keeps tuple token savings and restores the top-level `path` contract.

## Decision

We decided the `edit` tool is the only mutation tool, carrying one uniform payload — `{ "path": ..., "edits": [[remove_from, remove_to, replacement_text], ...] }` — and `batch_edit` is removed. Hoisting `path` to the payload root keeps the tuple token savings (no repeated path or keys), keeps an object-root schema, and restores the implicit contract that a tool named `edit` carries its target path at the top level.

### Considered Options

- **Bare tuple `parameters`** (ADR-0006's first cut): rejected by OpenAI-compatible transports — `type: "array"` root is not a valid function-tool schema.
- **Object-wrapped tuple `{ "edit": [...] }`**: provider-valid, but removes top-level `path`; any `tool_call` hook on `edit` that reads `event.input.path` (pi-permission-lsz) crashes with a Node path `TypeError`. Also rejected by Google's Gemini API, which requires `items` to be a single schema object, not a tuple array.
- **Per-item object items `{ "edits": [{ remove_from, remove_to, replacement_text }] }`**: Gemini-safe but ~13% more tokens on the pinned 12-edit corpus (609 → 702 envelope tokens); deferred until provider-agnostic support is actually required.
- **Keep both `edit` and `batch_edit`**: rejected — fewer tools in context and one uniform contract was the goal (Q3), and two tools with two payload shapes duplicated every prompt, renderer, and handler branch.

## Consequences

- Single-file batches only: one top-level `path` per call; cross-file `batch_edit` items are dropped (two `edit` calls suffice).
- Arity is expressed by `edits.length`; a length-1 array is the single-edit case. Guidance still prefers one edit per call but permits batched edits to the same file.
- Atomicity is per-call: preflight all items, apply, roll back on failure — unchanged from `batch_edit`.
- The nested tuple `items` arrays remain incompatible with Gemini's API; provider-agnostic support (object items) is a known, deferred follow-up.
- Any `tool_call` hook that assumes `edit` input carries top-level `path` keeps working; hooks must still tolerate `null` paths (anchor inference) — pi-permission-lsz is patched to fall through when `path` is not a string.

## Amendment (2026-09-26) — every `ADR-0006` in this file is upstream's, and was never ported

`:7`, `:11` and `:19` all mean `pi-better-edit`'s `0006-compact-json-edit-payload.md`. The link at `:7` is kept as a historical record and is **not** repointed; the prose at `:11`/`:19` is left as written. ADRs are write-once.

- **The link is a verbatim carry.** This ADR adapts `pi-better-edit`'s `docs/adr/0007-merged-edit-payload-hoisted-path.md`: the two `:1` titles are byte-identical (`# Merged edit payload with hoisted path`), and upstream's `:7` reads `accepted; supersedes [ADR-0006](0006-compact-json-edit-payload.md)` — the same supersession tail this file carries. The adaptation clause was inserted into the Status line; the target came across unchanged, so it still names upstream's sequence.
- **The target exists upstream, not here.** At `pi-better-edit@00f8c34`, `git ls-tree --name-only 00f8c34 docs/adr/` lists both `0006-compact-json-edit-payload.md` and `0007-merged-edit-payload-hoisted-path.md`. Upstream `0006`'s title is `# Compact JSON edit payload` (Status `accepted`), added by `5c948dd` (2026-08-17). The two commits that ever added a `docs/adr/*compact-json*` file anywhere in this repository — `5c948dd`, and `b60ad00` which added `0007-compact-json-edit-payload.md` — are **both non-ancestors of HEAD** (`git merge-base --is-ancestor <sha> HEAD` fails for each; `5c948dd` is reachable only from the `pi-better-edit`/`upstream` remotes, `b60ad00` only from `origin/map/sync-upstream`). The superseded sibling was never ported onto this line.
- **Dangling from birth here, not broken by a renumber.** `git blame -L 7,7` attributes the line to `1975a1a` (2026-08-20, `absorb/t6-docs`), whose `docs/adr/` diff adds exactly `0002`, `0003` and `0004` — no `0006`. The link has never resolved against this tree.
- **The number now misresolves, which is why `:7` carries the qualifier.** Local `0006` was allocated independently to `0006-user-facing-drift-signals.md` (`c4a7957`), an unrelated decision about drift-signal audience. A reader who follows the number rather than the filename lands on the wrong ADR. Repointing the link at local `0006` would assert a supersession that never happened, and deleting it would erase the record of what upstream's `0007` replaced — so it stays, annotated.

## Amendment (2026-11-16) — a null path is no longer resolvable

The Consequences line _"hooks must still tolerate `null` paths (anchor inference)"_ keeps its first half and loses its parenthetical: [ADR-0031](0031-unnamed-target-refused-at-admission.md) retires anchor inference, so `edit` with a null (or absent) `file` refuses `E_BAD_PAYLOAD` at admission. The wire schema still admits `null` as an undocumented branch so the refusal carries our code rather than dsh's `INVALID_ARGS`; a pre-validation hook therefore still sees a non-string `path` — tolerate it, never assume it resolves.

## Amendment (2026-12-03) — the flat item contract (`text`, optional `at`)

The wire item is now `{ anchor_from, anchor_to, text }` plus optional `at: "in-place" (default) | "before" | "after"` (upstream `pi-better-edit#371`, spec #260 E1). `text` is canonical: the legacy tuple's third position folds to it, and the retired `remove_from`/`remove_to`/`replacement_text` keys still fold. `replace_with` is **refused**, not folded — a fold would preserve a second term in the model's vocabulary and recorded history is already tolerated by renderers, not by the tool. The refusal carries the admitted item shape.

`at` semantics: `"in-place"` rewrites the resolved span byte-identically; `"before"`/`"after"` splice at the adjacent zero-width point and require a single-line resolved target, refusing a multi-line target with `E_BAD_PAYLOAD` before any write; `text: ""` with a placement is a no-op insert that writes nothing and rides the existing noop warning. Line-1 and EOF splices keep byte-exact terminators.

No store migration — `HASH_STORE_VERSION` stays 10. The engine seam retains `replace_with` (`HEdit`/`HTEdit`/`PreparedItem`) as the internal mutation vocabulary; only the wire/admission vocabulary moves. `text_ref` and cut remain E2/E3 and are not part of this decision.

Consequences: a minor (`1.5.0`), not a major — the refusal only reaches a caller that sends the retired spelling, the sole caller adopts the schema at once, and nothing persisted migrates. The `edit` description, guidance and seeded `edit.md` move to the flat shape, with the retired default body added to the seed ledger so it classifies `refresh`; the live tool refuses `replace_with` at the dsh schema gate (`INVALID_ARGS`) before the contract's `E_BAD_PAYLOAD` shape line, while direct contract callers (`prepareEditArguments`/`assertEditRequest`) still see that line.

## Amendment (2026-12-03) — same-file `text_ref` copy (E2)

The wire item keeps its E1 shape and gains one alternative payload: `{ anchor_from, anchor_to, text }` xor `{ anchor_from, anchor_to, text_ref }`, where `text_ref` is `{ anchor_from, anchor_to, file?, mode }` with `mode: "copy" | "cut"` (upstream `pi-better-edit#371`, spec #260 E2, ticket #262). Exactly one payload must be present — both or neither refuses with `E_BAD_PAYLOAD` naming `EDIT_PAYLOAD_SHAPE` (`text|text_ref`). An omitted `file` names the edit's own file; a `file` naming another file, and any `"cut"`, refuses before any write with the documented refused arm (`E_BAD_PAYLOAD`: only a same-file `"copy"` runs, foreign copy/cut land with the E3 cut transaction, nothing was written).

Engine semantics: the reference resolves in-turn against the live batch buffer through the same verification the `text` path uses — a probe `applyEdit` whose mutation is discarded — so a stale or retired reference refuses exactly like a stale target anchor, its echo showing current rows recorded as served for a direct retry. The resolved span lands byte-exact through `collapseSpanToText` (the `parseText` inverse ported from upstream: `"\n"`-join with the all-blank edge, so CRLF and a missing trailing newline round-trip); a span covering the whole file copies the buffer instead of refusing `E_EMPTY_RANGE`. The cut/foreign refusal runs pre-write across the batch and returns through the batch-rejection envelope; success keeps the per-file `DiffHunk` response.

No store migration — `HASH_STORE_VERSION` stays 10. The engine seam keeps `replace_with` as the internal mutation vocabulary. The `edit` description, guidance and seeded `edit.md` gain the `text_ref` copy and refused-arm lines on top of E1 (guidance-only); the live tool still refuses unknown shapes at the dsh value-schema gate before the contract shape line.

Consequences: a minor (1.5.0), not a major — E2 strictly widens admission (every E1-shaped item still validates), the sole caller adopts the schema at once, and nothing persisted migrates.

Two-stage `file: ""` refusal: the live schema admits it (dsh value-schemas carry no `minLength`), so the contract fold refuses it with `E_BAD_PAYLOAD` naming the shape line.

## Amendment (2026-12-07) — absent path is host-voiced

[ADR-0063](0063-wire-root-requiredness-with-boundary-alias-fold.md) declares `edit.file` required
in the live wire schema. The Consequences line's "tolerate `null` paths" still holds for an
explicit `null`; an **absent** key now refuses at the host gate (`INVALID_ARGS`) before the plugin
body, so a pre-validation hook sees a shape error rather than a null path. The `path`/`file_path`
alias folds stay pre-validation, now applied inside `execute` ahead of the host gate.
