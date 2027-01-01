/**
 * Ticket #434 item 5: batch lease lookups across span verification and the anchor fallback resolver,
 * and fold edit anchor retirement into the serve transaction so a large edit stays within three
 * transactions with lease reads served by chunked IN queries.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  applyEdit,
  resEdit,
  verifyRebasedSpan,
  verifyServedRange,
  type LeaseIdentityView,
  type LeaseSpanSource,
} from "../../src/hashline/index.js";
import { canon, initHasher, lineHashesPure } from "../../src/hashline/hash-assign.js";
import { activeLeaseCutoff } from "../../src/lease-expiry.js";
import { leaseSourceFrom } from "../../src/lease-source.js";
import {
  loadHashStore,
  loadServedStore,
  type HashStore,
  type InternalHashStore,
} from "../../src/hash-store.js";
import { loadRetiredAnchors, loadServed, recordServedTruncated } from "../../src/session-view.js";
import {
  createLineageStore,
  snapshotHashFor,
  type LineageStore,
} from "../../src/snapshot-store/lineage-store.js";
import { withWorkspace } from "../../src/workspace-context.js";
import { DomainError } from "../../src/domain-errors.js";
import { seededHashes } from "../support/anchors.js";
import { getText, setupIntegrationTest, withTempFile } from "../support/fixtures.js";

beforeAll(async () => {
  await initHasher();
});

interface SqlEvent {
  kind: "get" | "all" | "run" | "exec";
  sql: string;
}

interface StmtLike {
  get: (...args: unknown[]) => unknown;
  all: (...args: unknown[]) => unknown;
  run: (...args: unknown[]) => unknown;
}

function installSqlSpy(): { events: SqlEvent[]; restore: () => void } {
  const events: SqlEvent[] = [];
  const proto = DatabaseSync.prototype as unknown as {
    prepare: (sql: string) => StatementSync;
    exec: (sql: string) => void;
  };
  const realPrepare = proto.prepare;
  const realExec = proto.exec;
  proto.prepare = function (this: DatabaseSync, sql: string): StatementSync {
    const statement = realPrepare.call(this, sql);
    const view = statement as unknown as StmtLike;
    const realGet = view.get.bind(statement);
    view.get = (...args: unknown[]) => {
      events.push({ kind: "get", sql });
      return realGet(...args);
    };
    const realAll = view.all.bind(statement);
    view.all = (...args: unknown[]) => {
      events.push({ kind: "all", sql });
      return realAll(...args);
    };
    const realRun = view.run.bind(statement);
    view.run = (...args: unknown[]) => {
      events.push({ kind: "run", sql });
      return realRun(...args);
    };
    return statement;
  };
  proto.exec = function (this: DatabaseSync, sql: string): void {
    events.push({ kind: "exec", sql: sql.trim() });
    return realExec.call(this, sql);
  };
  return {
    events,
    restore: () => {
      proto.prepare = realPrepare;
      proto.exec = realExec;
    },
  };
}

function resetEvents(events: SqlEvent[]): void {
  events.length = 0;
}

function beginCount(events: readonly SqlEvent[]): number {
  return events.filter((event) => event.kind === "exec" && event.sql === "BEGIN IMMEDIATE").length;
}

function transactionBlocks(events: readonly SqlEvent[]): SqlEvent[][] {
  const blocks: SqlEvent[][] = [];
  let current: SqlEvent[] | undefined;
  for (const event of events) {
    if (event.kind === "exec" && event.sql === "BEGIN IMMEDIATE") {
      current = [];
      continue;
    }
    if (event.kind === "exec" && event.sql === "COMMIT") {
      if (current !== undefined) blocks.push(current);
      current = undefined;
      continue;
    }
    if (event.kind === "exec" && event.sql === "ROLLBACK") {
      current = undefined;
      continue;
    }
    if (current !== undefined) current.push(event);
  }
  return blocks;
}

function pointLeaseReads(events: readonly SqlEvent[]): SqlEvent[] {
  return events.filter(
    (event) =>
      event.kind === "get" &&
      event.sql.includes(
        "FROM served_leases WHERE session_id = ? AND file_path = ? AND anchor = ?",
      ),
  );
}

function chunkedLeaseReads(events: readonly SqlEvent[]): SqlEvent[] {
  return events.filter(
    (event) =>
      event.kind === "all" &&
      event.sql.includes(
        "FROM served_leases WHERE session_id = ? AND file_path = ? AND anchor IN (",
      ),
  );
}

function captureError(fn: () => void): { code: string | undefined; message: string } {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    return { code: (error as DomainError).code, message: String((error as Error).message) };
  }
  throw new Error("expected a throw");
}

function inMemoryLeaseSource(): {
  db: DatabaseSync;
  lineage: LineageStore;
  source: LeaseSpanSource;
  now: number;
  path: string;
  snapshotHash: string;
} {
  const db = new DatabaseSync(":memory:");
  const lineage = createLineageStore(db);
  const now = 10_000_000_000;
  const path = "/target-434.ts";
  const content = "alpha\nbravo\ncharlie\n";
  const hashes = ["AA11", "AA12", "AA13"];
  lineage.commitSnapshot({
    path,
    content,
    hashes,
    leases: { sessionKey: "s", rows: hashes.map((hash, position) => ({ position, hash })) },
  });
  const snapshotHash = snapshotHashFor(content);
  const insert = db.prepare(
    "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, " +
      "served_snapshot_hash, served_line_number, updated_at, retired_at) " +
      "VALUES (?, ?, ?, ?, 'canon', ?, 1, ?, ?)",
  );
  insert.run("s", path, "RETR", 9, snapshotHash, now, now - 500);
  insert.run("s", path, "EXPD", 10, snapshotHash, activeLeaseCutoff(now) - 1, null);
  insert.run("s", path, "EPOC", 11, "999:999:deadbeef", now, null);
  insert.run("s", "/other-434.ts", "FORE", 12, snapshotHash, now, null);
  insert.run("other", path, "FORE", 13, snapshotHash, now, null);
  const positions = new Map([
    [1, 1],
    [2, 2],
    [3, 3],
    [9, 4],
  ]);
  const source = leaseSourceFrom(lineage as unknown as HashStore, "s", path, positions, () => now);
  return { db, lineage, source, now, path, snapshotHash };
}

describe("leaseSourceFrom — leaseForMany oracle parity and filtering", () => {
  it("matches per-anchor leaseFor for missing, retired, duplicate, foreign, expired and epoch anchors", () => {
    const { db, lineage, source, now, path } = inMemoryLeaseSource();
    try {
      const anchors = [
        "AA11",
        "AA12",
        "AA13",
        "RETR",
        "EXPD",
        "EPOC",
        "FORE",
        "MISS",
        "AA11",
        "MISS",
      ];
      const batched = source.leaseForMany?.(anchors);
      expect(batched).toBeDefined();
      expect([...batched!.keys()].sort()).toEqual(["AA11", "AA12", "AA13", "RETR"]);
      for (const anchor of anchors) {
        expect(batched!.get(anchor)).toEqual(source.leaseFor(anchor));
      }
      expect(batched!.has("MISS")).toBe(false);
      expect(batched!.get("RETR")?.retiredAt).toBe(now - 500);
      expect(batched!.has("EXPD")).toBe(false);
      expect(batched!.has("EPOC")).toBe(false);
      expect(batched!.has("FORE")).toBe(false);
      expect(source.leaseFor("RETR")?.retiredAt).toBe(now - 500);
      expect(source.leaseForMany?.([])).toEqual(new Map());
      expect(lineage.leaseFor("other", path, "FORE")).toBeDefined();
      expect(lineage.leaseFor("s", "/other-434.ts", "FORE")).toBeDefined();
    } finally {
      db.close();
    }
  });

  it("serves one batch per chunk of 400 anchors with IN queries", () => {
    const { db, source } = inMemoryLeaseSource();
    const spy = installSqlSpy();
    try {
      const generated = Array.from(
        { length: 800 },
        (_, index) => `Z${index.toString(36).padStart(3, "0").toUpperCase()}`,
      );
      const anchors = ["AA11", ...generated, "RETR"];
      resetEvents(spy.events);
      const result = source.leaseForMany?.(anchors);
      const queries = chunkedLeaseReads(spy.events);
      expect(queries).toHaveLength(3);
      expect(result?.get("AA11")).toEqual(source.leaseFor("AA11"));
      expect(result?.get("RETR")).toEqual(source.leaseFor("RETR"));
      expect(result?.size).toBe(2);
    } finally {
      spy.restore();
      db.close();
    }
  });
});

describe("span verification — batched lease lookups with fallback parity", () => {
  const FILE_LINES = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"];
  const FILE_HASHES = lineHashesPure(FILE_LINES.join("\n"));
  const [H0] = FILE_HASHES as [string];
  const H5 = FILE_HASHES[5]!;
  const SERVED: (string | null)[] = [...FILE_HASHES];

  function countingSource(options: {
    withBatch?: boolean;
    leased?: readonly string[];
    retired?: readonly string[];
  }): {
    source: LeaseSpanSource;
    points: string[];
    batches: string[][];
  } {
    const leased = new Set(options.leased ?? FILE_HASHES);
    const retired = new Set(options.retired ?? []);
    const lineIds = new Map(FILE_HASHES.map((hash, index) => [hash, 100 + index]));
    const positions = new Map(FILE_HASHES.map((_, index) => [100 + index, index + 1]));
    const leaseForValue = (anchor: string): LeaseIdentityView | undefined => {
      const lineId = lineIds.get(anchor);
      if (lineId === undefined || !leased.has(anchor)) return undefined;
      return {
        lineId,
        servedLineNumber: lineId - 99,
        servedSnapshotHash: "S",
        retiredAt: retired.has(anchor) ? 1 : null,
      };
    };
    const points: string[] = [];
    const batches: string[][] = [];
    const source: LeaseSpanSource = {
      leaseFor: (anchor) => {
        points.push(anchor);
        return leaseForValue(anchor);
      },
      rebasedLineOf: (lineId) => positions.get(lineId),
      anchorHomes: () => [],
      ...(options.withBatch === false
        ? {}
        : {
            leaseForMany: (anchors: readonly string[]) => {
              batches.push([...anchors]);
              const out = new Map<string, LeaseIdentityView>();
              for (const anchor of anchors) {
                if (out.has(anchor)) continue;
                const lease = leaseForValue(anchor);
                if (lease !== undefined) out.set(anchor, lease);
              }
              return out;
            },
          }),
    };
    return { source, points, batches };
  }

  function verify(source: LeaseSpanSource): void {
    verifyServedRange({
      served: SERVED,
      startHash: H0,
      endHash: H5,
      startLine: 1,
      endLine: 6,
      fileHashes: FILE_HASHES,
      fileLines: FILE_LINES,
      leaseSource: source,
    });
  }

  it("batches boundary and span anchors once each and falls back to leaseFor when absent", () => {
    const batched = countingSource({});
    verify(batched.source);
    expect(batched.points).toEqual([]);
    expect(batched.batches).toEqual([[H0, H5], [...FILE_HASHES]]);

    const legacy = countingSource({ withBatch: false });
    verify(legacy.source);
    expect(legacy.batches).toEqual([]);
    expect(legacy.points).toEqual([H0, H5, ...FILE_HASHES]);
  });

  it("collects unique non-null span anchors once for the prefetched map", () => {
    const counted = countingSource({});
    let thrown: unknown;
    try {
      verifyRebasedSpan({
        served: [H0, null, H0],
        servedStart: 1,
        servedEnd: 3,
        rebasedStart: 1,
        rebasedEnd: 3,
        route: { kind: "leased", source: counted.source },
        echo: "echo-block",
        echoRows: [{ position: 0, hash: H0 }],
        where: " in x.ts",
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(DomainError);
    expect(counted.batches).toEqual([[H0]]);
    expect(counted.points).toEqual([]);
  });

  it("keeps identical rejection codes and messages batched versus per-anchor", () => {
    const missingBoundary = (withBatch: boolean) =>
      captureError(() =>
        verifyServedRange({
          served: SERVED,
          startHash: "MISS",
          endHash: H5,
          startLine: 1,
          endLine: 6,
          fileHashes: FILE_HASHES,
          fileLines: FILE_LINES,
          leaseSource: countingSource({ withBatch }).source,
        }),
      );
    expect(missingBoundary(true)).toEqual(missingBoundary(false));
    expect(missingBoundary(true).code).toBe("E_UNKNOWN_ANCHOR");

    const retiredBoundary = (withBatch: boolean) =>
      captureError(() =>
        verifyServedRange({
          served: SERVED,
          startHash: H0,
          endHash: H5,
          startLine: 1,
          endLine: 6,
          fileHashes: FILE_HASHES,
          fileLines: FILE_LINES,
          leaseSource: countingSource({ withBatch, retired: [H0, H5] }).source,
        }),
      );
    expect(retiredBoundary(true)).toEqual(retiredBoundary(false));
    expect(retiredBoundary(true).code).toBe("E_TARGET_LOST");

    const missingInterior = (withBatch: boolean) =>
      captureError(() =>
        verifyServedRange({
          served: SERVED,
          startHash: H0,
          endHash: H5,
          startLine: 1,
          endLine: 6,
          fileHashes: FILE_HASHES,
          fileLines: FILE_LINES,
          leaseSource: countingSource({ withBatch, leased: [H0, H5] }).source,
        }),
      );
    expect(missingInterior(true)).toEqual(missingInterior(false));
    expect(missingInterior(true).code).toBe("E_STALE_RANGE");
    expect(missingInterior(true).message).toContain("line 2 has no served line identity.");
  });

  it("batch-prefetches the drift fallback resolver lazily and falls back per anchor when absent", () => {
    const currentContent = "    alpha\n    beta\n";
    const currentHashes = lineHashesPure(currentContent);
    const served: (string | null)[] = ["OLD1", "OLD2"];
    const servedCanons = [canon("alpha"), canon("beta")];
    const lineByAnchor: Record<string, number> = { OLD1: 1, OLD2: 2 };
    const makeSource = (withBatch: boolean) => {
      const points: string[] = [];
      const batches: string[][] = [];
      const source: LeaseSpanSource = {
        leaseFor: (anchor) => {
          points.push(anchor);
          const line = lineByAnchor[anchor];
          if (line === undefined) return undefined;
          return {
            lineId: 200 + line,
            servedLineNumber: line,
            servedSnapshotHash: "S",
            retiredAt: null,
          };
        },
        rebasedLineOf: (lineId) => (lineId >= 201 && lineId <= 202 ? lineId - 200 : undefined),
        anchorHomes: () => [],
        ...(withBatch
          ? {
              leaseForMany: (anchors: readonly string[]) => {
                batches.push([...anchors]);
                const out = new Map<string, LeaseIdentityView>();
                for (const anchor of anchors) {
                  if (out.has(anchor)) continue;
                  const line = lineByAnchor[anchor];
                  if (line === undefined) continue;
                  out.set(anchor, {
                    lineId: 200 + line,
                    servedLineNumber: line,
                    servedSnapshotHash: "S",
                    retiredAt: null,
                  });
                }
                return out;
              },
            }
          : {}),
      };
      return { source, points, batches };
    };
    const edit = resEdit({ anchor_from: "OLD1", anchor_to: "OLD2", replace_with: "    gamma" });
    const run = (withBatch: boolean) => {
      const counting = makeSource(withBatch);
      const result = applyEdit(
        currentContent,
        edit,
        undefined,
        currentHashes,
        "drift-434.txt",
        served,
        servedCanons,
        undefined,
        undefined,
        counting.source,
      );
      return { result, ...counting };
    };

    const batched = run(true);
    expect(batched.result.content).toBe("    gamma\n");
    expect(batched.points).toEqual([]);
    expect(batched.batches.length).toBeGreaterThan(0);
    expect([...batched.batches[0]!].sort()).toEqual(["OLD1", "OLD2"]);

    const legacy = run(false);
    expect(legacy.result.content).toBe("    gamma\n");
    expect(legacy.batches).toEqual([]);
    expect(legacy.points).toContain("OLD1");
    expect(legacy.points).toContain("OLD2");
  });
});

describe("edit lease flow — transaction count, batching and atomic retirement", () => {
  const LINE_COUNT = 1200;
  const REPLACE_FROM = 100;
  const REPLACE_COUNT = 100;
  const BIG_LINES = Array.from(
    { length: LINE_COUNT },
    (_, index) => `line ${String(index + 1).padStart(4, "0")} ${"x".repeat(8)}`,
  );
  const BIG_CONTENT = `${BIG_LINES.join("\n")}\n`;
  const REPLACEMENT = Array.from(
    { length: REPLACE_COUNT },
    (_, index) => `replacement ${String(index + 1).padStart(4, "0")} ${"y".repeat(8)}`,
  ).join("\n");

  it("serves a 1200-line edit replacing 100 lines with chunked IN lease queries and <=3 transactions", async () => {
    await withTempFile("edit-lease-flow-434.txt", BIG_CONTENT, async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const spy = installSqlSpy();
      try {
        await harness.readTool.execute("r1", { path: "edit-lease-flow-434.txt" });
        const hashes = await seededHashes(BIG_CONTENT, path);
        resetEvents(spy.events);

        const result = await harness.editTool.execute("e1", {
          path: "edit-lease-flow-434.txt",
          anchor_from: hashes[REPLACE_FROM]!,
          anchor_to: hashes[REPLACE_FROM + REPLACE_COUNT - 1]!,
          replace_with: REPLACEMENT,
        });
        expect(getText(result)).toContain("Successfully edited 1 file(s)");

        expect(pointLeaseReads(spy.events)).toEqual([]);
        const chunked = chunkedLeaseReads(spy.events);
        expect(chunked.length).toBeGreaterThan(0);
        expect(chunked.length).toBe(4);
        expect(beginCount(spy.events)).toBe(3);
        const retireRowWrites = spy.events.filter(
          (event) =>
            event.kind === "run" && event.sql.startsWith("UPDATE served_leases SET retired_at"),
        );
        expect(retireRowWrites).toHaveLength(100);

        const blocks = transactionBlocks(spy.events);
        const serveBlock = blocks.find(
          (block) =>
            block.some(
              (event) =>
                event.kind === "run" &&
                event.sql.startsWith("INSERT INTO served_session_meta") &&
                event.sql.includes("mirror_mode"),
            ) &&
            block.some(
              (event) =>
                event.kind === "run" &&
                event.sql.startsWith("INSERT INTO served_session_meta") &&
                event.sql.includes("retired = excluded.retired"),
            ),
        );
        expect(serveBlock).toBeDefined();
        expect(
          serveBlock!.some(
            (event) => event.kind === "run" && event.sql.startsWith("INSERT INTO served_leases"),
          ),
        ).toBe(true);
      } finally {
        spy.restore();
      }
    });
  });

  it("aborts the serve transaction and keeps the serve-not-recorded warning when retirement faults", async () => {
    const original = "alpha\nbravo\ncharlie\ndelta\n";
    const edited = "omega\n";
    await withTempFile("edit-retire-rollback-434.txt", original, async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const hashes = await seededHashes(original, path);
      await harness.readTool.execute("r1", {
        path: "edit-retire-rollback-434.txt",
        offset: 1,
        limit: 1,
      });
      await harness.readTool.execute("r2", {
        path: "edit-retire-rollback-434.txt",
        offset: 4,
        limit: 1,
      });
      const beforeServed = await withWorkspace(cwd, () => loadServed("test-session", path));
      const beforeRetired = await withWorkspace(cwd, () =>
        loadRetiredAnchors("test-session", path),
      );
      const resultHashes = await seededHashes(edited, path);

      const store = await withWorkspace(cwd, () => loadServedStore());
      const originalUpsert = store.upsertRetiredAnchors.bind(store);
      let retireWrites = 0;
      store.upsertRetiredAnchors = (
        retireSession: string,
        retirePath: string,
        hashesJson: string,
      ): void => {
        retireWrites += 1;
        if (retireWrites >= 1) throw new Error("induced retire fault");
        originalUpsert(retireSession, retirePath, hashesJson);
      };
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});

      try {
        const result = await harness.editTool.execute("e1", {
          path: "edit-retire-rollback-434.txt",
          anchor_from: hashes[0]!,
          anchor_to: hashes[3]!,
          replace_with: "omega",
        });
        expect(await readFile(path, "utf8")).toBe(edited);
        const text = getText(result);
        expect(text).toContain("WARNING: the edit applied and stands");
        expect(text).toContain("NOT recorded as served");
        expect(errorLog).toHaveBeenCalled();
        expect(retireWrites).toBe(1);
      } finally {
        store.upsertRetiredAnchors = originalUpsert;
        errorLog.mockRestore();
      }

      const afterServed = await withWorkspace(cwd, () => loadServed("test-session", path));
      expect(afterServed).toEqual(beforeServed);
      const afterRetired = await withWorkspace(cwd, () => loadRetiredAnchors("test-session", path));
      expect([...afterRetired].sort()).toEqual([...beforeRetired].sort());
      for (const hash of hashes) expect(afterRetired.has(hash)).toBe(false);
      const lease = await withWorkspace(cwd, async () => {
        const hashStore = (await loadHashStore()) as InternalHashStore;
        return hashStore.leaseFor("test-session", path, resultHashes[0]!);
      });
      expect(lease).toBeUndefined();
    });
  });

  it("recordServedTruncated returns false and rolls back serve when retirement throws", async () => {
    const content = "alpha\nbravo edited\ncharlie\n";
    await withTempFile(
      "serve-retire-fault-434.txt",
      "alpha\nbravo\ncharlie\n",
      async ({ cwd, path }) => {
        const sessionKey = "serve-retire-fault-434";
        const hashes = await seededHashes(content, path);
        const rows = hashes.map((hash, position) => ({ position, hash }));
        const store = await withWorkspace(cwd, () => loadServedStore());
        const originalUpsert = store.upsertRetiredAnchors.bind(store);
        let retireWrites = 0;
        store.upsertRetiredAnchors = (
          retireSession: string,
          retirePath: string,
          hashesJson: string,
        ): void => {
          retireWrites += 1;
          if (retireWrites >= 1) throw new Error("induced retire fault");
          originalUpsert(retireSession, retirePath, hashesJson);
        };
        const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          const landed = await withWorkspace(cwd, () =>
            recordServedTruncated(sessionKey, path, rows, 3, 0, undefined, {
              content,
              hashes,
              retireHashes: ["AAAA"],
            }),
          );
          expect(landed).toBe(false);
          expect(retireWrites).toBe(1);
        } finally {
          store.upsertRetiredAnchors = originalUpsert;
          errorLog.mockRestore();
        }
        const served = await withWorkspace(cwd, () => loadServed(sessionKey, path));
        expect(served).toEqual([]);
        const retired = await withWorkspace(cwd, () => loadRetiredAnchors(sessionKey, path));
        expect(retired.has("AAAA")).toBe(false);
        const lease = await withWorkspace(cwd, async () => {
          const hashStore = (await loadHashStore()) as InternalHashStore;
          return hashStore.leaseFor(sessionKey, path, hashes[0]!);
        });
        expect(lease).toBeUndefined();
      },
    );
  });

  it("folds unserved interior anchors freed by an edit into the serve retirement", async () => {
    const content = "alpha\nbravo\ncharlie\ndelta\n";
    await withTempFile("edit-retire-interior-434.txt", content, async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const hashes = await seededHashes(content, path);
      await harness.readTool.execute("r1", {
        path: "edit-retire-interior-434.txt",
        offset: 1,
        limit: 1,
      });
      await harness.readTool.execute("r2", {
        path: "edit-retire-interior-434.txt",
        offset: 4,
        limit: 1,
      });
      await harness.editTool.execute("e1", {
        path: "edit-retire-interior-434.txt",
        anchor_from: hashes[0]!,
        anchor_to: hashes[3]!,
        replace_with: "omega",
      });
      expect(await readFile(path, "utf8")).toBe("omega\n");
      const retired = await withWorkspace(cwd, () => loadRetiredAnchors("test-session", path));
      for (const hash of hashes) expect(retired.has(hash)).toBe(true);
    });
  });

  it("retires anchors only inside the serve unit's session and path", async () => {
    const content = "alpha\nbravo\n";
    await withTempFile("serve-retire-scope-434.txt", content, async ({ cwd, path }) => {
      const hashes = await seededHashes(content, path);
      const rows = hashes.map((hash, position) => ({ position, hash }));
      const otherPath = join(cwd, "other-scope-434.txt");
      await withWorkspace(cwd, async () => {
        await recordServedTruncated("s1", path, rows, 2, 0, undefined, {
          content,
          hashes,
          retireHashes: ["AAAA"],
        });
        await recordServedTruncated("s2", path, rows, 2, 0, undefined, { content, hashes });
      });
      await withWorkspace(cwd, async () => {
        expect((await loadRetiredAnchors("s1", path)).has("AAAA")).toBe(true);
        expect((await loadRetiredAnchors("s2", path)).has("AAAA")).toBe(false);
        expect((await loadRetiredAnchors("s1", otherPath)).has("AAAA")).toBe(false);
      });
    });
  });
});
