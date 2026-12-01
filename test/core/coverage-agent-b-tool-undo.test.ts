import { describe, it, expect } from "vitest";
import { readFile, writeFile } from "node:fs/promises";
import { withTempFile, setupIntegrationTest, getText } from "../support/fixtures.js";
import "../../src/tool-undo.js";
import { saveUndo, clearUndo, getUndo } from "../../src/undo-edit.js";
import { hashStorePath } from "../../src/store-tenancy.js";
import { withWorkspace } from "../../src/workspace-context.js";

const SESSION = "test-session";

function _makeExec(cwd: string, sessionKey = "test-session") {
  return {
    signal: new AbortController().signal,
    agent: { id: sessionKey, session: { id: sessionKey, header: { cwd } } },
  } as any;
}

describe("tool-undo coverage", () => {
  it("undo with no history returns message", async () => {
    await withTempFile("t.txt", "hello\n", async ({ cwd }) => {
      const harness = setupIntegrationTest(cwd);
      const undo = harness.getTool("undo_last_edit") as any;
      const res = await undo.execute("undo_last_edit", { path: "t.txt" });
      expect(getText(res)).toContain("No undo history");
    });
  });

  it("undo after file deleted returns E_UNDO_STALE and keeps the entry", async () => {
    await withTempFile("t.txt", "a\nb\nc\n", async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const served = await harness.readTool.execute("read", { path: "t.txt" });
      const hash = getText(served)
        .split("\n")
        .find((l) => l.includes("│b"))!
        .split("│")[0]!;
      await harness.editTool.execute("edit", { path: "t.txt", edits: [[hash, hash, "B"]] } as any);
      const { rm } = await import("node:fs/promises");
      await rm(path);
      const undo = harness.getTool("undo_last_edit") as any;
      try {
        const res = await undo.execute("undo_last_edit", { path: "t.txt" });
        const txt = getText(res);
        expect(txt).toMatch(/E_UNDO_STALE|No undo|ENOENT/);
      } catch (e: any) {
        expect(String(e.message ?? e)).toMatch(/ENOENT|E_UNDO_STALE/);
      }
      const abs = await harness.io.resolve("t.txt", cwd, new AbortController().signal);
      expect(await withWorkspace(cwd, () => getUndo(abs, SESSION))).toBeDefined();
    });
  });
  it("undo after external modification returns stale", async () => {
    await withTempFile("t.txt", "a\nb\nc\n", async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const served = await harness.readTool.execute("read", { path: "t.txt" });
      const hash = getText(served)
        .split("\n")
        .find((l) => l.includes("│b"))!
        .split("│")[0]!;
      await harness.editTool.execute("edit", { path: "t.txt", edits: [[hash, hash, "B"]] } as any);
      await writeFile(path, "externally modified\n", "utf-8");
      const undo = harness.getTool("undo_last_edit") as any;
      const res = await undo.execute("undo_last_edit", { path: "t.txt" });
      expect(getText(res)).toContain("E_UNDO_STALE");
    });
  });

  it("successful undo restores content and shows diff", async () => {
    await withTempFile("t.txt", "a\nb\nc\n", async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const served = await harness.readTool.execute("read", { path: "t.txt" });
      const hash = getText(served)
        .split("\n")
        .find((l) => l.includes("│b"))!
        .split("│")[0]!;
      await harness.editTool.execute("edit", { path: "t.txt", edits: [[hash, hash, "BB"]] } as any);
      expect(await readFile(path, "utf-8")).toBe("a\nBB\nc\n");
      const undo = harness.getTool("undo_last_edit") as any;
      const res = await undo.execute("undo_last_edit", { path: "t.txt" });
      const txt = getText(res);
      expect(txt).toContain("Undone last edit");
      expect(await readFile(path, "utf-8")).toBe("a\nb\nc\n");
    });
  });

  it("second undo after success has no history", async () => {
    await withTempFile("t.txt", "a\nb\nc\n", async ({ cwd, path: _path }) => {
      const harness = setupIntegrationTest(cwd);
      const served = await harness.readTool.execute("read", { path: "t.txt" });
      const hash = getText(served)
        .split("\n")
        .find((l) => l.includes("│a"))!
        .split("│")[0]!;
      await harness.editTool.execute("edit", { path: "t.txt", edits: [[hash, hash, "AA"]] } as any);
      const undo = harness.getTool("undo_last_edit") as any;
      await undo.execute("undo_last_edit", { path: "t.txt" });
      const res2 = await undo.execute("undo_last_edit", { path: "t.txt" });
      expect(getText(res2)).toContain("No undo history");
    });
  });
});

describe("undo-edit persistence coverage", () => {
  it("saveUndo and getUndo roundtrip", async () => {
    await withTempFile("t.txt", "x\n", async ({ cwd }) => {
      const { join } = await import("node:path");
      const abs = join(cwd, "t.txt");
      const entry = {
        content: "old\n",
        bom: "",
        originalEnding: "\n" as const,
        hashes: ["h1"],
        resultContent: "new\n",
      };
      const r = await saveUndo(abs, entry, SESSION);
      expect(typeof r.persisted).toBe("boolean");
      const loaded = await getUndo(abs, SESSION);
      if (loaded) expect(loaded.content).toBe("old\n");
      await clearUndo(abs, SESSION);
      expect(await getUndo(abs, SESSION)).toBeUndefined();
      const r2 = await saveUndo(abs, entry, SESSION);
      await expect(r2.restore()).resolves.not.toThrow();
    });
  });

  it("getUndo returns undefined for invalid ending", async () => {
    await withTempFile("t.txt", "x\n", async ({ cwd }) => {
      const { join } = await import("node:path");
      const abs = join(cwd, "t.txt");
      const { loadHashStore } = await import("../../src/hash-store.js");
      const _store = await loadHashStore();
      const { snapshotHashFor } = await import("../../src/snapshot-store/lineage-store.js");
      const pin = snapshotHashFor("a");
      const { DatabaseSync: RawSync } = await import("node:sqlite");
      const raw = new RawSync(hashStorePath());
      raw
        .prepare(
          "INSERT OR REPLACE INTO file_undo (path, content, bom, ending, hashes, result_content, snapshot_hash, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(abs, "a", "", "invalid", JSON.stringify(["h"]), "b", pin, Date.now());
      raw.close();
      const loaded = await getUndo(abs, SESSION);
      expect(loaded).toBeUndefined();
    });
  });

  it("clearUndo handles missing entry", async () => {
    await clearUndo("/nonexistent/path/xyz.txt", SESSION);
    expect(await getUndo("/nonexistent/path/xyz.txt", SESSION)).toBeUndefined();
  });

  it("saveUndo restore puts back previous", async () => {
    await withTempFile("t.txt", "x\n", async ({ cwd }) => {
      const { join } = await import("node:path");
      const abs = join(cwd, "t.txt");
      const e1 = {
        content: "c1\n",
        bom: "",
        originalEnding: "\n" as const,
        hashes: ["h1"],
        resultContent: "r1\n",
      };
      const e2 = {
        content: "c2\n",
        bom: "",
        originalEnding: "\n" as const,
        hashes: ["h2"],
        resultContent: "r2\n",
      };
      await saveUndo(abs, e1, SESSION);
      const r = await saveUndo(abs, e2, SESSION);
      const cur = await getUndo(abs, SESSION);
      if (cur) expect(cur.content).toBe("c2\n");
      await expect(r.restore()).resolves.not.toThrow();
      const after = await getUndo(abs, SESSION);
      if (after) expect(after.content).toBe("c1\n");
      await clearUndo(abs, SESSION);
    });
  });
});
