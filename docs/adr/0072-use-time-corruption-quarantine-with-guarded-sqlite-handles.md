# ADR-0072 — Use-time corruption quarantine with guarded SQLite handles

Date: 2026-12-31

## Status

Accepted / Implemented (targeted port of upstream `pi-better-edit@c70b049` and `9b3e763`,
follow-up ticket #418 / #457; implemented in `src/hash-store.ts`, `src/store-retry.ts`,
`src/constants.ts`). No schema change; upstream cursor stays `0b1934c`.

Related: [ADR-0057](0057-session-scoped-per-workspace-store-lifecycle.md) (store lifecycle slot),
[ADR-0062](0062-versioned-store-files.md) (versioned generation files),
[ADR-0070](0070-perf-absorption-schema-chain-and-digest-migration.md) (schema chain).

## Context

The open path already quarantines a store that fails `PRAGMA quick_check`, and the janitor deep
check catches damage at lifecycle boundaries. Damage inside page 2+ can still sit in an open
handle until a statement touches it: the first failing `prepare`, `exec`, statement method, or
iterator step threw SQLite's raw error and left the damaged handle cached until the next open or
janitor pass. Upstream closes that gap with a guarded `DatabaseSync` Proxy, guarded statement and
iterator Proxies, and a synchronous use-time trigger that starts one quarantine/rebuild.

Downstream differs structurally: `src/hash-store.ts` opens one handle per store path in `stores`,
hides the raw handle behind the domain store (only `openDatabaseAtPath` hands it to the janitor),
and keys several `WeakMap` caches on that handle's object identity. Internal statements and
lineage/vacuum closures are created during `buildStore`, so guarding only the value returned by a
public loader would leave those paths unguarded.

## Decision

1. **Wrap the raw handle before `buildStore`.** `openDb` constructs the raw `DatabaseSync`, wraps it
   with `guardDatabaseHandle`, and builds schema, statements, lineage, and caches over that one
   Proxy. The `stores` entry, `openDatabaseAtPath`, `makeDomainStore`, `withStore`, and every
   `WeakMap` cache key share the same Proxy object for a given open; a rebuild produces a new
   object identity.
2. **Cache guarded wrappers and resolve live prototype methods.** `prepare`/`exec` and statement
   `get`/`all`/`run`/`iterate` wrappers are cached per handle or statement; own-property overrides
   bind through lazy `OwnOverrideBinding` slots, allocated only on first access. Each call looks
   the method up on the live prototype so prototype-patching tracers and own-property spies behave
   as they do on a raw handle. Guarded iterators wrap `next` (and `[Symbol.iterator]`) so lazy
   iteration errors also reach the trigger.
3. **Trigger at most one heal per path and rethrow the original error.** A guarded call that throws
   a corruption-class error (as classified by `isCorruptionError`) arms one heal for that store
   path when the failing Proxy is still the cached generation. The original error is always
   rethrown; non-corruption failures (syntax, constraint, busy, closed handle, own override throws)
   pass through untouched. The trigger is synchronous; the heal settles asynchronously.
4. **Reuse downstream quarantine and lifecycle semantics.** The heal runs through
   `rebuildStoreAtPath` (the rebuild-exclusive slot barrier, `closeStoreAtPath`, quarantine of the
   main file and every sidecar, reopen through the ordinary open path). `loadHashStore` joins an
   armed heal before consulting the cache, while the heal's own reopen skips that join through the
   exclusive hold. If another owner's scope is in flight, the barrier refuses rather than closing
   a live handle; the next failing touch re-arms after the scope ends. This is a deliberate
   downstream divergence from upstream's direct shutdown inside a counted scope.
5. **Keep the contention budget as one leaf policy.** `src/store-retry.ts` owns `BusyBudget`,
   `resolveBusyBudget`, `busyBackoffMs`, `busyBudgetMs`, `isBusyError`, and `withBusyRetry`; the
   production budget and its modelled total are resolved once at module load so the
   contention-free path allocates no budget or backoff objects. Downstream keeps its existing
   production envelope — `timeoutMs = 1000`, `maxAttempts = 4`, base/cap 100 ms, jitter 0, total
   4300 ms — rather than copying upstream's 250 ms × 8 tuned constants. `loadHashStore` accepts an
   optional budget for tests and passes it to open retries and the SQLite constructor.

## Consequences

- Damage observed through a live handle now quarantines and rebuilds on first use, while the
  failing caller still receives the original loud corruption error and the next load lands on a
  fresh store.
- Repeated interleaved failures arm one quarantine, and a stale pre-heal handle can never arm a
  second one.
- Existing caches keyed on the handle identity continue to work because the Proxy is stable for
  the life of one open; no per-call wrappers or budget allocations are added to the hot path.
- Healing still respects the rebuild-exclusive slot barrier; a heal deferred under another live
  scope waits for a later failing touch instead of closing a handle mid-operation.
- No schema, wire, or tool-contract change; upstream `build-dist`/benchmark external alignment is
  out of scope.

## What this does not do

- It does not change `HASH_STORE_VERSION` or any table, column, or migration step.
- It does not port upstream's store-kernel split, build-dist external list, or benchmark harness
  alignment.
- It does not replace the existing open-time `quick_check` or janitor deep-check healing; those
  remain the boundary checks, with use-time quarantine as the hot-path gap closer.

## Evidence

- `test/core/hash-store-use-time-quarantine.test.ts` — prepare/exec/statement/iterator triggers,
  single-heal interleaving, non-corruption pass-through, stale handle, in-scope heal, handle
  identity and transactions.
- `test/core/hash-store-guard-wrappers.test.ts` — stable wrapper caching, live prototype patches,
  own-property spies, and allocation-free wrapper access.
- `test/core/hash-store-busy-budget.test.ts` — SQLite busy-timeout wiring, bounded/overridden and
  production budgets under a held lock, recovery, backoff model, and fast-path allocation checks.
