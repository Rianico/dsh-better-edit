/**
 * Anchor probe locality (#327): a fresh line whose base spelling is taken walks from that line's
 * own base, never from a shared cursor sitting at zero (which used to hand out `AAAA`).
 */
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  ALPH,
  DIGIT_RESERVED_INDICES,
  HASH_PROBE_STRIDE,
  HASH_SPACE,
  idxToHash,
  initHasher,
  lineBaseIndex,
  lineHashesAligned,
  lineHashesPure,
  mapStableHashes,
} from "../../src/hashline/index.js";
import { fileAnchorSeed } from "../../src/hashline/hash.js";
import { seededHashes } from "../support/anchors.js";
import { withTempDir } from "../support/fixtures.js";

beforeAll(async () => {
  await initHasher();
});

const CONTENT = "x\ny\n";

/** The index a served spelling occupies in the anchor space (the allocator's inverse). */
function hashIndex(hash: string): number {
  let idx = 0;
  for (const char of hash) {
    const charIdx = ALPH.indexOf(char);
    if (charIdx < 0) throw new Error(`not an anchor spelling: ${hash}`);
    idx = idx * ALPH.length + charIdx;
  }
  return idx;
}

/** The allocator's walk from `baseIdx`, skipping the digit-reserved spellings and `taken`. */
function probeFrom(baseIdx: number, taken: Iterable<number> = []): number {
  const occupied = new Set(DIGIT_RESERVED_INDICES);
  for (const idx of taken) occupied.add(idx);
  let idx = baseIdx % HASH_SPACE;
  for (let step = 0; step < HASH_SPACE; step++) {
    if (!occupied.has(idx)) return idx;
    idx = (idx + HASH_PROBE_STRIDE) % HASH_SPACE;
  }
  throw new Error("anchor space exhausted in oracle walk");
}

describe("fresh-line probe locality", () => {
  it("probes from the fresh line's own base, not index 0", async () => {
    await withTempDir("anchor-probe-locality-", async (dir) => {
      const path = join(dir, "file.txt");
      const anchors = await seededHashes(CONTENT, path);
      const seed = await fileAnchorSeed(path);
      const baseOfLine2 = lineBaseIndex("y", seed);
      expect(hashIndex(anchors[1]!)).toBe(baseOfLine2);

      // TODO(#327): line 1 carries line 2's spelling, so line 2's base is taken when it allocates.
      const fresh = lineHashesAligned(CONTENT, new Map([[1, anchors[1]!]]), new Set(), 0, 0, seed);

      expect(fresh[0]).toBe(anchors[1]);
      expect(fresh[1]).not.toBe("AAAA");
      expect(fresh[1]).toBe(idxToHash(probeFrom(baseOfLine2, [baseOfLine2])));
    });
  });

  it("is stable across repeated allocation with the same seed and blocked set", async () => {
    await withTempDir("anchor-probe-stable-", async (dir) => {
      const path = join(dir, "file.txt");
      const anchors = await seededHashes(CONTENT, path);
      const seed = await fileAnchorSeed(path);
      const blocked = new Set([anchors[0]!]);
      const carried = new Map([[1, anchors[1]!]]);

      const first = lineHashesAligned(CONTENT, carried, blocked, 0, 0, seed);
      const second = lineHashesAligned(CONTENT, carried, blocked, 0, 0, seed);
      expect(second).toEqual(first);
    });
  });

  it("ignores an unrelated blocked spelling off the fresh line's probe chain", async () => {
    await withTempDir("anchor-probe-unrelated-", async (dir) => {
      const path = join(dir, "file.txt");
      const anchors = await seededHashes(CONTENT, path);
      const seed = await fileAnchorSeed(path);
      const baseOfLine2 = lineBaseIndex("y", seed);
      const carried = new Map([[1, anchors[1]!]]);

      // TODO(#327): `base + 1` is off the stride chain that starts at the base, so it is unvisited.
      const unrelated = idxToHash((baseOfLine2 + 1) % HASH_SPACE);
      const without = lineHashesAligned(CONTENT, carried, new Set(), 0, 0, seed);
      const withUnrelated = lineHashesAligned(CONTENT, carried, new Set([unrelated]), 0, 0, seed);

      expect(withUnrelated).toEqual(without);
    });
  });

  it("walks a repeated taken base from that base's own chain, never below it", async () => {
    await withTempDir("anchor-probe-repeat-", async (dir) => {
      const path = join(dir, "file.txt");
      const seed = await fileAnchorSeed(path);
      const baseOfLine2 = lineBaseIndex("y", seed);
      const content = "y\ny\ny\ny\n";

      const fresh = lineHashesAligned(
        content,
        new Map(),
        new Set([idxToHash(baseOfLine2)]),
        0,
        0,
        seed,
      );

      // TODO(#327): each repeated line continues the same stride chain from the shared base.
      const occupied = [baseOfLine2];
      for (const hash of fresh) {
        const expected = idxToHash(probeFrom(baseOfLine2, occupied));
        expect(hash).toBe(expected);
        occupied.push(hashIndex(hash));
      }
    });
  });

  it("keeps the locality on the pure path when a line's base is reserved", async () => {
    await withTempDir("anchor-probe-pure-", async (dir) => {
      const path = join(dir, "file.txt");
      const anchors = await seededHashes(CONTENT, path);
      const seed = await fileAnchorSeed(path);
      const baseOfLine1 = lineBaseIndex("x", seed);

      const fresh = lineHashesPure("x\n", new Set([anchors[0]!]), 0, 0, seed);

      expect(fresh[0]).not.toBe("AAAA");
      expect(fresh[0]).toBe(idxToHash(probeFrom(baseOfLine1, [baseOfLine1])));
    });
  });

  it("keeps the locality in mapStableHashes when a new line's base is reserved", async () => {
    await withTempDir("anchor-probe-stable-map-", async (dir) => {
      const path = join(dir, "file.txt");
      const anchors = await seededHashes(CONTENT, path);
      const seed = await fileAnchorSeed(path);
      const baseOfLine2 = lineBaseIndex("y", seed);

      const fresh = mapStableHashes("", [], "y\n", new Set(), new Set([anchors[1]!]), 0, 0, seed);

      expect(fresh[0]).not.toBe("AAAA");
      expect(fresh[0]).toBe(idxToHash(probeFrom(baseOfLine2, [baseOfLine2])));
    });
  });
  it("amortizes repeated-base probing instead of rescanning the chain from its start", () => {
    const lineCount = 60_000;
    const started = performance.now();
    const hashes = lineHashesPure("y\n".repeat(lineCount), new Set(), 0, 0, 12345);
    const elapsed = performance.now() - started;
    expect(hashes).toHaveLength(lineCount);
    expect(new Set(hashes).size).toBe(lineCount);
    expect(elapsed).toBeLessThan(1000);
  }, 30_000);
});
