import { beforeAll, describe, expect, it } from "vitest";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { initHasher, lineDigestsU32 } from "../../src/hashline/hash-assign.js";
import { lineHashes, type HashSnapshotIO } from "../../src/hashline/hash.js";
import { splitLines } from "../../src/utils.js";
import {
  SNAPSHOT_LINEAGE_CHUNK_BYTES,
  chunkPackedLineageBytes,
  decodeSnapshotLineageRange,
  type LoadedSnapshotView,
} from "../../src/snapshot-lineage.js";
import {
  createLineageStore,
  snapshotHashFor,
  type SnapshotRange,
} from "../../src/snapshot-store/lineage-store.js";
import { ensureSnapshotChunkBytesCounter } from "../../src/snapshot-store/chunk-bytes.js";
import type { HashStore } from "../../src/hash-store.js";
import { packedLineageBlob, validAnchorsFor } from "../support/packed-lineage.js";
import { seededHashes } from "../support/anchors.js";
import { withTempFile } from "../support/fixtures.js";

beforeAll(async () => {
  await initHasher();
});

function contentFor(count: number): string {
  return Array.from({ length: count }, (_, index) => `line${index}`).join("\n");
}

function countChunkFetches(): { fetched: number[]; restore: () => void } {
  const fetched: number[] = [];
  const statementSql = new WeakMap<object, string>();
  const dbProto = DatabaseSync.prototype as unknown as { prepare: (sql: string) => unknown };
  const originalPrepare = dbProto.prepare;
  dbProto.prepare = function patchedPrepare(this: unknown, sql: string) {
    const statement = originalPrepare.call(this, sql);
    statementSql.set(statement as object, sql);
    return statement;
  };
  const stmtProto = StatementSync.prototype as unknown as Record<
    string,
    (...args: never[]) => unknown
  >;
  const originalGet = stmtProto.get!;
  stmtProto.get = function patchedGet(this: object, ...args: never[]) {
    const row = originalGet.apply(this, args as never[]) as { data?: Uint8Array } | undefined;
    const sql = statementSql.get(this);
    if (sql?.includes("FROM lineage_chunks") && row?.data !== undefined) {
      fetched.push(row.data.byteLength);
    }
    return row;
  } as typeof originalGet;
  const originalAll = stmtProto.all!;
  stmtProto.all = function patchedAll(this: object, ...args: never[]) {
    const rows = originalAll.apply(this, args as never[]) as { data?: Uint8Array }[];
    const sql = statementSql.get(this);
    if (sql?.includes("FROM lineage_chunks")) {
      for (const row of rows) {
        if (row?.data !== undefined) fetched.push(row.data.byteLength);
      }
    }
    return rows;
  } as typeof originalAll;
  return {
    fetched,
    restore: () => {
      dbProto.prepare = originalPrepare;
      stmtProto.get = originalGet;
      stmtProto.all = originalAll;
    },
  };
}

describe("windowed chunk-range fetch (#407)", () => {
  it("store range reads fetch only the chunks overlapping the requested lines", () => {
    const db = new DatabaseSync(":memory:");
    const lineage = createLineageStore(db);
    ensureSnapshotChunkBytesCounter(db);
    const count = 3000;
    const path = "/range.ts";
    const content = contentFor(count);
    const hashes = validAnchorsFor(content, "range");
    lineage.commitSnapshot({ path, content, hashes, statKey: "stat-range" });
    expect((db.prepare("SELECT COUNT(*) AS n FROM lineage_chunks").get() as { n: number }).n).toBe(
      3,
    );

    const probe = countChunkFetches();
    try {
      probe.fetched.length = 0;
      const inside = lineage.statSnapshotRangeFor(path, "stat-range", 1501, 1510);
      expect(inside).toBeDefined();
      expect(inside!.startLine).toBe(1501);
      expect(inside!.bytes.byteLength).toBe(10 * 16);
      expect(probe.fetched).toEqual([SNAPSHOT_LINEAGE_CHUNK_BYTES]);
      expect(decodeSnapshotLineageRange(inside!.bytes, 1, 10).map((row) => row.anchor)).toEqual(
        hashes.slice(1500, 1510),
      );

      probe.fetched.length = 0;
      const spanning = lineage.statSnapshotRangeFor(path, "stat-range", 1000, 1030);
      expect(spanning).toBeDefined();
      expect(spanning!.bytes.byteLength).toBe(31 * 16);
      expect(probe.fetched.length).toBe(2);
      expect(probe.fetched.every((bytes) => bytes === SNAPSHOT_LINEAGE_CHUNK_BYTES)).toBe(true);
      expect(decodeSnapshotLineageRange(spanning!.bytes, 1, 31).map((row) => row.anchor)).toEqual(
        hashes.slice(999, 1030),
      );
    } finally {
      probe.restore();
      db.close();
    }
  });
});

describe("warm stat window range validation (#407)", () => {
  const CONTENT = "alpha\nbravo\ncharlie\ndelta\necho";
  const LINES = splitLines(CONTENT);
  const ANCHORS = validAnchorsFor(CONTENT, "warm-range");
  const PACKED = packedLineageBlob(
    ANCHORS,
    LINES.map((_, index) => index + 1),
    LINES.map((line) => lineDigestsU32(line).canonHash),
    null,
  );

  function rangeFor(
    startLine: number,
    endLine: number,
    options: { tamperIndex?: number; snapshotHash?: string } = {},
  ): SnapshotRange {
    const bytes = Uint8Array.from(PACKED.slice((startLine - 1) * 16, endLine * 16));
    if (options.tamperIndex !== undefined) {
      const offset = (options.tamperIndex - startLine) * 16 + 4;
      bytes[offset] = bytes[offset]! ^ 0xff;
    }
    return {
      snapshotId: 1,
      snapshotHash: options.snapshotHash ?? snapshotHashFor(CONTENT),
      lineCount: LINES.length,
      startLine,
      bytes,
    };
  }

  function viewFor(): LoadedSnapshotView {
    return {
      snapshotId: 1,
      snapshotHash: snapshotHashFor(CONTENT),
      lineCount: LINES.length,
      bytes: PACKED,
      anchorAt: (index: number) => ANCHORS[index]!,
      lineIdAt: (index: number) => index + 1,
      canonHashAt: (index: number) => lineDigestsU32(LINES[index]!).canonHash,
      rawHashAt: () => null,
      anchors: () => [...ANCHORS],
      lineIds: () => Uint32Array.from({ length: LINES.length }, (_, index) => index + 1),
      digests: () => ({ canonHashes: new Uint32Array(0), rawHashes: undefined }),
      entries: () => [],
    } as unknown as LoadedSnapshotView;
  }

  function ioWithRange(options: { range?: SnapshotRange | undefined; rangeThrows?: boolean }): {
    io: HashSnapshotIO;
    rangeCalls: number[][];
    statSnapshotCalls: () => number;
  } {
    const rangeCalls: number[][] = [];
    let statCalls = 0;
    const io: HashSnapshotIO = {
      get: async () => undefined,
      upsert: async () => {},
      statSnapshot: async () => {
        statCalls += 1;
        return viewFor();
      },
      statSnapshotRange: async (_path, _statKey, startLine, endLine) => {
        rangeCalls.push([startLine, endLine]);
        if (options.rangeThrows === true) throw new Error("range boom");
        return options.range;
      },
    };
    return { io, rangeCalls, statSnapshotCalls: () => statCalls };
  }

  function adopt(io: HashSnapshotIO, path: string): Promise<string[]> {
    return lineHashes(CONTENT, path, undefined, io, false, new Set(), new Set(), {
      enabled: true,
      statKey: "stat-key",
      lineCount: LINES.length,
      warmWindow: { startLine: 1, endLine: 2 },
    });
  }

  it("validates the window from range bytes and asks for only the overlapping range", async () => {
    await withTempFile("range-warm-ok.txt", CONTENT, async ({ path }) => {
      const { io, rangeCalls, statSnapshotCalls } = ioWithRange({ range: rangeFor(1, 2) });
      const hashes = await adopt(io, path);
      expect(hashes).toEqual(ANCHORS.slice(0, 2));
      expect(rangeCalls).toEqual([[1, 2]]);
      expect(statSnapshotCalls()).toBe(0);
    });
  });

  it("falls back when the range is absent, invalid in-window, or throws, without full view validation", async () => {
    await withTempFile("range-warm-fallback.txt", CONTENT, async ({ path }) => {
      const expected = await seededHashes(CONTENT, path);
      const absent = ioWithRange({ range: undefined });
      expect(await adopt(absent.io, path)).toEqual(expected);
      expect(absent.statSnapshotCalls()).toBe(0);

      const tampered = ioWithRange({ range: rangeFor(1, 2, { tamperIndex: 2 }) });
      expect(await adopt(tampered.io, path)).toEqual(expected);
      expect(tampered.statSnapshotCalls()).toBe(0);

      const throwing = ioWithRange({ rangeThrows: true });
      expect(await adopt(throwing.io, path)).toEqual(expected);
      expect(throwing.statSnapshotCalls()).toBe(0);

      const wrongHash = ioWithRange({
        range: rangeFor(1, 2, { snapshotHash: snapshotHashFor("other\n") }),
      });
      expect(await adopt(wrongHash.io, path)).toEqual(expected);
      expect(wrongHash.statSnapshotCalls()).toBe(0);
    });
  });

  it("chunkPackedLineageBytes round-trips the packed range fixture", () => {
    const chunks = chunkPackedLineageBytes(PACKED);
    expect(chunks.chunks).toHaveLength(1);
    expect(chunks.manifest.byteLength).toBe(8);
    expect(decodeSnapshotLineageRange(PACKED, 1, LINES.length).map((row) => row.anchor)).toEqual(
      ANCHORS,
    );
  });

  it("lineHashes warm window forwards through snapshotIOFor to the store range seam", async () => {
    const count = 1200;
    const content = Array.from({ length: count }, (_, index) => `line${index}`).join("\n");
    const hashes = validAnchorsFor(content, "store-warm");
    await withTempFile("range-warm-store.txt", content, async ({ path }) => {
      const db = new DatabaseSync(":memory:");
      try {
        const lineage = createLineageStore(db);
        ensureSnapshotChunkBytesCounter(db);
        lineage.commitSnapshot({ path, content, hashes, statKey: "stat-store" });
        const rangeCalls: number[][] = [];
        const probe = countChunkFetches();
        let rangeFetches: number[] = [];
        try {
          const store = {
            getSnapshot: () => undefined,
            upsertSnapshot: () => {},
            statSnapshotFor: (targetPath: string, statKey: string) =>
              lineage.statSnapshotFor(targetPath, statKey),
            statSnapshotRangeFor: (
              targetPath: string,
              statKey: string,
              startLine: number,
              endLine: number,
            ) => {
              rangeCalls.push([startLine, endLine]);
              const before = probe.fetched.length;
              const range = lineage.statSnapshotRangeFor(targetPath, statKey, startLine, endLine);
              rangeFetches = probe.fetched.slice(before);
              return range;
            },
            latestLineageFor: () => undefined,
          } as unknown as HashStore;
          const result = await lineHashes(
            content,
            path,
            undefined,
            store,
            false,
            new Set(),
            new Set(),
            {
              enabled: true,
              statKey: "stat-store",
              lineCount: count,
              warmWindow: { startLine: 1, endLine: 10 },
            },
          );
          expect(result).toEqual(hashes.slice(0, 10));
          expect(rangeCalls).toEqual([[1, 10]]);
          expect(rangeFetches).toEqual([SNAPSHOT_LINEAGE_CHUNK_BYTES]);
        } finally {
          probe.restore();
        }
      } finally {
        db.close();
      }
    });
  });
});
