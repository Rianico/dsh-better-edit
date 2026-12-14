# ADR-0069 — Full soak counts run only in the `test:soak` lane

Date: 2026-12-14

## Status

Accepted (fix for #363; dsh-side test infrastructure, not an upstream port).

Related: `test/support/soak.ts`, `vitest.soak.config.ts`, `test/core/hashline-fuzz-autofix.test.ts`,
`test/core/hashline-stress.test.ts`, `test/core/hashline-property.test.ts`,
`test/core/anchor-reservation.test.ts`, `test/core/soak-lane.test.ts`,
[ADR-0068](0068-retention-runs-only-on-fresh-snapshot-commits.md) (the adoption gate that relieved the
read path but not the insert path).

## Context

The fuzz file is store-bound. Every iteration issues roughly three `lineHashes` calls through the
barrel's store-backed implementation, and every fresh insert still runs the full `listSnapshots()` pin
sweep per `vacuumSnapshots`. #363's 2026-12-14 probe on the #365 branch (10-core arm64) measured 1500
two-upsert iterations at 129.1 s, with the last 250 taking 28.7 s — still quadratic, as designed: the
#365 adoption gate removed the sweep from adopting commits, while inserts keep it. Amortizing the
insert sweep is a follow-up, not this record.

At the default ten-worker load the first fuzz test exhausted its 120 s budget (measured 120022 ms) and
the second spent 62.4 s. The default suite is the release gate (`verify` runs `test:coverage`), so the
slowest sizes cannot stay in it. Upstream kept the soak sizes because its fast suite is not this gate;
that is why the split is dsh-side.

## Decision

1. **A separate lane.** `pnpm run test:soak` runs `vitest.soak.config.ts`, which includes only the four
   files and sets `DSH_SOAK_FULL=1`. It is absent from `test`, `test:coverage` and `verify`.
2. **One count seam.** `test/support/soak.ts` resolves a file's count: the full count under
   `DSH_SOAK_FULL=1`; an explicit positive integer under `DSH_SOAK_ITERS`, capped at the full count and
   rejected when malformed; the file's fast-lane default otherwise. `soakTimeout` applies the same
   precedence to per-test budgets.
3. **The fast lane keeps every file, seed and invariant.** Only counts shrink, proportionally and never
   to one (composed with the single-path de-flake from #366, which moved the fuzz corpus to one
   shared existing path at 400 seeds): fuzz 400→80 edits and 100→16 chains; property 400/150/100/60→80/30/20/12; stress and
   asserted rate is unchanged. Structural thresholds — the `HASH_SPACE + 1` exhaustion case and the
   small mixed-content case — do not scale.
4. **Budgets follow the lane.** The fuzz tests allow 900 s in the soak lane and keep the existing 120 s
   budget in the fast lane (300 s liveness net from #366, kept for the reduced counts).

## Consequences

- `verify` and `test:coverage` stay inside their budget at the default worker count without a
  worker-count workaround.
- The fast lane still exercises every invariant in every soak file; only the sample size changes. A
  defect that needs a larger sample to surface would now appear only in the soak lane, which is the
  lane's purpose and its cadence.
- The regression cell (`test/core/soak-lane.test.ts`) pins the three count states and the malformed
  override, so the fast lane cannot silently adopt full counts.
- No `src/` behavior changes. The store-side insert amortization stays out of scope; #363's comment
  carries the follow-up.
