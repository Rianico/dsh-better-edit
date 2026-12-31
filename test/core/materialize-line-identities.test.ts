/**
 * Ticket #421: the checksum-miss alignment carries its paired line identities into snapshot
 * materialization, so drifted content is paired once instead of twice. Absent or malformed
 * evidence falls back to authoritative pairing; anchors, line ids and leases stay identical.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { readFile, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";

import { loadHashStore, type InternalHashStore } from "../../src/hash-store.js";
import { canon, canonDigest, initHasher, rawDigest } from "../../src/hashline/hash-assign.js";
import {
  alignToLatestLineage,
  lineHashes,
  snapshotIOFor,
  type HashAlignmentOptions,
  type HashSnapshotIO,
} from "../../src/hashline/hash.js";
import { normFromText, readView } from "../../src/file-view.js";
import { localIO } from "../../src/fs-bridge.js";
import {
  createLineageStore,
  snapshotHashFor,
  type CommitSnapshotInput,
  type LineageRow,
  type LineageStore,
} from "../../src/snapshot-store/lineage-store.js";
import { recordServed } from "../../src/session-view.js";
import { splitLines } from "../../src/utils.js";
import { getText, setupIntegrationTest, withTempFile } from "../support/fixtures.js";
import { validAnchorsFor } from "../support/packed-lineage.js";

const pairControl = vi.hoisted(() => ({ calls: 0 }));

vi.mock("../../src/snapshot-store/pairing.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/snapshot-store/pairing.js")>();
  return {
    ...actual,
    pairLineage: (...args: Parameters<typeof actual.pairLineage>) => {
      pairControl.calls += 1;
      return actual.pairLineage(...args);
    },
  };
});

beforeAll(async () => {
  await initHasher();
});

function anchorRowsOf(text: string): string[] {
  return text
    .split("\n")
    .filter((line) => /^[A-Za-z0-9]{4}│/.test(line))
    .map((line) => line.slice(0, 4));
}

function priorRows(lines: string[], lineIds: number[], anchors: string[]): LineageRow[] {
  return lines.map((line, index) => ({
    lineNumber: index + 1,
    lineId: lineIds[index]!,
    canonHash: canonDigest(line),
    rawHash: rawDigest(line),
    anchor: anchors[index]!,
  }));
}

function openLineage(): LineageStore {
  return createLineageStore(new DatabaseSync(":memory:"));
}

function commitLineage(
  lineage: LineageStore,
  path: string,
  content: string,
  tag: string,
  lineIds?: readonly (number | null)[],
): void {
  lineage.commitSnapshot({
    path,
    content,
    hashes: validAnchorsFor(content, tag),
    ...(lineIds === undefined ? {} : { lineIds }),
  });
}

async function committedLineIds(path: string, content: string, cwd?: string): Promise<number[]> {
  const store = (await loadHashStore(cwd)) as InternalHashStore;
  return store.lineageFor(path, snapshotHashFor(content)).map((row) => row.lineId);
}

describe("alignToLatestLineage — identities follow the pairing", () => {
  const LETTERS = ["AAAA", "BBBB", "CCCC", "DDDD", "EEEE", "FFFF"];

  it("keeps inherited ids for paired lines and marks an inserted line null", () => {
    const latest = priorRows(["alpha"], [77], ["AAAA"]);

    const aligned = alignToLatestLineage("head\nalpha\n", latest);

    expect(aligned.lineIds).toEqual([null, 77]);
  });

  it("carries duplicate-line identities by the pairing and drops the retired twin", () => {
    const latest = priorRows(["x", "a", "y", "a", "z"], [11, 22, 33, 44, 55], LETTERS);

    const aligned = alignToLatestLineage("x\ny\na\nz\n", latest);

    expect(aligned.hashes).toEqual(["AAAA", "CCCC", "DDDD", "EEEE"]);
    expect(aligned.lineIds).toEqual([11, 33, 44, 55]);
    expect([...aligned.retired]).toEqual(["BBBB"]);
  });

  it("carries a homogeneous-run shrink by ordinal", () => {
    const latest = priorRows(
      ["head", "  }", "  }", "  }", "  }", "tail"],
      [1, 2, 3, 4, 5, 6],
      LETTERS,
    );

    const aligned = alignToLatestLineage("head\n  }\n  }\ntail\n", latest);

    expect(aligned.hashes).toEqual(["AAAA", "BBBB", "CCCC", "FFFF"]);
    expect(aligned.lineIds).toEqual([1, 2, 3, 6]);
    expect([...aligned.retired]).toEqual(["DDDD", "EEEE"]);
  });
});

describe("commitSnapshot — supplied alignment identities skip the second pairing", () => {
  const original = "alpha\nbravo\ncharlie";
  const drifted = "head\nalpha\nbravo\ncharlie";

  it("persists supplied ids without pairing and matches authoritative output", () => {
    const carried = openLineage();
    const control = openLineage();
    commitLineage(carried, "/carried.ts", original, "orig");
    commitLineage(control, "/control.ts", original, "orig");

    pairControl.calls = 0;
    commitLineage(carried, "/carried.ts", drifted, "drift", [null, 1, 2, 3]);
    expect(pairControl.calls).toBe(0);

    commitLineage(control, "/control.ts", drifted, "drift");
    expect(pairControl.calls).toBe(1);

    const carriedRows = carried.lineageFor("/carried.ts", snapshotHashFor(drifted));
    const controlRows = control.lineageFor("/control.ts", snapshotHashFor(drifted));
    expect(carriedRows.map((row) => row.lineId)).toEqual([4, 1, 2, 3]);
    expect(carriedRows.map((row) => row.lineId)).toEqual(controlRows.map((row) => row.lineId));
    expect(carriedRows.map((row) => row.anchor)).toEqual(controlRows.map((row) => row.anchor));
    expect(carriedRows.map((row) => [row.canonHash, row.rawHash])).toEqual(
      controlRows.map((row) => [row.canonHash, row.rawHash]),
    );
  });

  it("falls back to authoritative pairing when supplied evidence is malformed", () => {
    const malformed: Array<{ name: string; lineIds: readonly (number | null)[] }> = [
      { name: "short", lineIds: [1, 2] },
      { name: "long", lineIds: [1, 2, 3, 4, 5] },
      { name: "fractional", lineIds: [1.5, 2, 3, 4] },
      { name: "negative", lineIds: [-1, 2, 3, 4] },
      { name: "overflow", lineIds: [0x1_0000_0000, 2, 3, 4] },
    ];
    for (const entry of malformed) {
      const lineage = openLineage();
      commitLineage(lineage, "/bad.ts", original, "orig");
      pairControl.calls = 0;

      commitLineage(lineage, "/bad.ts", drifted, "drift", entry.lineIds);

      expect(pairControl.calls, entry.name).toBe(1);
      expect(
        lineage.lineageFor("/bad.ts", snapshotHashFor(drifted)).map((row) => row.lineId),
      ).toEqual([4, 1, 2, 3]);
    }
  });

  it("keeps stored ids when an existing snapshot receives conflicting supplied ids", () => {
    const lineage = openLineage();
    const content = "alpha\nbravo";
    commitLineage(lineage, "/adopt.ts", content, "drift", [10, 20]);
    pairControl.calls = 0;

    commitLineage(lineage, "/adopt.ts", content, "drift", [98, 99]);

    expect(pairControl.calls).toBe(0);
    expect(
      lineage.lineageFor("/adopt.ts", snapshotHashFor(content)).map((row) => row.lineId),
    ).toEqual([10, 20]);
  });
});

describe("lineHashes — carries aligned line ids through the upsert seam", () => {
  it("passes the alignment ids to the snapshot upsert for the same content", async () => {
    const captured: Array<readonly (number | null)[] | undefined> = [];
    const io: HashSnapshotIO = {
      get: async () => undefined,
      latestLineage: async () => priorRows(["alpha"], [77], ["AAAA"]),
      upsert: async (_path, _checksum, _lineCount, _hashes, _content, _statKey, lineIds) => {
        captured.push(lineIds);
      },
    };
    const alignment: HashAlignmentOptions = { enabled: true };

    await lineHashes(
      "head\nalpha\n",
      "/aligned-upsert.ts",
      undefined,
      io,
      true,
      new Set(),
      new Set(),
      alignment,
    );

    expect(alignment.lineIds).toEqual([null, 77]);
    expect(captured).toEqual([[null, 77]]);
  });

  it("materializes a checksum miss with the alignment ids and only one pairing", async () => {
    const original = "x\na\ny\na\nz\n";
    const drifted = "x\ny\na\nz\n";
    await withTempFile("lineids-materialize.txt", original, async ({ path }) => {
      const prior = await lineHashes(original, path);
      pairControl.calls = 0;
      const retired = new Set<string>();
      const alignment: HashAlignmentOptions = { enabled: true, retired };

      const driftedHashes = await lineHashes(
        drifted,
        path,
        undefined,
        undefined,
        true,
        new Set(),
        new Set(),
        alignment,
      );

      expect(pairControl.calls).toBe(1);
      expect(driftedHashes).toEqual([prior[0], prior[2], prior[3], prior[4]]);
      expect(alignment.lineIds).toEqual([1, 3, 4, 5]);
      expect(retired).toEqual(new Set([prior[1]]));

      const store = (await loadHashStore()) as InternalHashStore;
      const rows = store.lineageFor(path, snapshotHashFor(drifted));
      expect(rows.map((row) => row.lineId)).toEqual([1, 3, 4, 5]);
      expect(rows.map((row) => row.anchor)).toEqual(driftedHashes);
      expect(rows.map((row) => row.canonHash)).toEqual(
        splitLines(drifted).map((line) => canonDigest(line)),
      );
      expect(rows.map((row) => row.rawHash)).toEqual(
        splitLines(drifted).map((line) => rawDigest(line)),
      );
    });
  });

  it("clears alignment line ids when a reused options object takes a cached path", async () => {
    const original = "alpha\nbravo\ncharlie\n";
    const drifted = "head\nalpha\nbravo\ncharlie\n";
    await withTempFile("lineids-reuse.txt", original, async ({ path }) => {
      await lineHashes(original, path);
      const alignment: HashAlignmentOptions = { enabled: true };
      await lineHashes(drifted, path, undefined, undefined, true, new Set(), new Set(), alignment);
      expect(alignment.lineIds).toEqual([null, 1, 2, 3]);

      pairControl.calls = 0;
      await lineHashes(drifted, path, undefined, undefined, true, new Set(), new Set(), alignment);

      expect(alignment.lineIds).toBeUndefined();
      expect(pairControl.calls).toBe(0);
    });
  });

  it("exposes aligned line ids without persisting on a preview load", async () => {
    const original = "x\na\ny\na\nz\n";
    const previewContent = `head\n${original}`;
    await withTempFile("lineids-preview.txt", original, async ({ path }) => {
      await lineHashes(original, path);
      pairControl.calls = 0;

      const preview = await normFromText({
        absolutePath: path,
        rawText: previewContent,
        displayPath: "lineids-preview.txt",
        alignOnMiss: true,
        noPersist: true,
      });

      expect(pairControl.calls).toBe(1);
      expect(preview.lineIds).toEqual([null, 1, 2, 3, 4, 5]);
      const store = (await loadHashStore()) as InternalHashStore;
      expect(store.lineageFor(path, snapshotHashFor(previewContent))).toEqual([]);
    });
  });

  it("keeps the alignment ids when a newer snapshot lands before materialization", async () => {
    const original = "alpha\nbravo\ncharlie\n";
    const concurrent = "omega\npartial\n";
    const drifted = "head\nalpha\nbravo\ncharlie\n";
    await withTempFile("lineids-concurrent.txt", original, async ({ path }) => {
      await lineHashes(original, path);
      const store = (await loadHashStore()) as InternalHashStore;
      const realIO = snapshotIOForStore(store);
      let concurrentLanded = false;
      const io: HashSnapshotIO = {
        get: (target, content, deleteCorrupt) => realIO.get(target, content, deleteCorrupt),
        upsert: (target, checksum, lineCount, hashes, content, statKey, lineIds) =>
          realIO.upsert(target, checksum, lineCount, hashes, content, statKey, lineIds),
        latestLineage: async (target) => {
          const latest = await realIO.latestLineage(target);
          if (!concurrentLanded) {
            concurrentLanded = true;
            store.commitSnapshot({
              path: target,
              content: concurrent,
              hashes: validAnchorsFor(concurrent, "concurrent"),
              lineIds: [90, 91],
            });
          }
          return latest;
        },
      };

      pairControl.calls = 0;
      const hashes = await lineHashes(drifted, path, undefined, io, true, new Set(), new Set(), {
        enabled: true,
      });

      expect(pairControl.calls).toBe(1);
      expect(hashes).toHaveLength(4);
      expect(store.lineageFor(path, snapshotHashFor(drifted)).map((row) => row.lineId)).toEqual([
        4, 1, 2, 3,
      ]);
      expect(store.lineageFor(path, snapshotHashFor(concurrent)).map((row) => row.lineId)).toEqual([
        90, 91,
      ]);
    });
  });
});

function snapshotIOForStore(store: InternalHashStore) {
  const io = snapshotIOFor(store);
  if (io === undefined || io.latestLineage === undefined) {
    throw new Error("snapshotIOFor(store) must expose latestLineage");
  }
  return { ...io, latestLineage: io.latestLineage };
}

describe("served reads — aligned ids flow into leases", () => {
  it("serves a drifted read with aligned ids, anchors and leases after one pairing", async () => {
    const original = "x\na\ny\na\nz\n";
    const drifted = "head\nx\ny\na\nz\n";
    await withTempFile("lineids-served-read.txt", original, async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const first = await harness.readTool.execute("r1", { path: "lineids-served-read.txt" });
      const prior = anchorRowsOf(getText(first));
      expect(prior).toHaveLength(5);
      await writeFile(path, drifted, "utf-8");

      pairControl.calls = 0;
      const second = await harness.readTool.execute("r2", { path: "lineids-served-read.txt" });

      expect(pairControl.calls).toBe(1);
      const rows = anchorRowsOf(getText(second));
      expect(rows).toHaveLength(5);
      expect(rows.slice(1)).toEqual([prior[0], prior[2], prior[3], prior[4]]);
      expect(prior).not.toContain(rows[0]);

      const store = (await loadHashStore(cwd)) as InternalHashStore;
      const committed = store.lineageFor(path, snapshotHashFor(drifted));
      expect(committed.map((row) => row.lineId)).toEqual([6, 1, 3, 4, 5]);
      expect(committed.map((row) => row.anchor)).toEqual(rows);
      for (let index = 0; index < rows.length; index++) {
        const lease = store.leaseFor(harness.sessionKey, path, rows[index]!);
        expect(lease?.lineId).toBe(committed[index]!.lineId);
        expect(lease?.lineNumber).toBe(index + 1);
        expect(lease?.snapshotHash).toBe(snapshotHashFor(drifted));
        expect(lease?.retiredAt).toBeNull();
      }
      expect(store.leaseFor(harness.sessionKey, path, prior[1]!)?.retiredAt).not.toBeNull();
    });
  });

  it("leaves lineIds undefined on cached and stat-adopted reads", async () => {
    const original = "alpha\nbravo\ncharlie\n";
    await withTempFile("lineids-nonaligned.txt", original, async ({ cwd, path }) => {
      const io = localIO();
      const first = await readView(io, "lineids-nonaligned.txt", cwd, {});
      expect(first.lineIds).toBeUndefined();

      pairControl.calls = 0;
      const adopted = await readView(io, "lineids-nonaligned.txt", cwd, {});

      expect(adopted.lineIds).toBeUndefined();
      expect(adopted.hashes).toEqual(first.hashes);
      expect(pairControl.calls).toBe(0);

      const cached = await normFromText({
        absolutePath: path,
        rawText: original,
        displayPath: "lineids-nonaligned.txt",
        alignOnMiss: true,
      });
      expect(cached.lineIds).toBeUndefined();
      expect(pairControl.calls).toBe(0);
    });
  });

  it("forwards aligned ids from readAndServe into a fresh recordServed materialization", async () => {
    const original = "alpha\nbravo\ncharlie\n";
    const drifted = "head\nalpha\nbravo\ncharlie\n";
    await withTempFile("lineids-read-enroll.txt", original, async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      await harness.readTool.execute("r1", { path: "lineids-read-enroll.txt" });
      await writeFile(path, drifted, "utf-8");
      const store = (await loadHashStore(cwd)) as InternalHashStore;
      const commitInputs: CommitSnapshotInput[] = [];
      const realCommit = store.commitSnapshot.bind(store);
      const persistSpy = vi.spyOn(store, "upsertSnapshot").mockImplementation(() => {
        throw new Error("suppress the lineHashes persist");
      });
      const commitSpy = vi.spyOn(store, "commitSnapshot").mockImplementation((input) => {
        commitInputs.push(input);
        return realCommit(input);
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      pairControl.calls = 0;
      let text = "";
      try {
        text = getText(await harness.readTool.execute("r2", { path: "lineids-read-enroll.txt" }));
      } finally {
        persistSpy.mockRestore();
        commitSpy.mockRestore();
        errorSpy.mockRestore();
      }

      expect(text).toContain("head");
      expect(pairControl.calls).toBe(1);
      const forwarded = commitInputs.find((input) => input.content === drifted);
      expect(forwarded?.lineIds).toEqual([null, 1, 2, 3]);
      const committed = store.lineageFor(path, snapshotHashFor(drifted));
      expect(committed.map((row) => row.lineId)).toEqual([4, 1, 2, 3]);
      expect(committed.map((row) => row.anchor)).toEqual(anchorRowsOf(text));
      for (let index = 0; index < committed.length; index++) {
        const lease = store.leaseFor(harness.sessionKey, path, committed[index]!.anchor);
        expect(lease?.lineId).toBe(committed[index]!.lineId);
        expect(lease?.snapshotHash).toBe(snapshotHashFor(drifted));
      }
    });
  });

  it("carries alignment ids through recordServed into a cache-miss materialization", async () => {
    const original = "alpha\nbravo\ncharlie\n";
    const drifted = "head\nalpha\nbravo\ncharlie\n";
    await withTempFile("lineids-record-served.txt", original, async ({ path }) => {
      await lineHashes(original, path);
      pairControl.calls = 0;
      const preview = await normFromText({
        absolutePath: path,
        rawText: drifted,
        displayPath: "lineids-record-served.txt",
        alignOnMiss: true,
        noPersist: true,
      });
      expect(pairControl.calls).toBe(1);
      expect(preview.lineIds).toEqual([null, 1, 2, 3]);

      const hashes = preview.fileHashes;
      const rows = hashes.map((hash, position) => ({ position, hash }));
      const landed = await recordServed("lineids-session", path, rows, rows.length, {
        hashes,
        canons: splitLines(drifted).map((line) => canon(line)),
        content: drifted,
        lineIds: preview.lineIds,
        fullRead: true,
      });

      expect(landed).toBe(true);
      expect(pairControl.calls).toBe(1);
      const store = (await loadHashStore()) as InternalHashStore;
      const committed = store.lineageFor(path, snapshotHashFor(drifted));
      expect(committed.map((row) => row.lineId)).toEqual([4, 1, 2, 3]);
      expect(committed.map((row) => row.anchor)).toEqual(hashes);
      for (let index = 0; index < hashes.length; index++) {
        const lease = store.leaseFor("lineids-session", path, hashes[index]!);
        expect(lease?.lineId).toBe(committed[index]!.lineId);
        expect(lease?.snapshotHash).toBe(snapshotHashFor(drifted));
      }
    });
  });

  it("materializes a homogeneous-run shrink read with ordinal-carried ids", async () => {
    const original = "head\n  }\n  }\n  }\n  }\ntail\n";
    const drifted = "head\n  }\n  }\ntail\n";
    await withTempFile("lineids-run-shrink.txt", original, async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      await harness.readTool.execute("r1", { path: "lineids-run-shrink.txt" });
      await writeFile(path, drifted, "utf-8");

      pairControl.calls = 0;
      await harness.readTool.execute("r2", { path: "lineids-run-shrink.txt" });

      expect(pairControl.calls).toBe(1);
      expect(await committedLineIds(path, drifted, cwd)).toEqual([1, 2, 3, 6]);
    });
  });

  it("keeps duplicate identities when an edit load materializes an external drift", async () => {
    const original = "x\na\ny\na\nz\n";
    const drifted = "x\ny\na\nz\n";
    await withTempFile("lineids-edit-drift.txt", original, async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const first = await harness.readTool.execute("r1", { path: "lineids-edit-drift.txt" });
      const rows = anchorRowsOf(getText(first));
      await writeFile(path, drifted, "utf-8");

      const edit = await harness.editTool.execute("e1", {
        file: "lineids-edit-drift.txt",
        edits: [{ anchor_from: rows[3]!, anchor_to: rows[3]!, text: "A" }],
      });

      expect(await readFile(path, "utf-8")).toBe("x\ny\nA\nz\n");
      expect(getText(edit)).toContain("Successfully edited");
      expect(await committedLineIds(path, drifted, cwd)).toEqual([1, 3, 4, 5]);
    });
  });
});
