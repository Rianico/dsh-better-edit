/**
 * Ticket #434 items 1-3: read seam statement counts and no-op write skips on the warm read path,
 * canonical sparse/legacy canons storage with fail-closed corruption handling, shared line-start
 * slicing parity, and the duplicate snapshot-commit skip in the `lineHashes` previous branch.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { hashStorePath } from "../../src/store-tenancy.js";
import { readAndServe } from "../../src/read-and-serve.js";
import { readView } from "../../src/file-view.js";
import { localIO } from "../../src/fs-bridge.js";
import {
  decodeCanonsPayload,
  encodeCanonsPayload,
  loadHashStore,
  loadServedStore,
  type InternalHashStore,
  type ServedPersistence,
} from "../../src/hash-store.js";
import { clearDriftReported, markDriftReported, recordServed } from "../../src/session-view.js";
import { lineHashes, type HashAlignmentOptions } from "../../src/hashline/hash.js";
import { canon, initHasher } from "../../src/hashline/hash-assign.js";
import {
  attachValidatedLines,
  sliceVisLines,
  sliceVisLinesAt,
  splitLines,
  validatedLinesOf,
  visLines,
  visLineStarts,
} from "../../src/utils.js";
import { splitVisibleLines } from "../../src/selection-note/text-lines.js";
import { seededHashes } from "../support/anchors.js";
import { withTempFile } from "../support/fixtures.js";

beforeAll(async () => {
  await initHasher();
});

const SESSION = "read-seam-434";

const WIDE_META_SELECT =
  "SELECT hashes, mirror_mode, mirror_snapshot_id, mirror_snapshot_hash, reported, retired, canons, cards, outline_folds, updated_at FROM served_session_meta";

interface SqlLog {
  gets: string[];
  alls: string[];
  runs: string[];
  execs: string[];
}

interface StmtLike {
  get: (...args: unknown[]) => unknown;
  all: (...args: unknown[]) => unknown;
  run: (...args: unknown[]) => unknown;
}

function installSqlSpy(): { log: SqlLog; restore: () => void } {
  const log: SqlLog = { gets: [], alls: [], runs: [], execs: [] };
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
      log.gets.push(sql);
      return realGet(...args);
    };
    const realAll = view.all.bind(statement);
    view.all = (...args: unknown[]) => {
      log.alls.push(sql);
      return realAll(...args);
    };
    const realRun = view.run.bind(statement);
    view.run = (...args: unknown[]) => {
      log.runs.push(sql);
      return realRun(...args);
    };
    return statement;
  };
  proto.exec = function (this: DatabaseSync, sql: string): void {
    log.execs.push(sql);
    return realExec.call(this, sql);
  };
  return {
    log,
    restore: () => {
      proto.prepare = realPrepare;
      proto.exec = realExec;
    },
  };
}

function resetLog(log: SqlLog): void {
  log.gets.length = 0;
  log.alls.length = 0;
  log.runs.length = 0;
  log.execs.length = 0;
}

function metaWrites(log: SqlLog): string[] {
  return log.runs.filter(
    (sql) =>
      sql.startsWith("UPDATE served_session_meta") ||
      sql.startsWith("INSERT INTO served_session_meta"),
  );
}

function wideMetaSelects(log: SqlLog): string[] {
  return [...log.gets, ...log.alls].filter((sql) => sql.includes(WIDE_META_SELECT));
}

function beginCount(log: SqlLog): number {
  return log.execs.filter((sql) => sql.trim().startsWith("BEGIN")).length;
}

function rawMetaRow(sessionKey: string, path: string): Record<string, unknown> | undefined {
  const db = new DatabaseSync(hashStorePath(), { readOnly: true });
  try {
    return db
      .prepare("SELECT * FROM served_session_meta WHERE session_id = ? AND file_path = ?")
      .get(sessionKey, path) as Record<string, unknown> | undefined;
  } finally {
    db.close();
  }
}

function execSql(sql: string, ...params: (string | number | null)[]): void {
  const db = new DatabaseSync(hashStorePath());
  try {
    db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
}

function lines(count: number, tag: string): string {
  return `${Array.from({ length: count }, (_, index) => `${tag} line ${index + 1} ${"x".repeat(8)}`).join("\n")}\n`;
}

function referenceSplitVisibleLines(text: string): string[] {
  const normalized = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const lf = normalized.replace(/\r\n?/g, "\n");
  if (lf === "") return [];
  const withoutSentinel = lf.endsWith("\n") ? lf.slice(0, -1) : lf;
  return withoutSentinel.split("\n");
}

describe("warm read write suppression (#434 items 1 & 3)", () => {
  it("a second identical full read performs zero meta writes, zero wide meta selects and one transaction", async () => {
    const content = lines(1000, "full");
    await withTempFile("warm-full-434.txt", content, async ({ cwd }) => {
      const io = localIO();
      const absolutePath = await io.resolve("warm-full-434.txt", cwd);
      const spy = installSqlSpy();
      try {
        await readAndServe(io, "warm-full-434.txt", cwd, { sessionKey: SESSION });
        const store = (await loadHashStore()) as InternalHashStore;
        const upsertSpy = vi.spyOn(store, "upsertSnapshot");
        const mirrorSpy = vi.spyOn(store, "writeServedMirror");
        execSql(
          "UPDATE served_session_meta SET updated_at = ? WHERE session_id = ? AND file_path = ?",
          1000,
          SESSION,
          absolutePath,
        );
        const before = rawMetaRow(SESSION, absolutePath)!;
        resetLog(spy.log);

        await readAndServe(io, "warm-full-434.txt", cwd, { sessionKey: SESSION });

        expect(metaWrites(spy.log)).toEqual([]);
        expect(wideMetaSelects(spy.log)).toEqual([]);
        expect(beginCount(spy.log)).toBe(1);
        expect(upsertSpy).not.toHaveBeenCalled();
        expect(mirrorSpy).not.toHaveBeenCalled();
        const after = rawMetaRow(SESSION, absolutePath)!;
        expect(after["updated_at"]).toBe(1000);
        expect(after["canons"]).toBe(before["canons"]);
        expect(after["reported"]).toBeNull();
        upsertSpy.mockRestore();
        mirrorSpy.mockRestore();
      } finally {
        spy.restore();
      }
    });
  });

  it("a second identical deep page read writes nothing and keeps the compact sparse canons mirror", async () => {
    const content = lines(20000, "page");
    await withTempFile("warm-page-434.txt", content, async ({ cwd }) => {
      const io = localIO();
      const absolutePath = await io.resolve("warm-page-434.txt", cwd);
      const spy = installSqlSpy();
      try {
        await readAndServe(io, "warm-page-434.txt", cwd, {
          sessionKey: SESSION,
          offset: 9999,
          limit: 202,
        });
        const store = (await loadServedStore()) as ServedPersistence;
        execSql(
          "UPDATE served_session_meta SET updated_at = ? WHERE session_id = ? AND file_path = ?",
          1000,
          SESSION,
          absolutePath,
        );
        const before = rawMetaRow(SESSION, absolutePath)!;
        const canonsRaw = before["canons"] as string;
        expect(canonsRaw.startsWith('{"len":10200,"at":{')).toBe(true);
        expect(canonsRaw.length).toBeLessThan(20000);
        resetLog(spy.log);

        const second = await readAndServe(io, "warm-page-434.txt", cwd, {
          sessionKey: SESSION,
          offset: 9999,
          limit: 202,
        });

        expect(second.text).toContain("page line 9999");
        expect(metaWrites(spy.log)).toEqual([]);
        expect(wideMetaSelects(spy.log)).toEqual([]);
        expect(beginCount(spy.log)).toBe(1);
        const after = rawMetaRow(SESSION, absolutePath)!;
        expect(after["updated_at"]).toBe(1000);
        expect(after["canons"]).toBe(canonsRaw);
        const canons = store.getServedCanons(SESSION, absolutePath);
        expect(canons).toHaveLength(10200);
        expect(canons[9998]).toBe(canon(`${"page line 9999"} ${"x".repeat(8)}`));
      } finally {
        spy.restore();
      }
    });
  });

  it("skips the previous-path canons load for a sparse page session", async () => {
    const content = lines(12, "sparse");
    await withTempFile("sparse-canons-434.txt", content, async ({ cwd }) => {
      const io = localIO();
      await readAndServe(io, "sparse-canons-434.txt", cwd, {
        sessionKey: SESSION,
        offset: 5,
        limit: 2,
      });
      const store = (await loadHashStore()) as InternalHashStore;
      const canonsSpy = vi.spyOn(store, "getServedCanons");
      try {
        await readAndServe(io, "sparse-canons-434.txt", cwd, {
          sessionKey: SESSION,
          offset: 5,
          limit: 2,
        });
        expect(canonsSpy).toHaveBeenCalledTimes(1);
      } finally {
        canonsSpy.mockRestore();
      }
    });
  });
});

describe("canons codec and fail-closed store semantics (#434 item 1)", () => {
  it("round-trips sparse and legacy dense payloads deterministically", () => {
    const dense = ["alpha", "bravo", "charlie"];
    expect(encodeCanonsPayload(dense)).toBe('["alpha","bravo","charlie"]');
    expect(decodeCanonsPayload('["alpha","bravo","charlie"]')).toEqual(dense);

    const sparseValues: (string | null)[] = [
      ...Array.from({ length: 60 }, () => null),
      "delta",
      null,
      "echo",
    ];
    const payload = encodeCanonsPayload(sparseValues);
    expect(payload.startsWith('{"len":63,"at":{"60":"delta","62":"echo"}}')).toBe(true);
    expect(decodeCanonsPayload(payload)).toEqual(sparseValues);
    expect(encodeCanonsPayload(decodeCanonsPayload(payload)!)).toBe(payload);

    expect(decodeCanonsPayload('["legacy",null,"dense"]')).toEqual(["legacy", null, "dense"]);
    expect(decodeCanonsPayload('{"len":0,"at":{}}')).toEqual([]);
  });

  it("fails closed on every malformed canons payload shape", () => {
    const invalid = [
      "not json",
      "null",
      "42",
      '"text"',
      "[42]",
      '["ok", 42]',
      '{"len":-1,"at":{}}',
      '{"len":1.5,"at":{}}',
      '{"len":2,"at":{"01":"x"}}',
      '{"len":2,"at":{"2":"x"}}',
      '{"len":2,"at":{"0":42}}',
      '{"len":2,"at":[]}',
      '{"len":2}',
      '{"len":2,"at":null}',
    ];
    for (const raw of invalid) expect(decodeCanonsPayload(raw), raw).toBeUndefined();
  });

  it("reads legacy dense arrays, stores canonical sparse payloads and skips unchanged rewrites", async () => {
    await withTempFile("canons-rt-434.txt", "a\nb", async ({ cwd }) => {
      const path = await localIO().resolve("canons-rt-434.txt", cwd);
      const store = await loadServedStore();
      const values: (string | null)[] = [
        ...Array.from({ length: 80 }, () => null),
        "gamma",
        "delta",
      ];
      store.upsertServedCanons(SESSION, path, JSON.stringify(values));
      const raw = rawMetaRow(SESSION, path)!;
      expect(raw["canons"]).toBe(encodeCanonsPayload(values));
      expect((raw["canons"] as string).startsWith('{"len":82,"at":{')).toBe(true);
      expect(store.getServedCanons(SESSION, path)).toEqual(values);
      expect(store.servedCanonsMatch(SESSION, path, JSON.stringify(values))).toBe(true);
      expect(store.servedCanonsMatch(SESSION, path, JSON.stringify(["other"]))).toBe(false);

      execSql(
        "UPDATE served_session_meta SET canons = ? WHERE session_id = ? AND file_path = ?",
        '[ "legacy", null, "dense" ]',
        SESSION,
        path,
      );
      expect(store.getServedCanons(SESSION, path)).toEqual(["legacy", null, "dense"]);
      expect(store.servedCanonsMatch(SESSION, path, '["legacy",null,"dense"]')).toBe(false);
      store.upsertServedCanons(SESSION, path, '["legacy",null,"dense"]');
      expect(rawMetaRow(SESSION, path)!["canons"]).toBe(
        encodeCanonsPayload(["legacy", null, "dense"]),
      );
      expect(store.servedCanonsMatch(SESSION, path, '["legacy",null,"dense"]')).toBe(true);
    });
  });

  it("deletes the row on corrupt canons and lets a full read overwrite corrupt bytes safely", async () => {
    await withTempFile("canons-corrupt-434.txt", "alpha\nbravo\ncharlie\n", async ({ cwd }) => {
      const io = localIO();
      const path = await io.resolve("canons-corrupt-434.txt", cwd);
      const store = await loadServedStore();
      store.upsertServed(SESSION, path, '["a001"]');
      execSql(
        "UPDATE served_session_meta SET canons = ? WHERE session_id = ? AND file_path = ?",
        "not json",
        SESSION,
        path,
      );
      expect(store.getServedCanons(SESSION, path)).toEqual([]);
      expect(rawMetaRow(SESSION, path)).toBeUndefined();

      const content = "alpha\nbravo\ncharlie\n";
      const anchors = await seededHashes(content, path);
      const rows = anchors.map((hash, position) => ({ position, hash }));
      const ok = await recordServed(SESSION, path, rows, 3, {
        hashes: anchors,
        canons: ["alpha", "bravo", "charlie"],
        content,
        fullRead: true,
      });
      expect(ok).toBe(true);
      execSql(
        "UPDATE served_session_meta SET canons = ? WHERE session_id = ? AND file_path = ?",
        '{"len":3,"at":{"0":42}}',
        SESSION,
        path,
      );
      const repaired = await recordServed(SESSION, path, rows, 3, {
        hashes: anchors,
        canons: ["alpha", "bravo", "charlie"],
        content,
        fullRead: true,
      });
      expect(repaired).toBe(true);
      expect(store.getServedCanons(SESSION, path)).toEqual(["alpha", "bravo", "charlie"]);
      expect(store.getServed(SESSION, path)).toEqual(anchors);
    });
  });
});

describe("no-op clear guards and drift report skip (#434 item 3)", () => {
  it("no-op clears leave the row and updated_at untouched, and real clears bump it", async () => {
    await withTempFile("clears-434.txt", "a\nb", async ({ cwd }) => {
      const path = await localIO().resolve("clears-434.txt", cwd);
      const spy = installSqlSpy();
      try {
        const store = await loadServedStore();
        store.upsertServed(SESSION, path, '["a001"]');
        execSql(
          "UPDATE served_session_meta SET updated_at = ? WHERE session_id = ? AND file_path = ?",
          2000,
          SESSION,
          path,
        );
        resetLog(spy.log);
        store.clearOutlineFolds(SESSION, path);
        store.clearRetiredAnchors(SESSION, path);
        store.clearCards(SESSION, path);
        store.clearServedReported(SESSION, path);
        store.clearServedCanons(SESSION, path);
        expect(metaWrites(spy.log)).toEqual([]);
        expect(rawMetaRow(SESSION, path)!["updated_at"]).toBe(2000);

        store.upsertServedReported(SESSION, path, JSON.stringify(["AAAA"]));
        store.upsertRetiredAnchors(
          SESSION,
          path,
          JSON.stringify([{ hash: "AAAA", deathPos: null }]),
        );
        store.upsertCards(SESSION, path, JSON.stringify([1]));
        store.upsertOutlineFolds(SESSION, path, JSON.stringify([{ startLine: 1, endLine: 1 }]));
        store.upsertServedCanons(SESSION, path, JSON.stringify(["a"]));
        execSql(
          "UPDATE served_session_meta SET updated_at = ? WHERE session_id = ? AND file_path = ?",
          3000,
          SESSION,
          path,
        );
        const seeded = rawMetaRow(SESSION, path)!;
        const nowSpy = vi.spyOn(Date, "now").mockReturnValue(9000);
        try {
          store.clearServedReported(SESSION, path);
          store.clearRetiredAnchors(SESSION, path);
          store.clearCards(SESSION, path);
          store.clearOutlineFolds(SESSION, path);
          store.clearServedCanons(SESSION, path);
        } finally {
          nowSpy.mockRestore();
        }
        const cleared = rawMetaRow(SESSION, path)!;
        expect(cleared["updated_at"]).toBe(9000);
        expect(cleared["reported"]).toBeNull();
        expect(cleared["retired"]).toBeNull();
        expect(cleared["cards"]).toBeNull();
        expect(cleared["outline_folds"]).toBeNull();
        expect(cleared["canons"]).toBeNull();
        expect(seeded["updated_at"]).toBe(3000);
      } finally {
        spy.restore();
      }
    });
  });

  it("skips the clearDriftReported transaction when reported is already NULL", async () => {
    await withTempFile("reported-434.txt", "a\nb", async ({ cwd }) => {
      const path = await localIO().resolve("reported-434.txt", cwd);
      const spy = installSqlSpy();
      try {
        const store = await loadServedStore();
        store.upsertServed(SESSION, path, '["a001"]');
        resetLog(spy.log);
        await clearDriftReported(SESSION, path);
        expect(beginCount(spy.log)).toBe(0);
        expect(metaWrites(spy.log)).toEqual([]);

        await markDriftReported(SESSION, path, ["AAAA"]);
        expect(rawMetaRow(SESSION, path)!["reported"]).toBe(JSON.stringify(["AAAA"]));
        resetLog(spy.log);
        await clearDriftReported(SESSION, path);
        expect(beginCount(spy.log)).toBe(1);
        expect(rawMetaRow(SESSION, path)!["reported"]).toBeNull();
      } finally {
        spy.restore();
      }
    });
  });
});

describe("lineHashes previous-branch duplicate snapshot skip (#434 item 3)", () => {
  const CONTENT = "alpha\nbravo\ncharlie\n";

  it("reuses previous anchors and skips the duplicate snapshot upsert when the stored snapshot matches", async () => {
    await withTempFile("lh-reuse-434.txt", CONTENT, async ({ cwd }) => {
      const io = localIO();
      const absolutePath = await io.resolve("lh-reuse-434.txt", cwd);
      const statKey = (await io.statVersion(absolutePath))!;
      const seeds = await lineHashes(
        CONTENT,
        absolutePath,
        undefined,
        undefined,
        true,
        new Set(),
        new Set(),
        {
          enabled: true,
          statKey,
        } as HashAlignmentOptions,
      );
      expect(seeds).toEqual(await seededHashes(CONTENT, absolutePath));
      const store = (await loadHashStore()) as InternalHashStore;
      const upsertSpy = vi.spyOn(store, "upsertSnapshot");
      const previous = {
        content: splitLines(CONTENT)
          .map((line) => canon(line))
          .join("\n"),
        hashes: seeds,
      };
      try {
        const reused = await lineHashes(
          CONTENT,
          absolutePath,
          previous,
          undefined,
          true,
          new Set(),
          new Set(),
          { enabled: true, statKey } as HashAlignmentOptions,
        );
        expect(reused).toEqual(seeds);
        expect(upsertSpy).not.toHaveBeenCalled();
      } finally {
        upsertSpy.mockRestore();
      }
    });
  });

  it("persists when the stat key changed and falls back on stat lookup failure", async () => {
    await withTempFile("lh-stat-434.txt", CONTENT, async ({ cwd }) => {
      const io = localIO();
      const absolutePath = await io.resolve("lh-stat-434.txt", cwd);
      const statKey = (await io.statVersion(absolutePath))!;
      const seeds = await lineHashes(
        CONTENT,
        absolutePath,
        undefined,
        undefined,
        true,
        new Set(),
        new Set(),
        {
          enabled: true,
          statKey,
        } as HashAlignmentOptions,
      );
      const store = (await loadHashStore()) as InternalHashStore;
      const previous = {
        content: splitLines(CONTENT)
          .map((line) => canon(line))
          .join("\n"),
        hashes: seeds,
      };

      const upsertSpy = vi.spyOn(store, "upsertSnapshot");
      try {
        const otherKey = "stat-key-other-434";
        const result = await lineHashes(
          CONTENT,
          absolutePath,
          previous,
          undefined,
          true,
          new Set(),
          new Set(),
          { enabled: true, statKey: otherKey } as HashAlignmentOptions,
        );
        expect(result).toEqual(seeds);
        expect(upsertSpy).toHaveBeenCalledTimes(1);
        expect(store.statSnapshotFor(absolutePath, otherKey)?.anchors()).toEqual(seeds);
      } finally {
        upsertSpy.mockRestore();
      }

      execSql("UPDATE file_snapshots SET stat_key = ? WHERE path = ?", statKey, absolutePath);
      const up2 = vi.spyOn(store, "upsertSnapshot");
      const statSpy = vi.spyOn(store, "statSnapshotFor").mockImplementation(() => {
        throw new Error("stat lookup injected failure");
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const result = await lineHashes(
          CONTENT,
          absolutePath,
          previous,
          undefined,
          true,
          new Set(),
          new Set(),
          { enabled: true, statKey } as HashAlignmentOptions,
        );
        expect(result).toEqual(seeds);
        expect(up2).toHaveBeenCalledTimes(1);
        expect(errorSpy).toHaveBeenCalled();
      } finally {
        statSpy.mockRestore();
        errorSpy.mockRestore();
        up2.mockRestore();
      }
    });
  });

  it("reallocates retired lines when removedHashes is non-empty", async () => {
    await withTempFile("lh-removed-434.txt", CONTENT, async ({ cwd }) => {
      const io = localIO();
      const absolutePath = await io.resolve("lh-removed-434.txt", cwd);
      const statKey = (await io.statVersion(absolutePath))!;
      const seeds = await lineHashes(
        CONTENT,
        absolutePath,
        undefined,
        undefined,
        true,
        new Set(),
        new Set(),
        {
          enabled: true,
          statKey,
        } as HashAlignmentOptions,
      );
      const store = (await loadHashStore()) as InternalHashStore;
      const upsertSpy = vi.spyOn(store, "upsertSnapshot");
      try {
        const result = await lineHashes(
          CONTENT,
          absolutePath,
          {
            content: splitLines(CONTENT)
              .map((line) => canon(line))
              .join("\n"),
            hashes: seeds,
            removedHashes: new Set([seeds[0]!]),
          },
          undefined,
          true,
          new Set(),
          new Set(),
          { enabled: true, statKey } as HashAlignmentOptions,
        );
        expect(result[0]).not.toBe(seeds[0]);
        expect(result.slice(1)).toEqual(seeds.slice(1));
        expect(upsertSpy).toHaveBeenCalledTimes(1);
      } finally {
        upsertSpy.mockRestore();
      }
    });
  });
});

describe("shared line-start slicing (#434 item 2)", () => {
  it("matches sliceVisLines over edge, BOM/CRLF and random corpora", () => {
    const corpus = [
      "",
      "\n",
      "\n\n",
      "a",
      "a\n",
      "a\nb",
      "a\nb\n",
      "a\r\nb\r\nc",
      "a\r\nb\rc\n",
      "\uFEFFa\r\nb\rc\n",
      "\uFEFF",
      "\uFEFF\r\n",
      "\n\n\n\n",
      "   \n\t\n",
    ];
    let state = 0x434;
    const rand = (): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
    const parts = ["a", "bc", " ", "\t", "\n", "\r", "\r\n", "\uFEFF", "é"];
    for (let trial = 0; trial < 120; trial++) {
      let raw = "";
      const length = Math.floor(rand() * 20);
      for (let index = 0; index < length; index++) raw += parts[Math.floor(rand() * parts.length)]!;
      corpus.push(raw);
    }
    for (const text of corpus) {
      const expected = visLines(text);
      const starts = visLineStarts(text);
      expect(starts.length, JSON.stringify(text)).toBe(expected.length);
      for (let start = 0; start <= expected.length + 1; start++) {
        for (let end = start; end <= expected.length + 1; end++) {
          expect(
            sliceVisLinesAt(text, starts, start, end),
            `${JSON.stringify(text)}[${start},${end}]`,
          ).toEqual(sliceVisLines(text, start, end));
        }
        const bounded = visLineStarts(text, start + 1);
        if (start <= expected.length) {
          expect(sliceVisLinesAt(text, bounded, 0, start)).toEqual(sliceVisLines(text, 0, start));
        }
      }
      expect(sliceVisLinesAt(text, starts, 0, expected.length)).toEqual(expected);
    }
    for (let start = -4; start <= 3; start++) {
      for (let end = -4; end <= 3; end++) {
        expect(sliceVisLines("a\nb\nc\n", start, end)).toEqual(
          visLines("a\nb\nc\n").slice(start, end),
        );
      }
    }
  });

  it("attaches validated lines to warm window ranges for the serve seam", async () => {
    const content = `${Array.from({ length: 120 }, (_, index) => `warm line ${index + 1}`).join("\n")}\n`;
    await withTempFile("attach-lines-434.txt", content, async ({ cwd }) => {
      const io = localIO();
      await readAndServe(io, "attach-lines-434.txt", cwd, { sessionKey: "attach-seed" });
      const view = await readView(io, "attach-lines-434.txt", cwd, { offset: 50, limit: 7 });
      expect(view.statWindow).toBeDefined();
      const expected = splitLines(content);
      for (const range of view.statWindow!.ranges) {
        expect(validatedLinesOf(range)).toEqual(expected.slice(range.startLine - 1, range.endLine));
      }
      const carrier = { startLine: 1, endLine: 1, hashes: ["AAAA"] };
      expect(validatedLinesOf(carrier)).toBeUndefined();
      attachValidatedLines(carrier, ["one"]);
      expect(validatedLinesOf(carrier)).toEqual(["one"]);
      const recorded = await readAndServe(io, "attach-lines-434.txt", cwd, {
        sessionKey: "attach-page",
        offset: 50,
        limit: 7,
      });
      const store = await loadServedStore();
      const canons = store.getServedCanons("attach-page", recorded.absolutePath);
      expect(canons[49]).toBe(canon("warm line 50"));
      expect(canons[55]).toBe(canon("warm line 56"));
    });
  });

  it("splitVisibleLines keeps its BOM, CR/CRLF and sentinel contract with the LF fast path", () => {
    const corpus = [
      "",
      "\uFEFF",
      "a",
      "a\n",
      "a\nb",
      "a\nb\n",
      "a\r\nb\r\nc",
      "a\rb\rc",
      "a\r\nb\rc\n",
      "\uFEFFa\r\nb\rc\n",
      "\n",
      "\n\n",
      "\r",
      "\r\n",
      "\uFEFF\r\n",
    ];
    for (const text of corpus) {
      expect(splitVisibleLines(text), JSON.stringify(text)).toEqual(
        referenceSplitVisibleLines(text),
      );
    }
  });
});

describe("read-and-serve failure injection (#434 item 3)", () => {
  it("keeps the serve-not-recorded warning and rolls the serve write back", async () => {
    await withTempFile("serve-fail-434.txt", "one\ntwo\nthree\n", async ({ cwd }) => {
      const io = localIO();
      const store = (await loadHashStore()) as InternalHashStore;
      const mirrorSpy = vi.spyOn(store, "writeServedMirror").mockImplementation(() => {
        throw new Error("injected mirror fault");
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const failed = await readAndServe(io, "serve-fail-434.txt", cwd, {
          sessionKey: "fail-session",
        });
        expect(failed.text).toContain("NOT recorded as served");
        expect(failed.text).toContain("Re-read the file to re-sync before editing.");
        expect(store.getServed("fail-session", failed.absolutePath)).toEqual([]);
        expect(rawMetaRow("fail-session", failed.absolutePath)).toBeUndefined();
      } finally {
        mirrorSpy.mockRestore();
        errorSpy.mockRestore();
      }

      const retried = await readAndServe(io, "serve-fail-434.txt", cwd, {
        sessionKey: "fail-session",
      });
      expect(retried.text).not.toContain("NOT recorded as served");
      expect(store.getServed("fail-session", retried.absolutePath)).toHaveLength(3);
    });
  });

  it("stat lookup failure during a warm full read still serves and records the anchors", async () => {
    await withTempFile("stat-fail-seam-434.txt", "one\ntwo\nthree\n", async ({ cwd }) => {
      const io = localIO();
      await readAndServe(io, "stat-fail-seam-434.txt", cwd, { sessionKey: SESSION });
      const store = (await loadHashStore()) as InternalHashStore;
      const statSpy = vi.spyOn(store, "statSnapshotFor").mockImplementation(() => {
        throw new Error("injected stat fault");
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const second = await readAndServe(io, "stat-fail-seam-434.txt", cwd, {
          sessionKey: SESSION,
        });
        expect(second.text).toContain("one");
        expect(second.text).not.toContain("NOT recorded as served");
        expect(second.served).toHaveLength(3);
      } finally {
        statSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });
  });
});
