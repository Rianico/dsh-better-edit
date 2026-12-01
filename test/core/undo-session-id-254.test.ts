/**
 * #254 (the prefactor of #255): the undo row records the session that wrote it, and a write that
 * carries no session leaves the column NULL. #255 keys the row by `(session_id, path)`, so reads and
 * deletes name the session and an unowned legacy row is never adopted by a real session.
 */
import { DatabaseSync } from "node:sqlite";
import { beforeAll, describe, expect, it } from "vitest";

import { initHasher } from "../../src/hashline/hash-assign.js";
import { loadHashStore, shutdownHashStore, type InternalHashStore } from "../../src/hash-store.js";
import { saveUndo } from "../../src/undo-edit.js";
import { hashStorePath } from "../../src/store-tenancy.js";
import { getText, setupIntegrationTest, withTempFile } from "../support/fixtures.js";

const SESSION = "test-session";

type Harness = ReturnType<typeof setupIntegrationTest>;

beforeAll(async () => {
  await initHasher();
});

/** Read once, then apply one edit, so the tool's write lands an undo row. */
async function applyOneEdit(harness: Harness): Promise<void> {
  const served = await harness.readTool.execute("read", { path: "t.txt" });
  const row = getText(served)
    .split("\n")
    .find((line) => line.includes("│b"));
  if (row === undefined) throw new Error("read did not serve line b");
  const hash = row.split("│")[0];
  if (hash === undefined) throw new Error("served row carried no anchor");
  await harness.editTool.execute("edit", {
    path: "t.txt",
    edits: [[hash, hash, "B"]],
  });
}

describe("undo session id (#254)", () => {
  it("stores the editing session's key on the undo row an edit writes", async () => {
    await withTempFile("t.txt", "a\nb\nc\n", async ({ cwd }) => {
      const harness = setupIntegrationTest(cwd);
      await applyOneEdit(harness);

      const abs = await harness.io.resolve("t.txt", cwd, new AbortController().signal);
      const store = (await loadHashStore(cwd)) as InternalHashStore;
      expect(store.getFileUndo(abs, harness.sessionKey)?.sessionId).toBe(harness.sessionKey);
    });
  });

  it("stores NULL when the write names no session, so the row parses as unowned", async () => {
    await withTempFile("u.txt", "a\nb\n", async ({ path }) => {
      const store = (await loadHashStore()) as InternalHashStore;
      store.writeUndo(path, {
        content: "a\nb\n",
        bom: "",
        ending: "\n",
        hashes: ["H01X", "H02X"],
        resultContent: "a\nB\n",
        snapshotHash: null,
        sessionId: null,
      });
      expect(store.getFileUndo(path, SESSION)).toBeUndefined();

      const db = new DatabaseSync(hashStorePath());
      try {
        const row = db.prepare("SELECT session_id AS v FROM file_undo WHERE path = ?").get(path) as
          | { v: string | null }
          | undefined;
        expect(row?.v).toBeNull();
      } finally {
        db.close();
      }
    });
  });

  it("adds the column to a legacy store and reads its rows back as unowned", async () => {
    await withTempFile("legacy.txt", "a\nb\n", async ({ path }) => {
      await saveUndo(
        path,
        {
          content: "a\nb\n",
          bom: "",
          originalEnding: "\n",
          hashes: ["H01X", "H02X"],
          resultContent: "a\nB\n",
        },
        SESSION,
      );
      shutdownHashStore();

      const legacy = new DatabaseSync(hashStorePath());
      try {
        legacy.exec(
          "ALTER TABLE file_undo RENAME TO file_undo_current;" +
            "CREATE TABLE file_undo (" +
            "path TEXT PRIMARY KEY, content TEXT NOT NULL, bom TEXT NOT NULL, " +
            "ending TEXT NOT NULL, hashes TEXT NOT NULL, result_content TEXT NOT NULL, " +
            "snapshot_hash TEXT, effective_ending TEXT, pre_image_mixed INTEGER, " +
            "migrated_from TEXT, migrated_from_bom INTEGER, updated_at INTEGER NOT NULL);" +
            "INSERT INTO file_undo (path, content, bom, ending, hashes, result_content, " +
            "snapshot_hash, effective_ending, pre_image_mixed, migrated_from, " +
            "migrated_from_bom, updated_at) SELECT path, content, bom, ending, hashes, " +
            "result_content, snapshot_hash, effective_ending, pre_image_mixed, migrated_from, " +
            "migrated_from_bom, updated_at FROM file_undo_current;" +
            "DROP TABLE file_undo_current;",
        );
      } finally {
        legacy.close();
      }

      const store = (await loadHashStore()) as InternalHashStore;
      expect(store.getFileUndo(path, SESSION)).toBeUndefined();

      const check = new DatabaseSync(hashStorePath());
      try {
        const row = check.prepare("SELECT content AS v FROM file_undo WHERE path = ?").get(path) as
          | { v: string }
          | undefined;
        expect(row?.v).toBe("a\nb\n");
      } finally {
        check.close();
      }
    });
  });
});
