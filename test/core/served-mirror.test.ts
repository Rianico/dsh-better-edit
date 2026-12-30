/**
 * Served mirror behavior (#406): codec round-trip and validation, dense binding/read and
 * fail-closed invalidation repair, spans/legacy reads, write-before-lease ordering, mirror
 * cache invalidation, and the mirrorOnly serve option.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  loadHashStore,
  loadServedStore,
  shutdownHashStore,
  type InternalHashStore,
} from "../../src/hash-store.js";
import { recordServed } from "../../src/session-view.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import { SERVED_MAX_LINES } from "../../src/hashline/geometry.js";
import { snapshotHashFor } from "../../src/snapshot-store/lineage-store.js";
import {
  decodeMirrorPayload,
  dedupServedAnchors,
  encodeSpansPayload,
  parseLegacyServedList,
} from "../../src/served-mirror-codec.js";
import { hashStorePath } from "../../src/store-tenancy.js";
import { getWritableTempRoot } from "../support/fixtures.js";
import { validAnchorsFor } from "../support/packed-lineage.js";

beforeAll(async () => {
  await initHasher();
});

const CONTENT = "alpha\nbravo\ncharlie";
const ANCHORS = validAnchorsFor(CONTENT, "served-mirror");
const SESSION = "mirror-session";

async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
  const tmpHome = await mkdtemp(join(await getWritableTempRoot(), "served-mirror-"));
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

async function fileIn(home: string, name: string, content = CONTENT): Promise<string> {
  const path = join(home, name);
  await writeFile(path, content, "utf-8");
  return path;
}

function rowsOf(anchors: readonly string[]): { position: number; hash: string }[] {
  return anchors.map((hash, position) => ({ position, hash }));
}

function rawRow(sessionKey: string, path: string): Record<string, unknown> | undefined {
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

describe("served mirror codec", () => {
  it("round-trips spans payloads with non-null positions only", () => {
    const values = ["AAAA", null, "BBBB", null];
    const payload = encodeSpansPayload(values);
    expect(payload).toBe('{"len":4,"at":{"0":"AAAA","2":"BBBB"}}');
    expect(decodeMirrorPayload(payload)).toEqual(values);
    expect(decodeMirrorPayload(encodeSpansPayload([]))).toEqual([]);
    expect(parseLegacyServedList('["AAAA",null,"BBBB"]')).toEqual(["AAAA", null, "BBBB"]);
    expect(decodeMirrorPayload('  ["AAAA",null]')).toEqual(["AAAA", null]);
  });

  it("fails closed on every malformed mirror payload shape", () => {
    const invalid = [
      "not json",
      "{}",
      '{"len":-1,"at":{}}',
      '{"len":1.5,"at":{}}',
      `{"len":${SERVED_MAX_LINES + 1},"at":{}}`,
      '{"len":2,"at":{"01":"AAAA"}}',
      '{"len":2,"at":{"2":"AAAA"}}',
      '{"len":2,"at":{"-0":"AAAA"}}',
      '{"len":2,"at":{"0":"AAAA","1":"ab-1"}}',
      '{"len":2,"at":[]}',
      '{"len":2,"at":null}',
      '{"len":2}',
      '{"len":2,"at":{"0":42}}',
      '["AAAA","ZZ"]',
      '["AAAA",42]',
      "null",
      "123",
      '"AAAA"',
    ];
    for (const raw of invalid) expect(decodeMirrorPayload(raw), raw).toBeUndefined();
    expect(parseLegacyServedList('{"len":0,"at":{}}')).toBeUndefined();
  });

  it("dedupes anchors last-occurrence-wins", () => {
    expect(dedupServedAnchors(["AAAA", "BBBB", "AAAA", "CCCC"])).toEqual([
      null,
      "BBBB",
      "AAAA",
      "CCCC",
    ]);
    expect(dedupServedAnchors([])).toEqual([]);
  });
});

describe("served mirror — dense binding and reads", () => {
  it("binds an exact deduped snapshot mirror dense and reads it back", async () => {
    await withTempHome(async (home) => {
      const path = await fileIn(home, "dense.ts");
      const store = (await loadHashStore()) as InternalHashStore;
      const snapshot = store.commitSnapshot({ path, content: CONTENT, hashes: [...ANCHORS] });
      const hash = snapshotHashFor(CONTENT);
      const served = await loadServedStore();
      served.writeServedMirror(SESSION, path, {
        values: ANCHORS,
        snapshotHash: hash,
      });
      const raw = rawRow(SESSION, path)!;
      expect(raw["hashes"]).toBeNull();
      expect(raw["mirror_mode"]).toBe("dense");
      expect(raw["mirror_snapshot_id"]).toBe(snapshot.snapshotId);
      expect(raw["mirror_snapshot_hash"]).toBe(hash);

      const state = served.getServedMirrorState(SESSION, path);
      expect(state.values).toEqual(ANCHORS);
      expect(state.mode).toBe("dense");
      expect(state.snapshotId).toBe(snapshot.snapshotId);
      expect(state.snapshotHash).toBe(hash);
      expect(state.invalidated).toBe(false);
      const first = served.getServed(SESSION, path);
      expect(first).toEqual(ANCHORS);
      first[0] = "ZZZZ";
      expect(served.getServed(SESSION, path)).toEqual(ANCHORS);

      served.upsertRetiredAnchors(
        SESSION,
        path,
        JSON.stringify([{ hash: "ZZZZ", deathPos: null }]),
      );
      const reservations = served.getAnchorReservations(SESSION, path);
      for (const anchor of ANCHORS) expect(reservations.reservedHashes.has(anchor)).toBe(true);
      expect(reservations.reservedHashes.has("ZZZZ")).toBe(true);
      expect(reservations.retiredHashes.has("ZZZZ")).toBe(true);
    });
  });

  it("dedupes duplicate lineage anchors on a dense load", async () => {
    await withTempHome(async (home) => {
      const path = await fileIn(home, "dups.ts", "same\nsame\nother");
      const store = (await loadHashStore()) as InternalHashStore;
      const anchors = ["Dup1", "Dup1", "Duo2"];
      const snapshot = store.commitSnapshot({
        path,
        content: "same\nsame\nother",
        hashes: anchors,
      });
      const hash = snapshotHashFor("same\nsame\nother");
      execSql(
        "INSERT INTO served_session_meta (session_id, file_path, hashes, mirror_mode, " +
          "mirror_snapshot_id, mirror_snapshot_hash, updated_at) VALUES (?, ?, NULL, 'dense', ?, ?, ?)",
        SESSION,
        path,
        snapshot.snapshotId,
        hash,
        Date.now(),
      );
      const served = await loadServedStore();
      expect(served.getServed(SESSION, path)).toEqual([null, "Dup1", "Duo2"]);
    });
  });

  it("falls back to spans when values do not equal the bound snapshot", async () => {
    await withTempHome(async (home) => {
      const path = await fileIn(home, "fallback.ts");
      const store = (await loadHashStore()) as InternalHashStore;
      store.commitSnapshot({ path, content: CONTENT, hashes: [...ANCHORS] });
      const served = await loadServedStore();
      const values = ["AAAA", null, "BBBB"];
      served.writeServedMirror(SESSION, path, {
        values,
        snapshotHash: snapshotHashFor(CONTENT),
      });
      const raw = rawRow(SESSION, path)!;
      expect(raw["mirror_mode"]).toBe("spans");
      expect(raw["hashes"]).toBe(encodeSpansPayload(values));
      expect(served.getServed(SESSION, path)).toEqual(values);
    });
  });

  it("repairs a detached dense binding fail-closed while preserving unrelated columns", async () => {
    await withTempHome(async (home) => {
      const path = await fileIn(home, "detached.ts");
      const store = (await loadHashStore()) as InternalHashStore;
      const snapshot = store.commitSnapshot({ path, content: CONTENT, hashes: [...ANCHORS] });
      store.commitSnapshot({
        path,
        content: CONTENT,
        hashes: [...ANCHORS],
        leases: { sessionKey: SESSION, rows: rowsOf(ANCHORS) },
      });
      const served = await loadServedStore();
      served.writeServedMirror(SESSION, path, {
        values: ANCHORS,
        snapshotHash: snapshotHashFor(CONTENT),
      });
      served.upsertServedReported(SESSION, path, JSON.stringify(["AAAA"]));
      served.upsertRetiredAnchors(
        SESSION,
        path,
        JSON.stringify([{ hash: "ZZZZ", deathPos: null }]),
      );
      served.upsertServedCanons(SESSION, path, JSON.stringify(["ca", "cb", "cc"]));
      served.upsertCards(SESSION, path, JSON.stringify([1]));
      served.upsertOutlineFolds(SESSION, path, JSON.stringify([{ startLine: 2, endLine: 2 }]));
      expect(store.leaseFor(SESSION, path, ANCHORS[0]!)).toBeDefined();

      execSql("DELETE FROM file_snapshots WHERE snapshot_id = ?", snapshot.snapshotId);
      const state = served.getServedMirrorState(SESSION, path);
      expect(state.invalidated).toBe(true);
      expect(state.values).toEqual([]);
      expect(state.mode).toBeNull();
      expect(state.snapshotId).toBeNull();
      expect(state.snapshotHash).toBeNull();
      expect(served.getServed(SESSION, path)).toEqual([]);
      expect(served.getServedMirrorState(SESSION, path).invalidated).toBe(false);
      expect(served.getServedReported(SESSION, path)).toEqual(new Set(["AAAA"]));
      expect(served.getRetiredEntries(SESSION, path)).toEqual([{ hash: "ZZZZ", deathPos: null }]);
      expect(served.getServedCanons(SESSION, path)).toEqual(["ca", "cb", "cc"]);
      expect(served.getCards(SESSION, path)).toEqual(new Set([1]));
      expect(served.getOutlineFolds(SESSION, path)).toEqual([{ startLine: 2, endLine: 2 }]);
      expect(store.leaseFor(SESSION, path, ANCHORS[0]!)).toBeUndefined();
      const raw = rawRow(SESSION, path)!;
      expect(raw["hashes"]).toBeNull();
      expect(raw["mirror_mode"]).toBeNull();
      expect(raw["mirror_snapshot_id"]).toBeNull();
      expect(raw["mirror_snapshot_hash"]).toBeNull();
      expect(raw["reported"]).toBe(JSON.stringify(["AAAA"]));
    });
  });

  it("repairs a mismatched mirror identity and reads spans/legacy/corrupt forms", async () => {
    await withTempHome(async (home) => {
      const path = await fileIn(home, "forms.ts");
      const store = (await loadHashStore()) as InternalHashStore;
      const snapshot = store.commitSnapshot({ path, content: CONTENT, hashes: [...ANCHORS] });
      const served = await loadServedStore();
      served.writeServedMirror(SESSION, path, {
        values: ANCHORS,
        snapshotHash: snapshotHashFor(CONTENT),
      });
      execSql(
        "UPDATE served_session_meta SET mirror_snapshot_id = ? WHERE session_id = ? AND file_path = ?",
        snapshot.snapshotId + 999,
        SESSION,
        path,
      );
      expect(served.getServedMirrorState(SESSION, path).invalidated).toBe(true);
      expect(rawRow(SESSION, path)!["mirror_mode"]).toBeNull();

      served.upsertServed("legacy-session", path, JSON.stringify(["AAAA", null, "BBBB"]));
      expect(served.getServed("legacy-session", path)).toEqual(["AAAA", null, "BBBB"]);
      expect(rawRow("legacy-session", path)!["mirror_mode"]).toBeNull();

      const spansValues = ["AAAA", null, "BBBB"];
      served.writeServedMirror("spans-session", path, { values: spansValues });
      expect(rawRow("spans-session", path)!["mirror_mode"]).toBe("spans");
      expect(served.getServed("spans-session", path)).toEqual(spansValues);

      execSql(
        "UPDATE served_session_meta SET hashes = ? WHERE session_id = ? AND file_path = ?",
        "not json",
        "spans-session",
        path,
      );
      expect(served.getServed("spans-session", path)).toEqual([]);
      expect(rawRow("spans-session", path)).toBeUndefined();
    });
  });
});

describe("served mirror — write ordering, cache and mirrorOnly", () => {
  it("writes the mirror before granting leases and rolls both back on mirror failure", async () => {
    await withTempHome(async (home) => {
      const path = await fileIn(home, "ordering.ts");
      const store = (await loadHashStore()) as InternalHashStore;
      const failed = vi.spyOn(store, "writeServedMirror").mockImplementation(() => {
        throw new Error("injected: mirror write fault");
      });
      let landed = true;
      try {
        landed = await recordServed(SESSION, path, rowsOf(ANCHORS), 3, {
          hashes: ANCHORS,
          canons: ["a", "b", "c"],
          content: CONTENT,
          fullRead: true,
        });
      } finally {
        failed.mockRestore();
      }
      expect(landed).toBe(false);
      expect(rawRow(SESSION, path)).toBeUndefined();
      expect(store.leaseFor(SESSION, path, ANCHORS[0]!)).toBeUndefined();
      expect(store.lineageFor(path, snapshotHashFor(CONTENT))).toEqual([]);

      const ok = await recordServed(SESSION, path, rowsOf(ANCHORS), 3, {
        hashes: ANCHORS,
        canons: ["a", "b", "c"],
        content: CONTENT,
        fullRead: true,
      });
      expect(ok).toBe(true);
      expect(store.leaseFor(SESSION, path, ANCHORS[0]!)).toBeDefined();
      expect((await loadServedStore()).getServed(SESSION, path)).toEqual(ANCHORS);
      expect(rawRow(SESSION, path)!["mirror_mode"]).toBe("spans");

      await recordServed(SESSION, path, rowsOf(ANCHORS), 3, {
        hashes: ANCHORS,
        canons: ["a", "b", "c"],
        content: CONTENT,
        fullRead: true,
      });
      expect(rawRow(SESSION, path)!["mirror_mode"]).toBe("dense");
    });
  });

  it("invalidates the parsed-mirror cache on writes and external payload changes", async () => {
    await withTempHome(async (home) => {
      const path = await fileIn(home, "cache.ts");
      const store = (await loadHashStore()) as InternalHashStore;
      store.commitSnapshot({ path, content: CONTENT, hashes: [...ANCHORS] });
      const served = await loadServedStore();
      served.writeServedMirror(SESSION, path, {
        values: ANCHORS,
        snapshotHash: snapshotHashFor(CONTENT),
      });
      expect(served.getServed(SESSION, path)).toEqual(ANCHORS);

      execSql(
        "UPDATE served_session_meta SET hashes = ?, mirror_mode = 'spans' " +
          "WHERE session_id = ? AND file_path = ?",
        encodeSpansPayload(["AAAA", null, "BBBB"]),
        SESSION,
        path,
      );
      expect(served.getServed(SESSION, path)).toEqual(["AAAA", null, "BBBB"]);

      served.writeServedMirror(SESSION, path, { values: ["CCCC", null, "DDDD"] });
      expect(served.getServed(SESSION, path)).toEqual(["CCCC", null, "DDDD"]);

      expect(served.getServed(SESSION, path)).toEqual(["CCCC", null, "DDDD"]);
      execSql(
        "DELETE FROM served_session_meta WHERE session_id = ? AND file_path = ?",
        SESSION,
        path,
      );
      expect(served.getServed(SESSION, path)).toEqual([]);
    });
  });

  it("mirrorOnly writes the mirror without re-granting unless the mirror read invalidated", async () => {
    await withTempHome(async (home) => {
      const path = await fileIn(home, "mirror-only.ts");
      const store = (await loadHashStore()) as InternalHashStore;
      const snapshot = store.commitSnapshot({ path, content: CONTENT, hashes: [...ANCHORS] });
      const ok = await recordServed(SESSION, path, rowsOf(ANCHORS), 3, {
        hashes: ANCHORS,
        canons: ["a", "b", "c"],
        content: CONTENT,
        fullRead: true,
        mirrorOnly: true,
      });
      expect(ok).toBe(true);
      const served = await loadServedStore();
      expect(served.getServed(SESSION, path)).toEqual(ANCHORS);
      expect(rawRow(SESSION, path)!["mirror_mode"]).toBe("dense");
      expect(store.leaseFor(SESSION, path, ANCHORS[0]!)).toBeUndefined();

      execSql(
        "UPDATE served_session_meta SET mirror_snapshot_id = ? WHERE session_id = ? AND file_path = ?",
        snapshot.snapshotId + 999,
        SESSION,
        path,
      );
      const repaired = await recordServed(SESSION, path, rowsOf(ANCHORS), 3, {
        hashes: ANCHORS,
        canons: ["a", "b", "c"],
        content: CONTENT,
        fullRead: true,
        mirrorOnly: true,
      });
      expect(repaired).toBe(true);
      expect(store.leaseFor(SESSION, path, ANCHORS[0]!)).toBeDefined();
      expect(served.getServed(SESSION, path)).toEqual(ANCHORS);
    });
  });
});
