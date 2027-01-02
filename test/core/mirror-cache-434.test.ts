/**
 * Ticket #434 item 4: mirror-cache invalidation scoping. Proves a warm dense/spans mirror stays
 * cached across unrelated meta-column writes and `updated_at` bumps, mirror writes forget only the
 * affected `(session, path)` key, the cache stays bounded at eight entries, and external row or
 * snapshot mutations invalidate instead of serving stale anchors.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import {
  loadHashStore,
  loadServedStore,
  shutdownHashStore,
  type InternalHashStore,
  type ServedPersistence,
} from "../../src/hash-store.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import { snapshotHashFor } from "../../src/snapshot-store/lineage-store.js";
import { encodeSpansPayload } from "../../src/served-mirror-codec.js";
import { hashStorePath } from "../../src/store-tenancy.js";
import { getWritableTempRoot } from "../support/fixtures.js";
import { seededHashes } from "../support/anchors.js";

beforeAll(async () => {
  await initHasher();
});

const SESSION = "mirror-cache-434";
const GENERATION_SQL = "SELECT generation FROM snapshot_chunk_bytes WHERE id = 1";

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

function decodeReads(log: SqlLog): string[] {
  return [...log.gets, ...log.alls].filter(
    (sql) => sql === GENERATION_SQL || sql.startsWith("SELECT chunk_hash"),
  );
}

function execSql(sql: string, ...params: (string | number | null | Uint8Array)[]): void {
  const db = new DatabaseSync(hashStorePath());
  try {
    db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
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

function chunkHashForSnapshot(snapshotId: number): Uint8Array {
  const db = new DatabaseSync(hashStorePath(), { readOnly: true });
  try {
    const row = db
      .prepare("SELECT lineage, lineage_mode FROM file_snapshots WHERE snapshot_id = ?")
      .get(snapshotId) as { lineage: Uint8Array; lineage_mode: string | null } | undefined;
    expect(row).toBeDefined();
    expect(row!.lineage_mode).toBe("chunked");
    return row!.lineage.slice(0, 8);
  } finally {
    db.close();
  }
}

async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
  const tmpHome = await mkdtemp(join(await getWritableTempRoot(), "mirror-cache-434-"));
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

function contentFor(tag: string): string {
  return `alpha ${tag}\nbravo ${tag}\ncharlie ${tag}\n`;
}

async function seedDense(
  path: string,
  tag: string,
): Promise<{
  store: InternalHashStore;
  served: ServedPersistence;
  anchors: string[];
  snapshotId: number;
  snapshotHash: string;
}> {
  const content = contentFor(tag);
  const store = (await loadHashStore()) as InternalHashStore;
  const anchors = await seededHashes(content, path);
  const snapshot = store.commitSnapshot({ path, content, hashes: anchors });
  const snapshotHash = snapshotHashFor(content);
  const served = await loadServedStore();
  served.writeServedMirror(SESSION, path, { values: anchors, snapshotHash });
  return { store, served, anchors, snapshotId: snapshot.snapshotId, snapshotHash };
}

describe("mirror cache scoping (#434 item 4)", () => {
  it("keeps a dense mirror cache hit across unrelated meta writes and updated_at bumps", async () => {
    await withTempHome(async (home) => {
      const path = join(home, "unrelated.ts");
      const spy = installSqlSpy();
      try {
        const { served, anchors } = await seedDense(path, "unrelated");
        expect(served.getServed(SESSION, path)).toEqual(anchors);
        resetLog(spy.log);
        expect(served.getServed(SESSION, path)).toEqual(anchors);
        expect(decodeReads(spy.log)).toEqual([]);

        served.upsertServedReported(SESSION, path, JSON.stringify([anchors[0]!]));
        served.upsertRetiredAnchors(
          SESSION,
          path,
          JSON.stringify([{ hash: "ZZZZ", deathPos: null }]),
        );
        served.upsertServedCanons(SESSION, path, JSON.stringify(["c1", "c2", "c3"]));
        served.upsertCards(SESSION, path, JSON.stringify([0, 2]));
        served.upsertOutlineFolds(SESSION, path, JSON.stringify([{ startLine: 1, endLine: 2 }]));
        resetLog(spy.log);
        expect(served.getServed(SESSION, path)).toEqual(anchors);
        expect(decodeReads(spy.log)).toEqual([]);

        execSql(
          "UPDATE served_session_meta SET updated_at = ? WHERE session_id = ? AND file_path = ?",
          4242,
          SESSION,
          path,
        );
        resetLog(spy.log);
        const state = served.getServedMirrorState(SESSION, path);
        expect(state.values).toEqual(anchors);
        expect(state.updatedAt).toBe(4242);
        expect(decodeReads(spy.log)).toEqual([]);

        served.clearServedReported(SESSION, path);
        served.clearRetiredAnchors(SESSION, path);
        served.clearCards(SESSION, path);
        served.clearOutlineFolds(SESSION, path);
        served.clearServedCanons(SESSION, path);
        resetLog(spy.log);
        expect(served.getServed(SESSION, path)).toEqual(anchors);
        expect(decodeReads(spy.log)).toEqual([]);
      } finally {
        spy.restore();
      }
    });
  });

  it("forgets only the affected key on a mirror write", async () => {
    await withTempHome(async (home) => {
      const pathA = join(home, "a.ts");
      const pathB = join(home, "b.ts");
      const spy = installSqlSpy();
      try {
        const seededA = await seedDense(pathA, "a");
        const seededB = await seedDense(pathB, "b");
        expect(seededA.served.getServed(SESSION, pathA)).toEqual(seededA.anchors);
        expect(seededB.served.getServed(SESSION, pathB)).toEqual(seededB.anchors);
        resetLog(spy.log);
        expect(seededB.served.getServed(SESSION, pathB)).toEqual(seededB.anchors);
        expect(decodeReads(spy.log)).toEqual([]);

        const replacement = ["AAAA", null, "BBBB"];
        seededA.served.writeServedMirror(SESSION, pathA, { values: replacement });
        resetLog(spy.log);
        expect(seededB.served.getServed(SESSION, pathB)).toEqual(seededB.anchors);
        expect(decodeReads(spy.log)).toEqual([]);
        expect(seededA.served.getServed(SESSION, pathA)).toEqual(replacement);
      } finally {
        spy.restore();
      }
    });
  });

  it("keeps the mirror cache bounded at eight entries", async () => {
    await withTempHome(async (home) => {
      const spy = installSqlSpy();
      try {
        const paths = Array.from({ length: 10 }, (_, index) => join(home, `bounded-${index}.ts`));
        const anchorsByPath: string[][] = [];
        let served: ServedPersistence | undefined;
        for (let index = 0; index < paths.length; index++) {
          const seeded = await seedDense(paths[index]!, `bounded-${index}`);
          anchorsByPath[index] = seeded.anchors;
          served = seeded.served;
        }
        const store = served!;
        for (let index = 0; index < paths.length; index++) {
          expect(store.getServed(SESSION, paths[index]!)).toEqual(anchorsByPath[index]);
        }
        resetLog(spy.log);
        expect(store.getServed(SESSION, paths[9]!)).toEqual(anchorsByPath[9]);
        expect(decodeReads(spy.log)).toEqual([]);
        resetLog(spy.log);
        expect(store.getServed(SESSION, paths[2]!)).toEqual(anchorsByPath[2]);
        expect(decodeReads(spy.log)).toEqual([]);
        resetLog(spy.log);
        expect(store.getServed(SESSION, paths[1]!)).toEqual(anchorsByPath[1]);
        expect(decodeReads(spy.log).length).toBeGreaterThan(0);
        resetLog(spy.log);
        expect(store.getServed(SESSION, paths[0]!)).toEqual(anchorsByPath[0]);
        expect(decodeReads(spy.log).length).toBeGreaterThan(0);
      } finally {
        spy.restore();
      }
    });
  });

  it("invalidates dense entries on external snapshot, chunk and mirror mutations without serving stale anchors", async () => {
    await withTempHome(async (home) => {
      const spy = installSqlSpy();
      try {
        const chunkPath = join(home, "chunk-mutated.ts");
        const chunkSeeded = await seedDense(chunkPath, "chunk");
        expect(chunkSeeded.served.getServed(SESSION, chunkPath)).toEqual(chunkSeeded.anchors);
        const chunkHash = chunkHashForSnapshot(chunkSeeded.snapshotId);
        const raw = new DatabaseSync(hashStorePath(), { readOnly: true });
        let chunkData: Uint8Array | undefined;
        try {
          const row = raw
            .prepare("SELECT data FROM lineage_chunks WHERE chunk_hash = ?")
            .get(chunkHash) as { data: Uint8Array } | undefined;
          chunkData = row?.data;
        } finally {
          raw.close();
        }
        expect(chunkData).toBeDefined();
        const mutated = Uint8Array.from(chunkData!);
        mutated[0] = mutated[0]! ^ 0xff;
        execSql("UPDATE lineage_chunks SET data = ? WHERE chunk_hash = ?", mutated, chunkHash);
        const chunkState = chunkSeeded.served.getServedMirrorState(SESSION, chunkPath);
        expect(chunkState.invalidated).toBe(true);
        expect(chunkState.values).toEqual([]);
        expect(rawMetaRow(SESSION, chunkPath)!["mirror_mode"]).toBeNull();
        expect(chunkSeeded.served.getServed(SESSION, chunkPath)).toEqual([]);

        const deleteChunkPath = join(home, "chunk-deleted.ts");
        const deleteSeeded = await seedDense(deleteChunkPath, "chunk-delete");
        expect(deleteSeeded.served.getServed(SESSION, deleteChunkPath)).toEqual(
          deleteSeeded.anchors,
        );
        execSql(
          "DELETE FROM lineage_chunks WHERE chunk_hash = ?",
          chunkHashForSnapshot(deleteSeeded.snapshotId),
        );
        const deleteState = deleteSeeded.served.getServedMirrorState(SESSION, deleteChunkPath);
        expect(deleteState.invalidated).toBe(true);
        expect(deleteState.values).toEqual([]);

        const deletedSnapshotPath = join(home, "snapshot-deleted.ts");
        const deletedSeeded = await seedDense(deletedSnapshotPath, "snapshot-deleted");
        expect(deletedSeeded.served.getServed(SESSION, deletedSnapshotPath)).toEqual(
          deletedSeeded.anchors,
        );
        execSql("DELETE FROM file_snapshots WHERE snapshot_id = ?", deletedSeeded.snapshotId);
        const deletedState = deletedSeeded.served.getServedMirrorState(
          SESSION,
          deletedSnapshotPath,
        );
        expect(deletedState.invalidated).toBe(true);
        expect(deletedState.values).toEqual([]);
        expect(deletedSeeded.served.getServed(SESSION, deletedSnapshotPath)).toEqual([]);

        const tamperedIdPath = join(home, "snapshot-id-tampered.ts");
        const idSeeded = await seedDense(tamperedIdPath, "id-tampered");
        expect(idSeeded.served.getServed(SESSION, tamperedIdPath)).toEqual(idSeeded.anchors);
        execSql(
          "UPDATE served_session_meta SET mirror_snapshot_id = ? WHERE session_id = ? AND file_path = ?",
          idSeeded.snapshotId + 999,
          SESSION,
          tamperedIdPath,
        );
        const idState = idSeeded.served.getServedMirrorState(SESSION, tamperedIdPath);
        expect(idState.invalidated).toBe(true);
        expect(idState.values).toEqual([]);
        expect(idSeeded.served.getServed(SESSION, tamperedIdPath)).toEqual([]);

        const detachedPath = join(home, "detached-hashes.ts");
        const detachedSeeded = await seedDense(detachedPath, "detached");
        expect(detachedSeeded.served.getServed(SESSION, detachedPath)).toEqual(
          detachedSeeded.anchors,
        );
        execSql(
          "UPDATE served_session_meta SET hashes = ? WHERE session_id = ? AND file_path = ?",
          '["AAAA"]',
          SESSION,
          detachedPath,
        );
        const detachedState = detachedSeeded.served.getServedMirrorState(SESSION, detachedPath);
        expect(detachedState.invalidated).toBe(true);
        expect(detachedState.values).toEqual([]);
      } finally {
        spy.restore();
      }
    });
  });

  it("observes an external spans payload change instead of serving the cached value", async () => {
    await withTempHome(async (home) => {
      const path = join(home, "spans-external.ts");
      const spy = installSqlSpy();
      try {
        const served = await loadServedStore();
        served.upsertServed(SESSION, path, JSON.stringify(["AAAA", null, "BBBB"]));
        expect(served.getServed(SESSION, path)).toEqual(["AAAA", null, "BBBB"]);
        const next = ["CCCC", "DDDD", null];
        execSql(
          "UPDATE served_session_meta SET hashes = ?, mirror_mode = 'spans' " +
            "WHERE session_id = ? AND file_path = ?",
          encodeSpansPayload(next),
          SESSION,
          path,
        );
        expect(served.getServed(SESSION, path)).toEqual(next);
      } finally {
        spy.restore();
      }
    });
  });

  it("refreshServedMirrorUpdatedAt keeps the cache warm and respects its stale horizon", async () => {
    await withTempHome(async (home) => {
      const path = join(home, "refresh.ts");
      const spy = installSqlSpy();
      try {
        const { store, served, anchors } = await seedDense(path, "refresh");
        expect(served.getServed(SESSION, path)).toEqual(anchors);
        execSql(
          "UPDATE served_session_meta SET updated_at = ? WHERE session_id = ? AND file_path = ?",
          1000,
          SESSION,
          path,
        );
        resetLog(spy.log);
        store.refreshServedMirrorUpdatedAt(SESSION, path, 5000, 4000);
        expect(rawMetaRow(SESSION, path)!["updated_at"]).toBe(5000);
        resetLog(spy.log);
        const state = served.getServedMirrorState(SESSION, path);
        expect(state.values).toEqual(anchors);
        expect(state.updatedAt).toBe(5000);
        expect(decodeReads(spy.log)).toEqual([]);

        store.refreshServedMirrorUpdatedAt(SESSION, path, 9000, 4000);
        expect(rawMetaRow(SESSION, path)!["updated_at"]).toBe(5000);
        expect(
          spy.log.runs.some((sql) => sql.startsWith("UPDATE served_session_meta SET updated_at")),
        ).toBe(true);
      } finally {
        spy.restore();
      }
    });
  });
});
