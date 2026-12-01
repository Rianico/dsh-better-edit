import { describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { saveUndo, getUndo, clearUndo } from "../../src/undo-edit.js";
import { loadHashStore, shutdownHashStore } from "../../src/hash-store.js";
import * as hashStoreModule from "../../src/hash-store.js";
import { hashStorePath } from "../../src/store-tenancy.js";
import { useTestHome } from "../support/fixtures.js";

const SESSION = "test-session";

const home = useTestHome();

describe("undo-store", () => {
  it("round-trips a single entry", async () => {
    await saveUndo(
      home.testPath,
      {
        content: "hello\nworld",
        bom: "",
        originalEnding: "\n",
        hashes: ["abca", "defa"],
        resultContent: "hello\nworld!",
      },
      SESSION,
    );
    const entry = await getUndo(home.testPath, SESSION);
    expect(entry).toBeDefined();
    expect(entry!.content).toBe("hello\nworld");
    expect(entry!.bom).toBe("");
    expect(entry!.originalEnding).toBe("\n");
    expect(entry!.hashes).toEqual(["abca", "defa"]);
    expect(entry!.resultContent).toBe("hello\nworld!");
  });

  it("returns undefined for a path with no undo history", async () => {
    expect(await getUndo("/nonexistent.ts", SESSION)).toBeUndefined();
  });

  it("overwrites previous entry for the same path", async () => {
    await saveUndo(
      home.testPath,
      {
        content: "first",
        bom: "",
        originalEnding: "\n",
        hashes: ["aB3X"],
        resultContent: "first!",
      },
      SESSION,
    );
    await saveUndo(
      home.testPath,
      {
        content: "second",
        bom: "\uFEFF",
        originalEnding: "\r\n",
        hashes: ["bC4X"],
        resultContent: "second!",
      },
      SESSION,
    );
    const entry = await getUndo(home.testPath, SESSION);
    expect(entry!.content).toBe("second");
    expect(entry!.bom).toBe("\uFEFF");
    expect(entry!.originalEnding).toBe("\r\n");
    expect(entry!.hashes).toEqual(["bC4X"]);
  });

  it("clearUndo removes the entry", async () => {
    await saveUndo(
      home.testPath,
      {
        content: "data",
        bom: "",
        originalEnding: "\n",
        hashes: ["xY7X"],
        resultContent: "data!",
      },
      SESSION,
    );
    expect(await getUndo(home.testPath, SESSION)).toBeDefined();
    await clearUndo(home.testPath, SESSION);
    expect(await getUndo(home.testPath, SESSION)).toBeUndefined();
  });

  it("handles multiple independent paths", async () => {
    await saveUndo(
      home.testPath,
      {
        content: "aaaa",
        bom: "",
        originalEnding: "\n",
        hashes: ["h1AX"],
        resultContent: "aaa!",
      },
      SESSION,
    );
    await saveUndo(
      "/b.ts",
      {
        content: "bbbb",
        bom: "",
        originalEnding: "\n",
        hashes: ["h2BX"],
        resultContent: "bbb!",
      },
      SESSION,
    );
    expect((await getUndo(home.testPath, SESSION))!.content).toBe("aaaa");
    expect((await getUndo("/b.ts", SESSION))!.content).toBe("bbbb");
    await clearUndo(home.testPath, SESSION);
    expect(await getUndo(home.testPath, SESSION)).toBeUndefined();
    expect((await getUndo("/b.ts", SESSION))!.content).toBe("bbbb");
  });

  it("survives a hash-store shutdown and reopen", async () => {
    await saveUndo(
      home.testPath,
      {
        content: "old",
        bom: "\uFEFF",
        originalEnding: "\r",
        hashes: ["abca", "defa"],
        resultContent: "new",
      },
      SESSION,
    );
    shutdownHashStore();
    const entry = await getUndo(home.testPath, SESSION);
    expect(entry).toBeDefined();
    expect(entry!.content).toBe("old");
    expect(entry!.bom).toBe("\uFEFF");
    expect(entry!.originalEnding).toBe("\r");
    expect(entry!.hashes).toEqual(["abca", "defa"]);
    expect(entry!.resultContent).toBe("new");
  });

  it("saveUndo reports failure when the hash store cannot be opened", async () => {
    const spy = vi
      .spyOn(hashStoreModule, "loadHashStore")
      .mockRejectedValue(new Error("store down"));
    try {
      const ok = await saveUndo(
        home.testPath,
        {
          content: "old",
          bom: "",
          originalEnding: "\n",
          hashes: ["abca"],
          resultContent: "new",
        },
        SESSION,
      );
      expect(ok.persisted).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("treats a row with an invalid ending as a miss", async () => {
    await saveUndo(
      home.testPath,
      {
        content: "old",
        bom: "",
        originalEnding: "\r\n",
        hashes: ["abca"],
        resultContent: "new",
      },
      SESSION,
    );
    const db = new DatabaseSync(hashStorePath(), { defensive: false } as any);
    db.prepare("UPDATE file_undo SET ending = ? WHERE path = ?").run("bogus", home.testPath);
    db.close();
    expect(await getUndo(home.testPath, SESSION)).toBeUndefined();
    const check = new DatabaseSync(hashStorePath(), {
      defensive: false,
    } as any);
    const remaining = check
      .prepare("SELECT COUNT(*) AS n FROM file_undo WHERE path = ?")
      .get(home.testPath) as { n: number };
    check.close();
    expect(remaining.n).toBe(0);
  });
});

describe("undo-store — raw entries", () => {
  it("round-trips an undo entry", async () => {
    const store = await loadHashStore();
    await saveUndo(
      "/a.ts",
      {
        content: "old",
        bom: "\uFEFF",
        originalEnding: "\r\n",
        hashes: ["abca", "defa"],
        resultContent: "new",
      },
      SESSION,
    );
    const entry = store.getUndo("/a.ts", SESSION);
    expect(entry).toEqual({
      content: "old",
      bom: "\uFEFF",
      ending: "\r\n",
      hashes: ["abca", "defa"],
      resultContent: "new",
      effectiveEnding: "\r\n",
      preImageMixed: 0,
      migratedFrom: null,
      migratedFromBOM: null,
    });
  });

  it("returns undefined for a path with no undo entry", async () => {
    const store = await loadHashStore();
    expect(store.getUndo("/missing.ts", SESSION)).toBeUndefined();
  });

  it("overwrites the previous entry for the same path", async () => {
    const store = await loadHashStore();
    await saveUndo(
      "/a.ts",
      {
        content: "first",
        bom: "",
        originalEnding: "\n",
        hashes: ["aB3X"],
        resultContent: "first!",
      },
      SESSION,
    );
    await saveUndo(
      "/a.ts",
      {
        content: "second",
        bom: "",
        originalEnding: "\r",
        hashes: ["bC4X"],
        resultContent: "second!",
      },
      SESSION,
    );
    const entry = store.getUndo("/a.ts", SESSION);
    expect(entry!.content).toBe("second");
    expect(entry!.ending).toBe("\r");
    expect(entry!.hashes).toEqual(["bC4X"]);
  });

  it("deletes an undo entry", async () => {
    const store = await loadHashStore();
    await saveUndo(
      "/a.ts",
      {
        content: "old",
        bom: "",
        originalEnding: "\n",
        hashes: ["xY7X"],
        resultContent: "new",
      },
      SESSION,
    );
    await clearUndo("/a.ts", SESSION);
    expect(store.getUndo("/a.ts", SESSION)).toBeUndefined();
  });

  it("treats a row with unparseable hashes as a miss", async () => {
    const store = await loadHashStore();
    await saveUndo(
      "/a.ts",
      {
        content: "old",
        bom: "",
        originalEnding: "\n",
        hashes: ["xY7X"],
        resultContent: "new",
      },
      SESSION,
    );
    const db = new DatabaseSync(hashStorePath(), { defensive: false } as any);
    db.prepare("UPDATE file_undo SET hashes = ? WHERE path = ?").run("{not json", "/a.ts");
    db.close();
    expect(store.getUndo("/a.ts", SESSION)).toBeUndefined();
    const check = new DatabaseSync(hashStorePath(), {
      defensive: false,
    } as any);
    const v7rows = check
      .prepare("SELECT COUNT(*) AS n FROM file_undo WHERE path = ?")
      .get("/a.ts") as { n: number };
    check.close();
    expect(v7rows.n).toBe(0);
  });

  it("treats a row with malformed hash strings as a miss", async () => {
    const store = await loadHashStore();
    await saveUndo(
      "/a.ts",
      {
        content: "old",
        bom: "",
        originalEnding: "\n",
        hashes: ["xY7X"],
        resultContent: "new",
      },
      SESSION,
    );
    const db = new DatabaseSync(hashStorePath(), { defensive: false } as any);
    db.prepare("UPDATE file_undo SET hashes = ? WHERE path = ?").run('["ZZ", "ZZZZ"]', "/a.ts");
    db.close();
    expect(store.getUndo("/a.ts", SESSION)).toBeUndefined();
    const check = new DatabaseSync(hashStorePath(), {
      defensive: false,
    } as any);
    const v7rows = check
      .prepare("SELECT COUNT(*) AS n FROM file_undo WHERE path = ?")
      .get("/a.ts") as { n: number };
    check.close();
    expect(v7rows.n).toBe(0);
  });
});
