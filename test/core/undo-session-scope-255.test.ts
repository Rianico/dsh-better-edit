/**
 * #255 acceptance: the undo row is keyed by `(session_id, path)`, so an undo reverts only the edit
 * its own session made. Every case names the acceptance bullet it pins.
 */
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { beforeAll, describe, expect, it } from "vitest";

import { initHasher } from "../../src/hashline/hash-assign.js";
import { loadHashStore, shutdownHashStore } from "../../src/hash-store.js";
import { snapshotHashFor } from "../../src/snapshot-store/lineage-store.js";
import { hashStorePath } from "../../src/store-tenancy.js";
import {
  extractHash,
  getText,
  setupIntegrationTestForSession,
  withTempFile,
} from "../support/fixtures.js";

const SESSION_A = "session-a";
const SESSION_B = "session-b";
const SESSION_C = "session-c";

type Harness = ReturnType<typeof setupIntegrationTestForSession>;

beforeAll(async () => {
  await initHasher();
});

/** Read once as this session, then edit the served line, so the tool writes that session's row. */
async function readAndEdit(
  harness: Harness,
  path: string,
  from: string,
  to: string,
): Promise<void> {
  const served = await harness.readTool.execute("read", { path });
  const row = getText(served)
    .split("\n")
    .find((line) => line.includes(`│${from}`));
  if (row === undefined) throw new Error(`read did not serve line ${from}`);
  const anchor = extractHash(row);
  const result = await harness.editTool.execute("edit", {
    path,
    edits: [[anchor, anchor, to]],
  });
  expect(getText(result)).not.toContain("[E_");
}

/** The `(session_id, path)` rows for one path, read from a second connection. */
function undoRows(cwd: string, path: string): Array<{ session_id: string | null; path: string }> {
  const db = new DatabaseSync(hashStorePath(cwd));
  try {
    return db
      .prepare("SELECT session_id, path FROM file_undo WHERE path = ? ORDER BY session_id")
      .all(path) as Array<{ session_id: string | null; path: string }>;
  } finally {
    db.close();
  }
}

async function undoText(harness: Harness, path: string): Promise<string> {
  return getText(await harness.undoTool.execute("undo_last_edit", { path }));
}

describe("undo session scope (#255)", () => {
  it("A's undo reverts A's edit (owner match)", async () => {
    await withTempFile("t.txt", "alpha\nbravo\ncharlie\n", async ({ cwd, path }) => {
      const a = setupIntegrationTestForSession(cwd, SESSION_A);
      await readAndEdit(a, "t.txt", "bravo", "BRAVO");
      expect(await readFile(path, "utf-8")).toBe("alpha\nBRAVO\ncharlie\n");

      expect(await undoText(a, "t.txt")).toContain("Undone last edit on t.txt.");

      expect(await readFile(path, "utf-8")).toBe("alpha\nbravo\ncharlie\n");
    });
  });

  it("B's edit shadows A: A's undo refuses and B's undo reverts B's edit", async () => {
    await withTempFile("t.txt", "alpha\nbravo\ncharlie\n", async ({ cwd, path }) => {
      const a = setupIntegrationTestForSession(cwd, SESSION_A);
      await readAndEdit(a, "t.txt", "bravo", "BRAVO");
      const b = setupIntegrationTestForSession(cwd, SESSION_B);
      await readAndEdit(b, "t.txt", "BRAVO", "BRAVO-BY-B");
      expect(await readFile(path, "utf-8")).toBe("alpha\nBRAVO-BY-B\ncharlie\n");

      expect(undoRows(cwd, path).map((row) => row.session_id)).toEqual(["session-a", "session-b"]);

      const refused = await undoText(a, "t.txt");
      expect(refused).toContain("[E_UNDO_STALE]");
      expect(refused.toLowerCase()).toContain(
        "the file changed since your last edit; nothing was written.",
      );
      expect(await readFile(path, "utf-8")).toBe("alpha\nBRAVO-BY-B\ncharlie\n");

      expect(await undoText(b, "t.txt")).toContain("Undone last edit on t.txt.");
      expect(await readFile(path, "utf-8")).toBe("alpha\nBRAVO\ncharlie\n");
    });
  });

  it("a session with no entry gets no history", async () => {
    await withTempFile("t.txt", "alpha\nbravo\ncharlie\n", async ({ cwd, path }) => {
      const a = setupIntegrationTestForSession(cwd, SESSION_A);
      await readAndEdit(a, "t.txt", "bravo", "BRAVO");
      const c = setupIntegrationTestForSession(cwd, SESSION_C);

      const text = await undoText(c, "t.txt");
      expect(text).toContain("No undo history for t.txt.");
      expect(text).not.toContain("[E_");

      expect(await readFile(path, "utf-8")).toBe("alpha\nBRAVO\ncharlie\n");
      expect(undoRows(cwd, path).map((row) => row.session_id)).toEqual(["session-a"]);
    });
  });

  it("the same session key resolves after a restart", async () => {
    await withTempFile("t.txt", "alpha\nbravo\ncharlie\n", async ({ cwd, path }) => {
      const a = setupIntegrationTestForSession(cwd, SESSION_A);
      await readAndEdit(a, "t.txt", "bravo", "BRAVO");
      shutdownHashStore();

      expect(await undoText(a, "t.txt")).toContain("Undone last edit on t.txt.");

      expect(await readFile(path, "utf-8")).toBe("alpha\nbravo\ncharlie\n");
    });
  });

  it("a legacy (NULL, path) row is never adopted; the next edit writes a fresh owned row", async () => {
    await withTempFile("t.txt", "alpha\nbravo\n", async ({ cwd, path }) => {
      const store = await loadHashStore(cwd);
      store.writeUndo(path, {
        content: "older\n",
        bom: "",
        ending: "\n",
        hashes: ["H01X"],
        resultContent: "alpha\nbravo\n",
        snapshotHash: snapshotHashFor("older\n"),
        sessionId: null,
      });

      const a = setupIntegrationTestForSession(cwd, SESSION_A);
      expect(await undoText(a, "t.txt")).toContain("No undo history for t.txt.");
      expect(undoRows(cwd, path)).toEqual([{ session_id: null, path }]);

      await readAndEdit(a, "t.txt", "bravo", "BRAVO");
      expect(undoRows(cwd, path).map((row) => row.session_id)).toEqual([null, "session-a"]);

      expect(await undoText(a, "t.txt")).toContain("Undone last edit on t.txt.");
      expect(await readFile(path, "utf-8")).toBe("alpha\nbravo\n");
      expect(undoRows(cwd, path)).toEqual([{ session_id: null, path }]);
    });
  });
});
