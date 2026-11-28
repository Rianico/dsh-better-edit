/**
 * Seeding: a file's anchors are bound to its canonical absolute path.
 *
 * Two files with identical bytes must not share anchor spellings — a stale anchor from one
 * file then names nothing in the other. A symlink and its target are one file, and a pathless
 * caller still gets the documented content-only fallback.
 */
import { mkdtemp, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HASH_RE, initHasher, lineHashes, lineHashesPure } from "../../src/hashline/index.js";
import { seededHashes, seededSeed } from "../support/anchors.js";
import { withTempDir, getWritableTempRoot } from "../support/fixtures.js";

const CONTENT = "alpha\nbeta\ngamma\ndelta\nepsilon\n";

describe("file-scoped seeding", () => {
  it("derives different anchors for identical content at two paths", async () => {
    await withTempDir("anchor-seed-paths-", async (dir) => {
      const a = join(dir, "a.txt");
      const b = join(dir, "b.txt");
      await writeFile(a, CONTENT, "utf-8");
      await writeFile(b, CONTENT, "utf-8");

      const seedA = await seededSeed(a);
      const seedB = await seededSeed(b);
      expect(seedA).not.toBe(seedB);

      const hashesA = await seededHashes(CONTENT, a);
      const hashesB = await seededHashes(CONTENT, b);
      expect(hashesA).toHaveLength(5);
      expect(hashesA).not.toEqual(hashesB);
      for (const hash of [...hashesA, ...hashesB]) expect(HASH_RE.test(hash)).toBe(true);
    });
  });

  it("is what the read path serves for the file", async () => {
    await withTempDir("anchor-seed-served-", async (dir) => {
      const path = join(dir, "file.txt");
      await writeFile(path, CONTENT, "utf-8");
      await initHasher();

      const served = await lineHashes(CONTENT, path);
      expect(served).toEqual(await seededHashes(CONTENT, path));
      expect(served).toEqual(lineHashesPure(CONTENT, new Set(), 0, 0, await seededSeed(path)));
    });
  });

  it("gives a symlink and its target the same anchors", async () => {
    await withTempDir("anchor-seed-link-", async (dir) => {
      const target = join(dir, "target.txt");
      const link = join(dir, "link.txt");
      await writeFile(target, CONTENT, "utf-8");
      await symlink(target, link);

      expect(await seededSeed(link)).toBe(await seededSeed(target));
      expect(await seededHashes(CONTENT, link)).toEqual(await seededHashes(CONTENT, target));
    });
  });

  it("keeps the pathless fallback seed-free and stable", async () => {
    await withTempDir("anchor-seed-pathless-", async (dir) => {
      const other = join(
        await mkdtemp(join(await getWritableTempRoot(), "anchor-seed-x-")),
        "x.txt",
      );
      await initHasher();

      const first = lineHashesPure(CONTENT);
      const second = lineHashesPure(CONTENT);
      expect(first).toEqual(second);
      expect(await seededHashes(CONTENT, other)).not.toEqual(first);
    });
  });
});
