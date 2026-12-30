import { beforeAll, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { loadHashStore, type InternalHashStore } from "../../src/hash-store.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import { readView } from "../../src/file-view.js";
import { localIO } from "../../src/fs-bridge.js";
import { hashStorePath } from "../../src/store-tenancy.js";
import { snapshotHashFor } from "../../src/snapshot-store/lineage-store.js";
import { withTempFile } from "../support/fixtures.js";
import { seededHashes } from "../support/anchors.js";

beforeAll(async () => {
  await initHasher();
});

interface SnapshotRow {
  snapshot_id: number;
  snapshot_hash: string;
  stat_key: string | null;
}

function snapshotRows(path: string): SnapshotRow[] {
  const raw = new DatabaseSync(hashStorePath());
  try {
    return raw
      .prepare(
        "SELECT snapshot_id, snapshot_hash, stat_key FROM file_snapshots WHERE path = ? " +
          "ORDER BY snapshot_id",
      )
      .all(path) as unknown as SnapshotRow[];
  } finally {
    raw.close();
  }
}

describe("stat-identity adoption on an authoritative read", () => {
  it("stamps stat_key on an unchanged read and reuses the single snapshot row", async () => {
    const content = "alpha\nbeta\ngamma\n";
    await withTempFile("stat-adopt.txt", content, async ({ cwd }) => {
      const io = localIO();
      const first = await readView(io, "stat-adopt.txt", cwd, {});
      const path = first.absolutePath;
      const statKey = first.statKey;
      expect(statKey).toBeTypeOf("string");
      expect(first.hashes).toEqual(await seededHashes(content, path));

      const afterFirst = snapshotRows(path);
      expect(afterFirst).toHaveLength(1);
      expect(afterFirst[0]!.snapshot_hash).toBe(snapshotHashFor(content));
      expect(afterFirst[0]!.stat_key).toBe(statKey);

      const second = await readView(io, "stat-adopt.txt", cwd, {});
      expect(second.statKey).toBe(statKey);
      expect(second.hashes).toEqual(first.hashes);

      const afterSecond = snapshotRows(path);
      expect(afterSecond).toHaveLength(1);
      expect(afterSecond[0]!.snapshot_id).toBe(afterFirst[0]!.snapshot_id);
      expect(afterSecond[0]!.snapshot_hash).toBe(afterFirst[0]!.snapshot_hash);
      expect(afterSecond[0]!.stat_key).toBe(statKey);
    });
  });

  it("falls back on a wrong-canon stat hit and never serves the stale anchors", async () => {
    const actual = "alpha\nbeta\ngamma\n";
    const stale = "stale one\nstale two\nstale three\n";
    await withTempFile("stat-mismatch.txt", actual, async ({ cwd }) => {
      const io = localIO();
      const absolutePath = await io.resolve("stat-mismatch.txt", cwd);
      const statKey = await io.statVersion(absolutePath);
      expect(statKey).toBeDefined();
      const staleHashes = await seededHashes(stale, absolutePath);
      const store = (await loadHashStore()) as InternalHashStore;
      store.commitSnapshot({
        path: absolutePath,
        content: stale,
        hashes: staleHashes,
        statKey: statKey!,
      });
      expect(store.statSnapshotFor(absolutePath, statKey!)?.anchors()).toEqual(staleHashes);

      const view = await readView(io, "stat-mismatch.txt", cwd, {});
      expect(view.statKey).toBe(statKey);
      expect(view.hashes).not.toEqual(staleHashes);
      for (const anchor of staleHashes) expect(view.hashes).not.toContain(anchor);

      const materialized = store.getSnapshotView(absolutePath, actual);
      expect(materialized).toBeDefined();
      expect(materialized?.anchors()).toEqual(view.hashes);
      expect(store.statSnapshotFor(absolutePath, statKey!)?.anchors()).toEqual(view.hashes);
    });
  });

  it("leaves stat_key NULL on an edit-style commit with no statKey", async () => {
    const content = "alpha\nbeta\n";
    await withTempFile("commit-no-stat.txt", content, async ({ cwd }) => {
      const io = localIO();
      const absolutePath = await io.resolve("commit-no-stat.txt", cwd);
      const statKey = await io.statVersion(absolutePath);
      expect(statKey).toBeDefined();
      const store = (await loadHashStore()) as InternalHashStore;
      const hashes = await seededHashes(content, absolutePath);
      store.commitSnapshot({ path: absolutePath, content, hashes });

      const rows = snapshotRows(absolutePath);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.stat_key).toBeNull();
      expect(store.statSnapshotFor(absolutePath, statKey!)).toBeUndefined();
    });
  });
});
