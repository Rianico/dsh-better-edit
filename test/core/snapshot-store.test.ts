import { describe, expect, it, vi, beforeAll } from "vitest";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { join } from "node:path";

import { loadHashStore, shutdownHashStore, type HashStore } from "../../src/hash-store.js";
import { initHasher, contentChecksum } from "../../src/hashline/hash-assign.js";
import { splitLines } from "../../src/utils.js";
import { getWritableTempRoot } from "../support/fixtures.js";
import { saveUndo } from "../../src/undo-edit.js";

const SESSION = "test-session";

let tmpHome: string;
beforeAll(async () => {
  await initHasher();
});

async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
  tmpHome = await mkdtemp(join(await getWritableTempRoot(), "pi-hashline-snapshot-test-"));
  vi.stubEnv("HOME", tmpHome);
  vi.stubEnv("DSH_HOME", join(tmpHome, ".dsh"));
  vi.stubEnv("XDG_CONFIG_HOME", "");
  try {
    await run(tmpHome);
  } finally {
    shutdownHashStore();
    vi.unstubAllEnvs();
    await rm(tmpHome, { recursive: true, force: true });
  }
}

async function put(
  store: HashStore,
  path: string,
  content: string,
  hashes: string[],
): Promise<void> {
  store.upsertSnapshot(path, contentChecksum(content), splitLines(content).length, hashes, content);
}

describe("snapshot-store — v7 snapshot get / upsert", () => {
  it("round-trips a snapshot by path and content matching checksum", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const content = "hello\nworld\n";
      const hashes = ["aB3X", "xY7X"];
      await put(store, "/path/to/file.ts", content, hashes);

      expect(store.getSnapshot("/path/to/file.ts", content)).toEqual(hashes);
    });
  });

  it("returns undefined when content changed (checksum mismatch)", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      await put(store, "/p.ts", "aaa\nbbb\n", ["aB3X", "xY7X"]);

      expect(store.getSnapshot("/p.ts", "aaa\nbbb\n")).toEqual(["aB3X", "xY7X"]);
      expect(store.getSnapshot("/p.ts", "aaa\nBBB\n")).toBeUndefined();
    });
  });

  it("keeps both versions of a path (the v7 family is a version cache, not last-write-wins)", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      await put(store, "/p.ts", "old\n", ["OPQX"]);
      await put(store, "/p.ts", "new\n", ["NOPX"]);

      expect(store.getSnapshot("/p.ts", "old\n")).toEqual(["OPQX"]);
      expect(store.getSnapshot("/p.ts", "new\n")).toEqual(["NOPX"]);
    });
  });

  it("keeps unrelated snapshots intact when upserting another path", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const aContent = "a\nb\nc\nd\ne\n".repeat(50);
      const aHashes = splitLines(aContent).map((_, i) => i.toString(16).padStart(4, "0"));
      await put(store, "/big.ts", aContent, aHashes);
      await put(store, "/small.ts", "x\n", ["XYZX"]);

      expect(store.getSnapshot("/big.ts", aContent)).toEqual(aHashes);
      expect(store.getSnapshot("/small.ts", "x\n")).toEqual(["XYZX"]);
    });
  });
});

describe("snapshot-store — pruneMissing", () => {
  it("removes snapshots for files that no longer exist", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      await put(store, "/gone.ts", "old\n", ["ZZZX"]);
      await store.pruneMissing();
      expect(store.getSnapshot("/gone.ts", "old\n")).toBeUndefined();
    });
  });

  it("removes undo entries for files that no longer exist", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      await saveUndo(
        "/gone.ts",
        {
          content: "old",
          bom: "",
          originalEnding: "\n",
          hashes: ["ZZZX"],
          resultContent: "new",
        },
        SESSION,
      );
      await store.pruneMissing();
      expect(store.getUndo("/gone.ts", SESSION)).toBeUndefined();
    });
  });

  it("keeps undo entries for files that still exist", async () => {
    await withTempHome(async (home) => {
      const existing = join(home, "keep.ts");
      await writeFile(existing, "keep\n", "utf-8");

      const store = await loadHashStore();
      await saveUndo(
        existing,
        {
          content: "old",
          bom: "",
          originalEnding: "\n",
          hashes: ["KEPX"],
          resultContent: "new",
        },
        SESSION,
      );
      await store.pruneMissing();
      expect(store.getUndo(existing, SESSION)).toBeDefined();
    });
  });

  it("keeps snapshots for files that still exist", async () => {
    await withTempHome(async (home) => {
      const existing = join(home, "keep.ts");
      await writeFile(existing, "keep\n", "utf-8");

      const store = await loadHashStore();
      await put(store, existing, "keep\n", ["KEPX"]);
      await put(store, "/gone.ts", "gone\n", ["GONX"]);
      await store.pruneMissing();

      expect(store.getSnapshot(existing, "keep\n")).toEqual(["KEPX"]);
      expect(store.getSnapshot("/gone.ts", "gone\n")).toBeUndefined();
    });
  });

  it("prunes against live rows, not a stale snapshot", async () => {
    await withTempHome(async (home) => {
      const keep = join(home, "keep.ts");
      const grown = join(home, "grow.ts");
      await writeFile(keep, "keep\n", "utf-8");
      await writeFile(grown, "grow\n", "utf-8");

      const store = await loadHashStore();
      await put(store, keep, "keep\n", ["KEPX"]);
      await put(store, "/gone.ts", "gone\n", ["GONX"]);
      await put(store, grown, "grow\n", ["GRWX"]);
      await store.pruneMissing();

      expect(store.getSnapshot(keep, "keep\n")).toEqual(["KEPX"]);
      expect(store.getSnapshot(grown, "grow\n")).toEqual(["GRWX"]);
      expect(store.getSnapshot("/gone.ts", "gone\n")).toBeUndefined();
    });
  });

  it("prunes across multiple stat batches", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const existing: { path: string; hash: string }[] = [];
      for (let i = 0; i < 70; i++) {
        const path = join(home, `keep-${i}.ts`);
        await writeFile(path, "keep\n", "utf-8");
        const hash = `K${String(i).padStart(3, "0")}`;
        await put(store, path, "keep\n", [hash]);
        existing.push({ path, hash });
      }
      for (let i = 0; i < 70; i++) {
        await put(store, `/gone-${i}.ts`, "gone\n", [`G${String(i).padStart(3, "0")}`]);
      }
      await store.pruneMissing();
      for (const entry of existing) {
        expect(store.getSnapshot(entry.path, "keep\n")).toEqual([entry.hash]);
      }
      for (let i = 0; i < 70; i++) {
        expect(store.getSnapshot(`/gone-${i}.ts`, "gone\n")).toBeUndefined();
      }
    });
  });
});
