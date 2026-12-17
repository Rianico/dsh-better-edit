# Arch guard inventory

`test/support/arch-scan.ts` is the authoritative scanner. This page preserves the method, limits, and
naming rules that no longer fit its 12-line module header ([ADR-0056](../adr/0056-comment-gate-ratchet.md)).
A guard's failure message must name its limits (see `UNDECLARED_PRODUCER_POINTER` in the oracle); a
confusing false RED is how a real guard gets “fixed” by weakening it.

## Scanner contract

- **Method**: precise regexes over text, with no imports of the scanned modules. The scanner reads the
  live `src/` tree (`listSources` + `readFileSync`) or a planted fixture string; negative controls live
  in `test/arch/registry-scan-controls.test.ts`.
- **CEILING — DEFERRED**: a text scanner sees shapes, not values. A producer held in a variable
  (`const code = "E_X"; new DomainError(code, …)`) or written in a `.mjs` / generated file is invisible
  by construction; the oracle's C19 cells assert those cases as declared limits. The durable form is
  observational: route construction through a factory that records the code, then assert every
  registry key except the declaration-only allowlist was constructed at least once. Trigger: the next
  evasion class or the next ticket touching domain-error construction. Owner: unassigned after the
  T1–T8 map.
- **PREMISE**: `stripComments` is sound only because `tsc --noEmit` runs in CI, so every file the
  scanner reads is lexically well-formed and typechecked. That premise makes the `.mjs` limit
  acceptable and bounds the stripper's unterminated-input behavior. If a scanned path could ever be
  untypechecked (issue #75), the scanner's soundness degrades silently.
- **DECLARED LIMIT 3 — regex literals**: a `//` inside a regex literal opens a phantom line comment in
  the quote-only stripper and truncates the rest of the line. Failure mode is loud: a hidden producer
  is reported as `undeclared producers: E_X`. We refuse the division-vs-regex heuristic because a
  wrong guess hides real producers silently. Measured (r6): `void /[//]/;` + the `E_AMBIGUOUS_MATCH`
  producer on one line ⇒ `tsc --noEmit` exit 0, oracle `1 failed | 10 passed` (RED); control
  `void /a/;` + the same producer ⇒ `11 passed` (GREEN). The C19 cell keeps this blindness asserted
  on a planted temp tree until a real tokenizer conversion lands.
- **TWO INDEPENDENT REFERENTS**: every guard compares a source of truth in `src/` (registry object,
  union member, scanned file) against the test's own expectation. Allowlist `owner`/`trigger.text` are
  pinned by identity and the entry's predicate is recomputed in the oracle; “has no producer” is
  recomputed by the producer scan, never read back out of the deferral entry;
  `DECLARATION_ONLY_FIELDS.remedy` carries a src-side predicate and the oracle's independent 0-reader
  scan.
- **Naming / matching rules**: code shape is `[EW]_[A-Z0-9_]+` (digits are legal). Both quote styles are
  accepted. Errno exclusion requires a quoted literal starting `E_`/`W_` followed by an underscore, so
  `ENOENT`/`EACCES`/`EPERM`/`ELOOP` never match; only registry-call positions are scanned. Comments are
  stripped before scanning (`stripComments`); string literals are kept, so `maskStrings` exists for
  callers that need to brace-match code only.
