/**
 * Shared sqlite busy-retry policy — a leaf module so `hash-store` and the
 * row-family modules (e.g. `snapshot-store`) use one policy without a cycle.
 * One retry loop, one deadline, one classifier; the production budget is
 * resolved once at module load so the contention-free path allocates nothing.
 * @module dsh-better-edit/store-retry
 */
import {
  BUSY_BACKOFF_BASE_MS,
  BUSY_BACKOFF_CAP_MS,
  BUSY_BACKOFF_JITTER_MS,
  BUSY_MAX_ATTEMPTS,
  HASH_STORE_BUSY_TIMEOUT,
} from "./constants.js";

export function isBusyError(error: unknown): boolean {
  if (error && typeof error === "object") {
    const errcode = (error as { errcode?: unknown }).errcode;
    if (typeof errcode === "number") return errcode === 5 || errcode === 6;
  }
  return error instanceof Error && /busy|locked/i.test(error.message);
}

function sleepSync(ms: number): void {
  const sab = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(sab, 0, 0, ms);
}

/** Optional contention-budget fields; omitted fields fall back to the production constants. */
export interface BusyBudget {
  timeoutMs?: number;
  maxAttempts?: number;
  backoffBaseMs?: number;
  backoffCapMs?: number;
  backoffJitterMs?: number;
  random?: () => number;
  now?: () => number;
}

export function resolveBusyBudget(overrides?: BusyBudget): Required<BusyBudget> {
  return {
    timeoutMs: overrides?.timeoutMs ?? HASH_STORE_BUSY_TIMEOUT,
    maxAttempts: Math.max(1, Math.trunc(overrides?.maxAttempts ?? BUSY_MAX_ATTEMPTS)),
    backoffBaseMs: overrides?.backoffBaseMs ?? BUSY_BACKOFF_BASE_MS,
    backoffCapMs: overrides?.backoffCapMs ?? BUSY_BACKOFF_CAP_MS,
    backoffJitterMs: overrides?.backoffJitterMs ?? BUSY_BACKOFF_JITTER_MS,
    random: overrides?.random ?? (() => Math.random()),
    now: overrides?.now ?? Date.now,
  };
}

function busyBackoffFromBudget(attempt: number, budget: Required<BusyBudget>): number {
  const exponential = budget.backoffBaseMs * 2 ** Math.max(0, attempt);
  return Math.min(budget.backoffCapMs, exponential) + budget.random() * budget.backoffJitterMs;
}

function busyBudgetMsFromBudget(budget: Required<BusyBudget>): number {
  let total = budget.timeoutMs * budget.maxAttempts;
  for (let attempt = 0; attempt < budget.maxAttempts - 1; attempt++) {
    const exponential = budget.backoffBaseMs * 2 ** Math.max(0, attempt);
    total += Math.min(budget.backoffCapMs, exponential) + budget.backoffJitterMs;
  }
  return total;
}

const DEFAULT_BUSY_BUDGET: Required<BusyBudget> = resolveBusyBudget();
const DEFAULT_BUSY_BUDGET_MS = busyBudgetMsFromBudget(DEFAULT_BUSY_BUDGET);

export function busyBackoffMs(attempt: number, overrides?: BusyBudget): number {
  return busyBackoffFromBudget(
    attempt,
    overrides === undefined ? DEFAULT_BUSY_BUDGET : resolveBusyBudget(overrides),
  );
}

export function busyBudgetMs(overrides?: BusyBudget): number {
  return overrides === undefined
    ? DEFAULT_BUSY_BUDGET_MS
    : busyBudgetMsFromBudget(resolveBusyBudget(overrides));
}

export function withBusyRetry<T>(fn: () => T, overrides?: BusyBudget): T {
  if (overrides === undefined) {
    const deadline = Date.now() + DEFAULT_BUSY_BUDGET_MS;
    try {
      return fn();
    } catch (error) {
      if (!isBusyError(error) || DEFAULT_BUSY_BUDGET.maxAttempts <= 1 || Date.now() >= deadline) {
        throw error;
      }
    }
    sleepSync(busyBackoffFromBudget(0, DEFAULT_BUSY_BUDGET));
    for (let attempt = 1; ; attempt++) {
      try {
        return fn();
      } catch (error) {
        if (
          !isBusyError(error) ||
          attempt >= DEFAULT_BUSY_BUDGET.maxAttempts - 1 ||
          Date.now() >= deadline
        ) {
          throw error;
        }
        sleepSync(busyBackoffFromBudget(attempt, DEFAULT_BUSY_BUDGET));
      }
    }
  }
  const budget = resolveBusyBudget(overrides);
  const deadline = budget.now() + busyBudgetMsFromBudget(budget);
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (error) {
      if (!isBusyError(error) || attempt >= budget.maxAttempts - 1 || budget.now() >= deadline) {
        throw error;
      }
      sleepSync(busyBackoffFromBudget(attempt, budget));
    }
  }
}
