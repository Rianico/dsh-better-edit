/**
 * ADR-0069 retarget evidence at the tool seam: one injected fs adapter records every canonical
 * lstat and one mutable clock drives the memo's TTL. Case 1 is a detectable retarget (different
 * inode, past TTL) that refuses as a seed transition. Case 2 is the G1 hardlink companion: within
 * the TTL both sides serve the same stale canonical and the edit applies; past the TTL the path
 * seed changes and it refuses. Case 3 shows tenancy (sync, unmemoized) diverging from
 * canonicalAsync, and case 4 pins the warm edit's lstat count to the canonical path only.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  link,
  lstat as realLstat,
  mkdir,
  readFile,
  readlink as realReadlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { initHasher } from "../../src/hashline/index.js";
import {
  canonicalAsync,
  resetCanonicalPathMemoForTests,
  setCanonicalPathMemoOptionsForTests,
  type CanonicalAsyncFs,
} from "../../src/canonical-path.js";
import { CANONICAL_PATH_MEMO_TTL_MS } from "../../src/constants.js";
import { tenancyFor } from "../../src/store-tenancy.js";
import { codeOf } from "../../src/utils.js";
import { seededHashes } from "../support/anchors.js";
import { getText, setupIntegrationTest, withTempDir } from "../support/fixtures.js";

type Harness = ReturnType<typeof setupIntegrationTest>;
type Rows = Array<{ hash: string; content: string }>;

const CONTENT_A = "const alpha = 1;\nconst beta = 2;\nconst gamma = 3;\n";
const CONTENT_B = "const delta = 1;\nconst epsilon = 2;\nconst zeta = 3;\n";
const EDITED_A = "const alpha = 9;\nconst beta = 2;\nconst gamma = 3;\n";

// Ref: docs/adr/0069-memoize-the-canonical-path-with-dev-ino-validation.md — warm edit = 1 io.resolve + 4 fileSnap + 2 lineHashes (the reused finalize no longer re-threads the seed) + 1 writeAtomic resolveTarget = 8 lstats on the canonical file.
const WARM_EDIT_LSTAT_CALLS = 8;

beforeAll(async () => {
  await initHasher();
});

afterEach(() => {
  setCanonicalPathMemoOptionsForTests(undefined);
  resetCanonicalPathMemoForTests();
});

interface Instrument {
  lstatCalls: string[];
  advancePastTtl: () => void;
  resetClock: () => void;
}

function installInstrument(): Instrument {
  const lstatCalls: string[] = [];
  let current = 1_000;
  const now = (): number => current;
  const fs: CanonicalAsyncFs = {
    async lstat(path) {
      lstatCalls.push(path);
      return realLstat(path);
    },
    readlink: (path) => realReadlink(path),
  };
  setCanonicalPathMemoOptionsForTests({ fs, now });
  return {
    lstatCalls,
    advancePastTtl() {
      current += CANONICAL_PATH_MEMO_TTL_MS + 1;
    },
    resetClock() {
      current = 1_000;
    },
  };
}

async function servedRows(harness: Harness, path: string): Promise<Rows> {
  const res = await harness.readTool.execute("read", { path });
  const rows: Rows = [];
  for (const line of getText(res).split("\n")) {
    const sep = line.indexOf("│");
    if (sep === -1) continue;
    rows.push({ hash: line.slice(0, sep), content: line.slice(sep + 1) });
  }
  return rows;
}

function anchorFor(rows: Rows, target: string): string {
  const row = rows.find((r) => r.content === target);
  expect(row, `served rows did not contain ${JSON.stringify(target)}`).toBeDefined();
  return row!.hash;
}

async function editOne(
  harness: Harness,
  file: string,
  anchor: string,
  replacement: string,
): Promise<{ error?: unknown; code?: string; message: string }> {
  try {
    await harness.editTool.execute("edit", {
      file,
      edits: [{ anchor_from: anchor, anchor_to: anchor, text: replacement }],
    });
    return { message: "" };
  } catch (error) {
    return {
      error,
      code: codeOf(error),
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

interface Fixture {
  linkPath: string;
  targetA: string;
  targetB: string;
  harness: Harness;
}

async function setupFixture(dir: string): Promise<Fixture> {
  const realDir = join(dir, "real");
  await mkdir(realDir, { recursive: true });
  const targetA = join(realDir, "target-a.txt");
  const targetB = join(realDir, "target-b.txt");
  const linkPath = join(dir, "link.txt");
  await writeFile(targetA, CONTENT_A, "utf-8");
  await writeFile(targetB, CONTENT_B, "utf-8");
  await symlink("real/target-a.txt", linkPath);
  return { linkPath, targetA, targetB, harness: setupIntegrationTest(dir) };
}

async function retarget(linkPath: string, target: string): Promise<void> {
  await rm(linkPath);
  await symlink(target, linkPath);
}

describe("canonical-path memo retarget at the tool seam", () => {
  it("a different-inode retarget past the TTL is refused as a stale anchor", async () => {
    await withTempDir("adr69-retarget-", async (dir) => {
      const { linkPath, targetA, targetB, harness } = await setupFixture(dir);
      const { advancePastTtl } = installInstrument();

      const rows = await servedRows(harness, "link.txt");
      expect(rows.map((row) => row.hash)).toEqual(
        await seededHashes(CONTENT_A, join(dir, "real", "target-a.txt")),
      );
      const anchor = anchorFor(rows, "const alpha = 1;");

      await retarget(linkPath, "real/target-b.txt");
      advancePastTtl();

      const refused = await editOne(harness, "link.txt", anchor, "const alpha = 9;");
      expect(refused.error, "a seed transition must refuse the stale anchor").toBeDefined();
      expect(refused.code).toBe("E_STALE_ANCHOR");
      expect(refused.message).toContain("[E_STALE_ANCHOR]");
      expect(refused.message).toContain(anchor);

      expect(await readFile(targetA, "utf-8")).toBe(CONTENT_A);
      expect(await readFile(targetB, "utf-8")).toBe(CONTENT_B);
    });
  });

  it("a same-inode hardlink retarget (G1) applies inside the TTL and refuses past it", async () => {
    await withTempDir("adr69-retarget-", async (dir) => {
      const { linkPath, targetA, targetB, harness } = await setupFixture(dir);
      const aliasA = join(dir, "real", "alias-a.txt");
      await link(targetA, aliasA);
      const [statA, statAlias] = await Promise.all([realLstat(targetA), realLstat(aliasA)]);
      expect(statAlias.dev).toBe(statA.dev);
      expect(statAlias.ino).toBe(statA.ino);

      const { advancePastTtl, resetClock } = installInstrument();

      const rows = await servedRows(harness, "link.txt");
      expect(rows.map((row) => row.hash)).toEqual(await seededHashes(CONTENT_A, targetA));
      const anchor = anchorFor(rows, "const alpha = 1;");

      await retarget(linkPath, "real/alias-a.txt");
      const applied = await editOne(harness, "link.txt", anchor, "const alpha = 9;");
      expect(
        applied.error,
        `a stale-coherent G1 edit inside the TTL must apply (${applied.code ?? "no code"})`,
      ).toBeUndefined();
      expect(await readFile(targetA, "utf-8")).toBe(EDITED_A);
      expect(await readFile(aliasA, "utf-8")).toBe(EDITED_A);
      expect(await readFile(targetB, "utf-8")).toBe(CONTENT_B);

      resetCanonicalPathMemoForTests();
      resetClock();
      await retarget(linkPath, "real/target-a.txt");
      const reread = await servedRows(harness, "link.txt");
      expect(reread.map((row) => row.hash)).toEqual(await seededHashes(EDITED_A, targetA));
      const editedAnchor = anchorFor(reread, "const alpha = 9;");

      await retarget(linkPath, "real/alias-a.txt");
      advancePastTtl();
      const refused = await editOne(harness, "link.txt", editedAnchor, "const alpha = 7;");
      expect(refused.error, "TTL expiry is a seed transition and must refuse").toBeDefined();
      expect(refused.code).toBe("E_STALE_ANCHOR");
      expect(refused.message).toContain("[E_STALE_ANCHOR]");
      expect(refused.message).toContain(editedAnchor);

      expect(await readFile(targetA, "utf-8")).toBe(EDITED_A);
      expect(await readFile(aliasA, "utf-8")).toBe(EDITED_A);
      expect(await readFile(targetB, "utf-8")).toBe(CONTENT_B);
    });
  });

  it("tenancy sees the retarget immediately while the memo serves the stale canonical", async () => {
    await withTempDir("adr69-retarget-", async (dir) => {
      const ws = join(dir, "ws");
      const ws2 = join(dir, "ws2");
      await mkdir(ws);
      await mkdir(ws2);
      const wsLink = join(dir, "ws-link");
      await symlink("ws", wsLink);
      installInstrument();

      const tenancyA = tenancyFor(wsLink);
      expect(tenancyA.mode).toBe("central");
      expect(tenancyA.canonical).toBe(ws);
      expect(await canonicalAsync(wsLink)).toBe(ws);

      await retarget(wsLink, "ws2");

      const tenancyB = tenancyFor(wsLink);
      expect(tenancyB.mode).toBe("central");
      expect(tenancyB.canonical).toBe(ws2);
      expect(tenancyB.canonical).not.toBe(tenancyA.canonical);
      expect(tenancyB.dir).not.toBe(tenancyA.dir);
      expect(await canonicalAsync(wsLink)).toBe(ws);
    });
  });

  it("a warm edit records one lstat per canonicalAsync call on the canonical path only", async () => {
    await withTempDir("adr69-retarget-", async (dir) => {
      const { targetA, targetB, harness } = await setupFixture(dir);
      const aliasA = join(dir, "real", "alias-a.txt");
      await link(targetA, aliasA);
      const { lstatCalls } = installInstrument();

      const rows = await servedRows(harness, "link.txt");
      const anchor = anchorFor(rows, "const alpha = 1;");
      lstatCalls.length = 0;

      const applied = await editOne(harness, "link.txt", anchor, "const alpha = 9;");
      expect(applied.error, `warm edit must apply (${applied.code ?? "no code"})`).toBeUndefined();
      expect(await readFile(targetA, "utf-8")).toBe(EDITED_A);
      expect(await readFile(aliasA, "utf-8")).toBe(EDITED_A);
      expect(await readFile(targetB, "utf-8")).toBe(CONTENT_B);

      expect(lstatCalls.length).toBeGreaterThan(0);
      expect(lstatCalls).toHaveLength(WARM_EDIT_LSTAT_CALLS);
      for (const path of lstatCalls) {
        expect(path).toBe(join(dir, "real", "target-a.txt"));
      }
    });
  });
});
