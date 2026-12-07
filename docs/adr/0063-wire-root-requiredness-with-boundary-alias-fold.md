# ADR-0063 — Wire root requiredness with a boundary alias fold

Date: 2026-12-07

## Status

accepted (spec #313; amends [ADR-0031](0031-unnamed-target-refused-at-admission.md) §3/§4 and
[ADR-0003](0003-merged-edit-payload-hoisted-path.md) §Amendment (2026-11-16))

## Context

dsh compiles each tool's `parameters` declaration into the model-visible JSON Schema, and only a
property carrying `required: true` enters the root `required` array. `defineTool` enforces that
compiled schema inside the returned `execute`, before the plugin body runs. `buildEditTool`
declared neither `file` nor `edits` required and `buildReadTool` declared `path` optional, so the
model reasonably omitted the target and the plugin spent a full round trip on the actionable
`E_BAD_PAYLOAD` sentence. `undo_last_edit` and `str_replace_editor` already declared their roots,
which made these two read as an omission rather than a decision.

Declaring the roots alone breaks the documented compatibility promise: `edit` accepts `path` and
`file_path` as aliases for `file`, `read` accepts `file_path` for `path`, and the host validates
arguments before the contract parser folds those spellings. Measured on the tree before this
record: 91 test failures across 29 files for `required` alone, and one remaining failure with a
boundary fold — the intentional absent-file pin updated below.

The documented `editToolSchema` literal claimed `required: ["file", "edits"]` but was bound to
nothing: it was not the live schema and was referenced only by one test. The live builder
declaration and the documented literal were two wire owners that disagreed.

## Decision

1. **Wire requiredness mirrors admission.** The live parameter declarations mark
   `edit.file`, `edit.edits`, and `read.path` as `required: true`. `edit.file` stays a nullable
   union, so an explicit `null` (and `""`) remains admissible and reaches our refusal.
   `undo_last_edit` and `str_replace_editor` declarations are unchanged.
2. **The fold runs inside the builders, in place.** `buildEditTool` and `buildReadTool` decorate
   the `defineTool` result's `execute` with `wrapToolWithRootAliasFold`, preserving object
   identity for the self-heal watcher. Registration-only application is rejected because direct
   builder callers bypass registration. Forced order: store attach → fold → host validate → body.
   The store wrapper stays at the registration seam because it needs the plugin logger.
3. **One precedence owner.** `selectFileSpelling` in `src/contract.ts` owns
   `file` > `path` > `file_path` and is consumed by both `editRequestFrom` and
   `foldEditRootAliases`. Values are carried verbatim (`null`, `""`, non-strings included), so
   every pinned refusal keeps its exact wording. Read reuses `normalizeFilePath`.
   Folds copy, tolerate frozen arguments, pass non-records through, and are idempotent.
4. **Shape vs content refusal ownership.** An absent required root is a shape error voiced by the
   host (`ToolArgsError INVALID_ARGS`); a present-but-unnamed target stays our actionable
   `[TO MODEL] E_BAD_PAYLOAD` sentence. Accepted cost: the host's
   `missing required property "file"` is terser than our sentence. The domain refusal survives
   where the caller actually named something unusable.
5. **The live builders are the single wire owner.** The dead documentary sketch in
   `src/contract.ts` is deleted: `editToolSchema`, `editObjectSchema`, `editItemSchema`,
   `editTupleSchema`, `textRefSchema`, `editPathSchema`. The fragments the builders spread stay:
   `textSchema`, `editAtSchema`, `anchorFromSchema`, `anchorToSchema`, `pathSchema`,
   `dryRunSchema`, `textRefModeSchema`. These six deleted names are listed so a resurrection is a
   conscious revert.
6. **Projections receive raw arguments.** The fold runs inside `execute` only; a future
   `presentCall` / `presentResult` / `isConcurrencySafe` would see unfolded spellings, and host
   design soft-fails an alias-only log there. The fold module docblock records this order.
7. **Bounds stay plugin-owned.** `edits: []` and more than `EDITS_MAX_ITEMS` remain
   `E_BAD_PAYLOAD` refusals; the host DSL cannot express array bounds, and this record claims
   none.

### Considered options

- **Declare `required` without a fold (rejected).** Breaks every documented `path` / `file_path`
  caller at the host gate — measured 91 failures across 29 files.
- **Fold at registration only (rejected).** Direct builder callers (the test harness and future
  embedders) bypass registration and would hit the host gate with raw spellings.
- **Keep `editToolSchema` as documentation and teach it the same required set (rejected).** A
  second literal that is bound to nothing is exactly the drift this record removes; the
  behavioural guard compares the built definition against the contract instead.
- **Fold `undo_last_edit`'s `file_path` too (rejected, out of scope).** That alias is already
  host-dead today; restoring it is a separate behaviour change with its own test delta.
- **Fold item-level aliases (`replace_with`, `remove_from`/`remove_to`/`replacement_text`)
  (rejected).** They stay host-refused per ADR-0003; this lane changes only root target keys.
- **Narrow `edit.file` to non-null or claim array bounds (rejected).** Both would discard the
  domain refusal or claim a constraint the host schema cannot express.

## Consequences

Easier: the model is told the truth by the schema and an omitted target fails before the plugin
body, while legacy alias callers keep working. The two wire owners can no longer disagree: the
builder declaration is the only one.

Harder: the fold is a second parsing step at the execution boundary, so it must stay identical
to the contract's precedence — a new spelling must be added at `selectFileSpelling`, not copied
into either caller. Projections and logged argument replay see raw alias spellings, by design.

Residual risk: the host gate's refusal text is less actionable than ours and is now the first
thing an absent-key caller reads. The behavioural guard (`test/arch/wire-required-root-guard.test.ts`)
keeps the expected-required column cross-checked against the contract, so a future tool cannot
silently leave an admission-required root out of its wire schema.

## References

- #313 — spec and agent brief.
- `src/root-alias-fold.ts`, `src/contract.ts` (`selectFileSpelling`), `src/tool-edit.ts`,
  `src/tool-read.ts`, `src/agent-store.ts` (the in-place decoration pattern).
- `test/arch/wire-required-root-guard.test.ts`, `test/contract/root-alias-fold.test.ts`,
  `test/tools/edit-wire-shape.test.ts`, `test/tools/edit-null-file-rejection.test.ts`.
- [ADR-0031](0031-unnamed-target-refused-at-admission.md) — unnamed target refused at admission.
- [ADR-0003](0003-merged-edit-payload-hoisted-path.md) — hoisted path payload and its alias folds.
