/**
 * The anchor cache is observably bounded: a read of a very long file must not retain one string
 * per index it walks. The bound is stated as a constant so the ceiling cannot drift silently.
 */
import { describe, expect, it } from "vitest";
import {
  HASH_CACHE_MAX,
  HASH_SPACE,
  hashAt,
  hashCacheSize,
  idxToHash,
} from "../../src/hashline/index.js";

describe("anchor cache bound", () => {
  it("never exceeds HASH_CACHE_MAX and still answers correctly", () => {
    expect(HASH_CACHE_MAX).toBeLessThanOrEqual(HASH_SPACE);
    const last = (HASH_CACHE_MAX * 7919) % HASH_SPACE;

    for (let i = 0; i <= HASH_CACHE_MAX; i++) hashAt((i * 7919) % HASH_SPACE);

    expect(hashCacheSize()).toBeLessThanOrEqual(HASH_CACHE_MAX);
    expect(hashAt(last)).toBe(idxToHash(last));
  }, 60_000);
});
