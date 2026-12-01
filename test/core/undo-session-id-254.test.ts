/**
 * #254 (the prefactor of #255): the undo row records the session that wrote it, and a write that
 * carries no session leaves the column NULL. Reads and deletes still filter by `path` alone, so the
 * key is carried but never consulted yet.
 */
import { DatabaseSync } from "node:sqlite";
import { beforeAll, describe, expect, it } from "vitest";

import { initHasher } from "../../src/hashline/hash-assign.js";
import { loadHashStore, shutdownHashStore, type InternalHashStore } from "../../src/hash-store.js";
import { saveUndo } from "../../src/undo-edit.js";
import { hashStorePath } from "../../src/store-tenancy.js";
import { getText, setupIntegrationTest, withTempFile } from "../support/fixtures.js";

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
      expect(store.getFileUndo(abs)?.sessionId).toBe(harness.sessionKey);
    });
  });

  it("stores NULL when the write names no session, so the row parses as unowned", async () => {
    await withTempFile("u.txt", "a\nb\n", async ({ path }) => {
      const saved = await saveUndo(path, {
        content: "a\nb\n",
        bom: "",
        originalEnding: "\n",
        hashes: ["H01X", "H02X"],
        resultContent: "a\nB\n",
      });
      expect(saved.persisted).toBe(true);

      const store = (await loadHashStore()) as InternalHashStore;
      expect(store.getFileUndo(path)?.sessionId).toBeUndefined();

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
      const saved = await saveUndo(path, {
        content: "a\nb\n",
        bom: "",
        originalEnding: "\n",
        hashes: ["H01X", "H02X"],
        resultContent: "a\nB\n",
      });
      expect(saved.persisted).toBe(true);
      shutdownHashStore();

      const legacy = new DatabaseSync(hashStorePath());
      try {
        legacy.exec("ALTER TABLE file_undo DROP COLUMN session_id");
      } finally {
        legacy.close();
      }

      const store = (await loadHashStore()) as InternalHashStore;
      const row = store.getFileUndo(path);
      expect(row?.sessionId).toBeUndefined();
      expect(row?.content).toBe("a\nb\n");
    });
  });
});
