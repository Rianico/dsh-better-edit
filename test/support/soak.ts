/**
 * Count selection for the four soak files (#363). Full sizes run only in the `test:soak`
 * lane; the fast lane keeps the same seeds, invariants and files at reduced counts, so a
 * store-bound fuzz run stays inside its budget at default worker load.
 * @module dsh-better-edit/test-support-soak
 */

export interface SoakEnv {
  readonly DSH_SOAK_FULL?: string;
  readonly DSH_SOAK_ITERS?: string;
}

/**
 * `DSH_SOAK_FULL=1` selects the full count (the soak config sets it). `DSH_SOAK_ITERS`
 * selects an explicit positive integer, capped at the full count. Otherwise the file's
 * fast-lane default applies.
 */
export function resolveSoakCount(full: number, fast: number, env: SoakEnv): number {
  if (env.DSH_SOAK_FULL === "1") return full;
  if (env.DSH_SOAK_ITERS !== undefined) {
    const iters = Number(env.DSH_SOAK_ITERS);
    if (!Number.isInteger(iters) || iters <= 0) {
      throw new Error(`DSH_SOAK_ITERS must be a positive integer, got "${env.DSH_SOAK_ITERS}"`);
    }
    return Math.min(iters, full);
  }
  return fast;
}

export function soakCount(full: number, fast: number): number {
  return resolveSoakCount(full, fast, process.env);
}

export function resolveSoakTimeout(fullMs: number, fastMs: number, env: SoakEnv): number {
  return env.DSH_SOAK_FULL === "1" ? fullMs : fastMs;
}

export function soakTimeout(fullMs: number, fastMs: number): number {
  return resolveSoakTimeout(fullMs, fastMs, process.env);
}
