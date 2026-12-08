# ADR-0064 — Vacuum deferral reporting: severity split and the store-scoped report key

Date: 2026-12-08
Status: accepted
Amends: [ADR-0021](0021-lru-snapshot-vacuum.md) §"One report owner", §"Behaviour changes"
Related: `src/snapshot-store/vacuum.ts` (`reportVacuum`, `deferredVacuumPasses`,
`clearVacuumReportForTests`, `REPORT_CONTEXT_CAP`), `src/store-tenancy.ts` (`storeIdentityFor`),
`src/hash-store.ts` (`vacuumAfterMaterialization`), `src/store-lifecycle.ts` (`onStoreOpen`),
`test/core/vacuum.test.ts` (cells 30–31), `test/core/vacuum-interaction.test.ts` (cell 24),
`test/integration/vacuum-deferral-reporting.test.ts`, issues #156, #324, #325, #326.

## Context

ADR-0021 gave the snapshot vacuum one report owner, `reportVacuum(result, context)`, and had it report
a `skippedInTransaction` result as a skip via `console.warn`. That guard is load-bearing — the sweep
runs inside a caller-owned transaction on the edit path, and a joined sweep could be partially
committed — so a skip is an **expected** state produced by ordinary reads and edits, not a fault.

Two measured costs accumulated. First, severity: every deferral reached the warning log, so a healthy
workspace under normal use emitted a warning per file while the only actionable signal — genuine
byte pressure or a failing sweep — was diluted in the same channel. Second, the report key: the
materialization trigger passed `materialize ${path}`, so every file in one workspace was a distinct
report context, multiplying both the noise and the ledger entries; the throttle could not collapse a
workspace's deferrals.

## Decision

1. **Expected deferral = debug + bounded counter, never a warning.** `reportVacuum` keeps the result
   contract (`VacuumResult.skippedInTransaction`) untouched, but on a skip it increments a
   per-context pass counter and emits exactly one `console.debug` line on first sight of a context.
   The line names the context and states the deferral; it makes no promise about when a later
   boundary will sweep, and it carries no file path of its own. A repeated pass only increments.
2. **Genuine pressure and failure stay warnings.** A swept pass with `deferredBytes > 0 ||
overSoftOverflow` still warns with `totalBytes`/`pinnedBytes`/`deferredBytes`, keeps its
   transition-in throttle and its re-arm when an under-budget pass clears the state. Both trigger
   catches still warn with the error, so a retention fault remains loud and non-fatal.
3. **The report key is the store, not the file.** `storeIdentityFor(storePath)` is
   `basename(dirname(storePath))`: pure, no I/O, never absolute, and non-throwing for any path the
   store opener can produce. A central or custom store lives at `<name>-<hash8>/hash-store-v…sqlite`,
   so the identity names the workspace; the materialization trigger passes
   `materialize ${storeIdentityFor(storePath)}`, which makes two files in one store one context.
   The store-open trigger deliberately keeps its existing `store open ${storePath}` context: that
   diagnostic names the store it opened, and the "no absolute path" guarantee covers
   materialization-site reports only.
4. **The counter — not the debug line — is the observability contract.** A host may swallow or
   filter debug output; `deferredVacuumPasses()` returns a retrievable snapshot of live contexts and
   their pass counts, and `clearVacuumReportForTests()` drops both report ledgers for tests. The
   counter shares the overflow ledger's `REPORT_CONTEXT_CAP = 256` bounded insert (oldest-inserted
   eviction), so a repeat of a live context never reorders and a process cannot grow it without
   bound. The counter is re-exported from `src/snapshot-store/index.ts` for diagnostics and tests; it
   is not package API, and no host consumer exists.
5. **No store decision changed.** Budgets, pin predicates, eviction ordering, schema, and
   transaction semantics are untouched; `deleteVacuumSnapshots` is still the only transaction and
   the in-sweep open-transaction guard still returns `skippedInTransaction`.

## Declared limits

- **Workspace-mode stores share one identity.** A workspace-mode store's directory is the fixed
  `.dsh_better_edit`, so two such stores in one process report under the same context — the same
  class of limit ADR-0021 already declares for a module-level ledger ("unique per store _and_ per
  test"). The counter is process-global; a context re-inserted after cap eviction restarts at one and
  may emit one fresh debug line. That is the lossy cap, recorded rather than hidden.
- **Quiet does not mean silent.** A skipped sweep still leaves a counter trace and one debug
  breadcrumb; the cells assert both, so "quiet" cannot decay into "nothing happened" without the
  ledger's new mutant (`T5M31`) turning RED.

## Behaviour changes

- `reportVacuum` reports a `skippedInTransaction` result as an expected deferral: one debug
  breadcrumb per context on first sight, a bounded per-context pass counter, and no warning.
- Materialization reports are keyed by store identity (`materialize <storeIdentity>`); two files in
  one workspace share one context. Store-open reports are unchanged.
- New diagnostics surface: `deferredVacuumPasses()` and `clearVacuumReportForTests()` from
  `src/snapshot-store/index.ts`.
- No budget, pin, eviction, schema, or transaction change.

## Reproduce

- The quiet half is pinned by `test/integration/vacuum-deferral-reporting.test.ts` ("two files in one
  workspace stay quiet and share one counter context") and the pressure half by its sibling cell;
  `test/core/vacuum.test.ts` cells 30–31 pin the counter's increment-in-place and cap bracket, and
  `test/core/vacuum-interaction.test.ts` cell 24 pins the trigger pair.
- Mutation ledger: `node test/tools/mutate-ledger.mjs T5M31 --expect-rev=$(git rev-parse HEAD)`
  restores warning-level skip reporting and must report RED SET MATCH. `T5M29` (serve-write
  materialization), `T5M30` (shared bounded insert), and `T5M24` (materialization report call) cover
  the same surface and must agree at the same revision.

## Consequences

- The warning channel now carries only actionable vacuum state (pressure, failure), so a warning
  from this module can be read as "act", not "expected".
- A workspace's deferrals collapse to one context and one debug line, and the bounded counter keeps
  the diagnostics a host cannot silently drop.
- The store-open site retains its absolute store path; a reader expecting "no paths anywhere" must
  scope that claim to the materialization site, as this record does.
