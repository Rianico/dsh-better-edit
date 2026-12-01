/**
 * #256 acceptance: a stale `undo_last_edit` refuses and KEEPS the caller's entry — only a
 * successful revert deletes it. Every case names the acceptance bullet it pins.
 */
import { readFile, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { beforeAll, describe, expect, it } from "vitest";

import { initHasher } from "../../src/hashline/hash-assign.js";
import { hashStorePath } from "../../src/store-tenancy.js";
import { getUndo } from "../../src/undo-edit.js";
import { withWorkspace } from "../../src/workspace-context.js";
import {
  extractHash,
  getText,
  setupIntegrationTestForSession,
  withTempFile,
} from "../support/fixtures.js";

const SESSION_A = "session-a";
const SESSION_B = "session-b";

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

describe("a stale undo keeps the caller's entry (#256)", () => {
  it("A's stale undo refuses, leaves bytes identical and keeps A's entry", async () => {
    await withTempFile("t.txt", "alpha\nbravo\ncharlie\n", async ({ cwd, path }) => {
      const a = setupIntegrationTestForSession(cwd, SESSION_A);
      await readAndEdit(a, "t.txt", "bravo", "BRAVO");
      const b = setupIntegrationTestForSession(cwd, SESSION_B);
      await readAndEdit(b, "t.txt", "BRAVO", "BRAVO-BY-B");

      const before = await readFile(path);
      const refused = await undoText(a, "t.txt");
      expect(refused).toContain("[E_UNDO_STALE]");
      expect(refused.toLowerCase()).toContain(
        "the file changed since your last edit; nothing was written.",
      );
      expect(await readFile(path)).toEqual(before);
      expect(undoRows(cwd, path).map((row) => row.session_id)).toEqual(["session-a", "session-b"]);
      expect(await withWorkspace(cwd, () => getUndo(path, SESSION_A))).toBeDefined();
    });
  });

  it("B's revert makes A's entry usable again", async () => {
    await withTempFile("t.txt", "alpha\nbravo\ncharlie\n", async ({ cwd, path }) => {
      const a = setupIntegrationTestForSession(cwd, SESSION_A);
      await readAndEdit(a, "t.txt", "bravo", "BRAVO");
      const b = setupIntegrationTestForSession(cwd, SESSION_B);
      await readAndEdit(b, "t.txt", "BRAVO", "BRAVO-BY-B");

      expect(await undoText(b, "t.txt")).toContain("Undone last edit on t.txt.");
      expect(await readFile(path, "utf-8")).toBe("alpha\nBRAVO\ncharlie\n");

      expect(await undoText(a, "t.txt")).toContain("Undone last edit on t.txt.");
      expect(await readFile(path, "utf-8")).toBe("alpha\nbravo\ncharlie\n");
    });
  });

  it("a byte-identical write is not a conflict", async () => {
    await withTempFile("t.txt", "alpha\nbravo\ncharlie\n", async ({ cwd, path }) => {
      const a = setupIntegrationTestForSession(cwd, SESSION_A);
      await readAndEdit(a, "t.txt", "bravo", "BRAVO");

      const identical = await readFile(path);
      await writeFile(path, identical);

      expect(await undoText(a, "t.txt")).toContain("Undone last edit on t.txt.");
      expect(await readFile(path, "utf-8")).toBe("alpha\nbravo\ncharlie\n");
    });
  });
});
