---
name: verify-formal-store-lifecycle
description: >-
  Formal (TLA+/TLC) verification of the session-scoped store lifecycle slot:
  rebuild-exclusive hold vs counted scopes, stale continuations, drain/close
  ordering, forced-drain survival, and janitor pass-before-detach, in
  src/store-lifecycle-slot.ts and src/janitor-lifecycle.ts. Use whenever
  changing those files, the slot guards, hooks, or teardown ordering.
---

# Verify formal store lifecycle (TLA+ model + real-code probe)

## Sync point

- **Sync commit:** `16e32bb9a60658cfec9c733af25643e4fdaa7b08` (`feat/verify-skills`). Advance only after re-confirming alignment at the new commit (update steps below).
- **Covered files/functions:**
  - `src/store-lifecycle-slot.ts` — `Slot.attach`, `Slot.detach`, `Slot.release`, `Slot.withScope`, `Slot.runRebuildExclusive`, `Slot.#beginDrain`, `Slot.#finishDrain`, `Slot.#settleIdle`, `Slot.#cancelDrain`, `Slot.withScope`'s barrier wait (`#waitForChange`/`#pendingWaiters`), and the exported `attachStore`/`detachAgent`/`withStoreScope`/`releaseStore`/`tryRunStoreRebuild`/`awaitDrainingClose` surface the probe drives. Design record: `docs/adr/0057-session-scoped-per-workspace-store-lifecycle.md`.
  - `src/janitor-lifecycle.ts` — only `runShutdownTeardown`'s ordering claim: a due pass completes (reported separately on failure) **before** `detach` runs (`try { await pass } finally { await detach }`); a cold/off/throttled agent detaches immediately.
- **Not covered:** janitor GC/deep-check/compaction internals, `hash-store` open/reopen epochs, reverse-index pruning, multi-path registry behavior, throwing `close` hooks, and any liveness claim (eventual close is pinned by `test/core/store-lifecycle-slot.test.ts` and `test/core/janitor-lifecycle-392.test.ts`, not here).

## Run it (one command, from repo root)

```bash
.agents/skills/verify-formal-store-lifecycle/scripts/run.sh
.agents/skills/verify-formal-store-lifecycle/scripts/run.sh --mutants   # also proves every mutant fails
.agents/skills/verify-formal-store-lifecycle/scripts/run.sh --skip-probe # TLC only
```

- Tool: **TLC (`tla2tools.jar`) v1.8.0**, pinned SHA-256 `660e7b331afbf57249801377f8352d12d953c838bf94e1dedd6b4c42bc6766c8` (GitHub release `tlaplus/tlaplus` tag `v1.8.0`). The runner downloads it once to `~/.cache/dsh-better-edit-tla/tla2tools-v1.8.0.jar` (override with `TLA_CACHE_DIR`), verifies the SHA-256 every run, and needs only `java` on PATH plus `pnpm exec tsx` for the probe (no build). First-run prerequisite: `curl` on PATH for that one download (checked only when the jar is not already cached; a cached jar needs no `curl`).
- Baseline at the sync commit: probe 10/10 PASS; TLC base **9,856 states generated / 1,428 distinct states, ~0.9s** (exit 0). Full `--mutants` run ~8–13s wall including 7 JVM launches (~0.8–2.5s each under load).

## Properties (plain English: claim, then the harm if it breaks)

1. **No close under a counted scope** — `FinishDrain` requires `inFlight = 0`; else the handle closes mid-transaction and in-flight tool calls read from a dead store.
2. **No close while the rebuild-exclusive hold is held** — close waits for `exclusiveHeld = FALSE`; else a heal's close/quarantine/reopen sequence races a drain.
3. **No close over a notified waiter** — close respects `pendingWaiters = 0`; else the handle closes under a scope that was woken and is about to re-enter.
4. **Rebuild never acquires over a foreign scope** — the rebuild flow starts outside any counted scope, so any tool scope is foreign (`#inFlight > ownDepth` with `ownDepth = 0`); else a heal closes the handle under a live transaction.
5. **A forced drain is not cancelled by a 0→1 re-attach** — only a cancellable drain cancels; else a host force-release silently loses to a racing attach and the handle leaks past teardown.
6. **At most one close per drain cycle** — `closesInCycle <= 1`, and a close only fires while `isOpen`; else a double `close()` on an already-closed handle.
7. **Pass before detach** — when a shutdown janitor pass is due, `detach` runs only after the pass settles; else teardown closes the store before GC/heal work runs on it.

Invariants in `model/StoreLifecycle.cfg`: `TypeOK`, `NoBad` (`badKind = "none"`; the latch names the violated guard), `SingleClose`, `CloseConsistency`. A TLC counterexample is readable as a step sequence in the action names below.

## Model map (model element → code)

Model: `model/StoreLifecycle.tla`, one slot, two actors. Actions are synchronous segments between awaits (where another flow can interleave); variable/action names reuse the code's.

| Model                                                                             | Code                                                                                                                                                                  |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AttachFirst` (cancels `open` drain)                                              | `Slot.attach` 0→1 + `#cancelDrain`; forced drain survives unless `Mutant="forced-cancel"`                                                                             |
| `DetachLast`, `ForcedRelease`                                                     | `Slot.detach` 1→0 → `#beginDrain(false)`; `Slot.release({force:true})` → `#beginDrain(true)`                                                                          |
| `EnterToolScope` / `ExitToolScope`                                                | counted `Slot.withScope` entry/exit (foreign flow `"tool"`)                                                                                                           |
| `WaitAtBarrier` → `RebuildRelease` (sets `pendingWaiters=1`) → `EnterAfterNotify` | `withScope` waiting on `#exclusiveHeld`, `#notifyChange` waking it, waiter re-entering                                                                                |
| `EnterRebuildScope`                                                               | counted descendant inside the live hold (passthrough), or the rebuild flow entering an ordinary counted scope after the hold — a stale continuation, counted normally |
| `TryRebuild`                                                                      | `Slot.runRebuildExclusive` acquire (refusal over a foreign scope is the no-op branch; the live hold also passes nested rebuilds straight through)                     |
| `FinishDrain`                                                                     | `#finishDrain` via `#settleIdle` / the `#beginDrain` idle fast path, gated on `isOpen`                                                                                |
| `OpenHandle`                                                                      | `awaitDrainingClose` (no drain) then open                                                                                                                             |
| `StartTeardown`/`PassDone`/`DetachAfterPass` (+`tdDue`)                           | `runShutdownTeardown` in `src/janitor-lifecycle.ts`                                                                                                                   |

**Bounds (explicit):** 2 owner tokens, 2 flows, `inFlight = Cardinality(scopeFlows) ≤ 2`, `pendingWaiters ≤ 1`, `closesInCycle ≤ 2` (2 reachable only in the double-close mutant). **Assumptions:** hooks are synchronous and `close` does not throw; one `storePath` per model instance; ALS context identity is abstracted to the two flow labels (nested depth beyond one counted scope per flow is collapsed); the rebuild flow attempts from outside any counted scope, so its own-depth is 0. **Omitted:** liveness/eventual close, throwing hooks, multi-path independence, pruning, epoch fencing in `hash-store`, janitor pass internals.

## Able to fail: mutants and the real-code probe

`--mutants` rewrites only the `Mutant` constant and **requires** TLC to fail (`NoBad` violated) for each: `close-under-scope`, `close-while-exclusive`, `close-over-pending`, `rebuild-foreign`, `forced-cancel`, `detach-before-pass`, `double-close`. A mutant that passes fails the runner — it means the model lost a guard.

`scripts/probe.ts` drives the **real** `src/store-lifecycle-slot.ts` via `pnpm exec tsx` (no build): close waits for a counted scope; rebuild refuses a foreign scope and runs when idle; a counted descendant entered during a hold keeps draining waiting after the hold ends and reads not-live-exclusive; a forced release survives a 0→1 re-attach and closes exactly once.

**Scratch-break proof (done at creation, repeatable):** in `Slot.runRebuildExclusive`, change `if (this.#inFlight > ownDepth)` to `if (false)`; run the runner command above — the probe must report `FAIL rebuild-refuses-foreign-scope` and the runner exits nonzero before TLC. Revert with `git checkout -- src/store-lifecycle-slot.ts` and confirm `git diff -- src/` is empty, then re-run to green.

## Real bug vs modeling error

- **Probe fails, TLC base passes:** the model and code disagree — most often a real guard was removed/reordered in `src/` (check the named probe check against the diff). That is a finding, not a modeling error: do not weaken the probe.
- **TLC base fails with a `badKind`:** read the trace in action names. If each step maps to a legal interleaving of the code's awaits, it is a real counterexample — report it in code terms (`CloseUnderScope` = a drain finishing while a scope is counted). If a step has no code counterpart (e.g. an interleaving inside one synchronous segment), it is a modeling error: fix the model, and record why in the model header comment.
- **A mutant stops failing:** the model no longer encodes that guard (or the property is no longer reachable under the bounds). Fix the model; never delete the mutant to make the run green.

## Maintenance

When code changes merged without re-running this check, bring it back in line via the `verification-skill` skill's formal upkeep loop (`references/formal-maintain.md`). It walks each check from `in sync` / `updated` / `bug` / `blocked`, diffs covered code since the sync commit, and never advances the sync commit for a blocked check.

## Updating when behavior changes intentionally

1. Change the code and its unit tests first.
2. Update the named action/guard in `model/StoreLifecycle.tla` (keep code names), and `scripts/probe.ts` if the observable seam changed; keep the header's sync-commit line in step.
3. Run `scripts/run.sh --mutants`. If a property itself changed, update its plain-English sentence above and the ADR reference — a property change is a design change, not a test fix.
4. Confirm alignment, then advance the sync commit in this file and the model header together.
5. Re-run the scratch-break proof if the touched guard is probe-covered, and revert it exactly (`git diff -- src/` empty).
