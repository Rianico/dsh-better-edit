/**
 * Anchor generation 3: the epoch key moves to `4:3:`.
 *
 * Generation 3 is width 4 + all-digit reservation + file-scoped seeding. A row written under
 * `4:2` names an anchor that no longer means what it says, so the store reclaims it at open:
 * the snapshot, its lineage, its leases, the served mirror and the undo pin are deleted, never
 * replayed. A 3-char anchor row is likewise dead evidence.
 */
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ANCHOR_GENERATION, CANON_VERSION, contentChecksum } from "../../src/hashline/index.js";
import { loadHashStore, shutdownHashStore } from "../../src/hash-store.js";
import { snapshotEpochKey, snapshotEpochPrefix } from "../../src/snapshot-store/epoch.js";
import { snapshotHashFor } from "../../src/snapshot-store/lineage-store.js";
import { hashStorePath } from "../../src/store-tenancy.js";
import { withTempDir } from "../support/fixtures.js";
import { packedLineageBlob } from "../support/packed-lineage.js";

const SESSION = "test-session";

const CONTENT = "alpha\n";

/** The generation-2 epoch (width 3, content-only seeding) — what the width-4 move must reclaim. */
const PRE_WIDTH_4_GENERATION = 2;

function priorGenerationPin(checksum: string): string {
  return `${CANON_VERSION}:${PRE_WIDTH_4_GENERATION}:${checksum}`;
}

describe("anchor generation 3", () => {
  it("pins the generation and the epoch key it produces", () => {
    expect(ANCHOR_GENERATION).toBe(3);
    expect(snapshotEpochKey()).toBe("4:3");
    expect(snapshotEpochPrefix()).toBe("4:3:");
  });

  it("reclaims prior-generation and 3-char anchor rows at store open", async () => {
    await withTempDir("anchor-generation-3-", async () => {
      const storePath = hashStorePath();
      await loadHashStore();
      shutdownHashStore();

      const foreign = priorGenerationPin(contentChecksum("foreign\n"));
      const now = Date.now();
      const raw = new DatabaseSync(storePath);
      try {
        raw.prepare("DELETE FROM meta WHERE key = 'anchor_generation'").run();
        raw.exec("PRAGMA foreign_keys = OFF");
        raw
          .prepare(
            "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, lineage) VALUES (?, ?, 1, ?, 1, ?)",
          )
          .run("/foreign.ts", foreign, now, packedLineageBlob(["AAAA"], [1], [11], [null]));
        raw
          .prepare(
            "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, served_snapshot_hash, served_line_number, updated_at) VALUES ('s1', '/foreign.ts', 'AAAA', 1, '11', ?, 1, ?)",
          )
          .run(foreign, now);
        raw
          .prepare(
            "INSERT INTO served_session_meta (session_id, file_path, hashes, updated_at) VALUES ('s1', '/foreign.ts', ?, ?)",
          )
          .run(JSON.stringify(["AAAA"]), now);
        raw
          .prepare(
            "INSERT INTO file_undo (path, content, bom, ending, hashes, result_content, snapshot_hash, updated_at) VALUES (?, ?, '', '\\n', ?, 'beta\\n', ?, ?)",
          )
          .run("/foreign.ts", CONTENT, JSON.stringify(["AAAA"]), foreign, now);
      } finally {
        raw.close();
      }

      await loadHashStore();
      shutdownHashStore();

      const after = new DatabaseSync(storePath);
      try {
        const count = (sql: string): number =>
          Number((after.prepare(sql).get() as { n: number }).n);

        expect(count("SELECT COUNT(*) AS n FROM file_snapshots")).toBe(0);
        expect(count("SELECT COUNT(*) AS n FROM file_snapshots WHERE lineage IS NOT NULL")).toBe(0);
        expect(
          count(
            "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'line_lineage'",
          ),
        ).toBe(0);
        expect(count("SELECT COUNT(*) AS n FROM served_leases")).toBe(0);
        expect(count("SELECT COUNT(*) AS n FROM served_session_meta")).toBe(0);
        expect(count("SELECT COUNT(*) AS n FROM file_undo")).toBe(0);
        expect(
          (
            after.prepare("SELECT value FROM meta WHERE key = 'anchor_generation'").get() as
              | { value: string }
              | undefined
          )?.value,
        ).toBe(snapshotEpochKey());
      } finally {
        after.close();
      }
    });
  });

  it("rejects a 3-char anchor as a stored snapshot's hash list", async () => {
    await withTempDir("anchor-generation-3-shape-", async (dir) => {
      const path = join(dir, "file.txt");
      try {
        const store = await loadHashStore();
        expect(() =>
          store.upsertSnapshot(path, contentChecksum(CONTENT), 1, ["AAA"], CONTENT),
        ).toThrow(/anchor must be 4 ASCII characters/);
        expect(store.getSnapshot(path, CONTENT, false)).toBeUndefined();
      } finally {
        shutdownHashStore();
      }
    });
  });

  it("refuses a 3-character undo row at the current epoch", async () => {
    await withTempDir("anchor-generation-3-undo-", async (dir) => {
      const path = join(dir, "file.txt");
      const storePath = hashStorePath();
      const store = await loadHashStore();
      store.writeUndo(path, {
        content: CONTENT,
        bom: "",
        ending: "\n",
        hashes: ["AAA"],
        resultContent: "beta\n",
        snapshotHash: snapshotHashFor(CONTENT),
        sessionId: SESSION,
      });
      expect(store.getUndo(path, SESSION)).toBeUndefined();
      shutdownHashStore();

      const raw = new DatabaseSync(storePath);
      try {
        const row = raw.prepare("SELECT COUNT(*) AS n FROM file_undo").get() as { n: number };
        expect(Number(row.n)).toBe(0);
      } finally {
        raw.close();
      }

      const reopened = await loadHashStore();
      expect(reopened.getUndo(path, SESSION)).toBeUndefined();
      shutdownHashStore();
    });
  });
});
