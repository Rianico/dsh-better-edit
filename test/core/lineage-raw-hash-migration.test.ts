import { beforeAll, describe, expect, it } from "vitest";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { HASH_STORE_VERSION } from "../../src/constants.js";
import { loadHashStore, shutdownHashStore } from "../../src/hash-store.js";
import { HASH_RE, canonDigest, initHasher, rawDigest } from "../../src/hashline/hash-assign.js";
import { lineHashes } from "../../src/hashline/hash.js";
import { snapshotHashFor } from "../../src/snapshot-store/lineage-store.js";
import { useTestHome } from "../support/fixtures.js";
import { hashStorePath } from "../../src/store-tenancy.js";

beforeAll(async () => {
  await initHasher();
});

const home = useTestHome();

function pathFor(name: string): string {
  return join(dirname(home.testPath), name);
}

function sqlitePath(): string {
  return hashStorePath();
}

/** Seed a v13 `line_lineage` family for the snapshot `lineHashes` just committed. */
function seedLegacyLineage(
  path: string,
  content: string,
  anchors: string[],
  withRawColumn: boolean,
): void {
  const raw = new DatabaseSync(sqlitePath(), { defensive: false } as never);
  try {
    raw.prepare("UPDATE file_snapshots SET lineage = NULL WHERE path = ?").run(path);
    const row = raw
      .prepare("SELECT snapshot_id FROM file_snapshots WHERE path = ? AND snapshot_hash = ?")
      .get(path, snapshotHashFor(content)) as { snapshot_id: number };
    raw.exec(
      "CREATE TABLE line_lineage (" +
        "snapshot_id INTEGER NOT NULL, " +
        "line_number INTEGER NOT NULL, " +
        "line_id INTEGER NOT NULL, " +
        "canon_hash TEXT NOT NULL, " +
        (withRawColumn ? "raw_hash TEXT, " : "") +
        "anchor TEXT NOT NULL, " +
        "PRIMARY KEY (snapshot_id, line_number))",
    );
    const lines = content.replace(/\n$/, "").split("\n");
    const insert = withRawColumn
      ? raw.prepare(
          "INSERT INTO line_lineage (snapshot_id, line_number, line_id, canon_hash, raw_hash, anchor) " +
            "VALUES (?, ?, ?, ?, ?, ?)",
        )
      : raw.prepare(
          "INSERT INTO line_lineage (snapshot_id, line_number, line_id, canon_hash, anchor) " +
            "VALUES (?, ?, ?, ?, ?)",
        );
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]!;
      const values = [
        row.snapshot_id,
        index + 1,
        index + 1,
        canonDigest(line),
        ...(withRawColumn ? [index === 1 ? null : rawDigest(line)] : []),
        anchors[index]!,
      ];
      insert.run(...values);
    }
    raw.prepare("UPDATE meta SET value = '13' WHERE key = 'version'").run();
  } finally {
    raw.close();
  }
}

describe("packed lineage raw digest — v14 storage", () => {
  it("stores digests in file_snapshots.lineage and has no legacy line_lineage table", async () => {
    expect(HASH_STORE_VERSION).toBeGreaterThanOrEqual(14);
    const path = pathFor("packed-schema.txt");
    await lineHashes("a\n", path);
    shutdownHashStore();

    const db = new DatabaseSync(sqlitePath(), { readOnly: true });
    try {
      expect(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'line_lineage'")
          .get(),
      ).toBeUndefined();
      const columns = db.prepare("PRAGMA table_info(file_snapshots)").all() as { name: string }[];
      expect(columns.map((column) => column.name)).toEqual(
        expect.arrayContaining(["lineage", "stat_key"]),
      );
      const row = db
        .prepare("SELECT length(lineage) AS bytes, lineage_mode FROM file_snapshots WHERE path = ?")
        .get(path) as { bytes: number; lineage_mode: string | null } | undefined;
      expect(row?.bytes).toBe(8);
      expect(row?.lineage_mode).toBe("chunked");
    } finally {
      db.close();
    }
  });

  it("persists the raw-line digest beside the canon digest", async () => {
    const path = pathFor("raw-persisted.txt");
    await lineHashes("  a\nb\n", path);

    const rows = (await loadHashStore()).latestLineageFor(path);

    expect(rows?.map((row) => row.rawHash)).toEqual([rawDigest("  a"), rawDigest("b")]);
    expect(rawDigest("  a")).not.toBe(rawDigest("a"));
    for (const row of rows ?? []) expect(HASH_RE.test(row.anchor)).toBe(true);
  });

  it("migrates a legacy raw-less line_lineage family into packed no-raw records", async () => {
    const path = pathFor("legacy-rawless.txt");
    const content = "a\nb\nc\n";
    const anchors = await lineHashes(content, path);
    shutdownHashStore();
    seedLegacyLineage(path, content, anchors, false);

    const reopened = await loadHashStore();
    const rows = reopened.latestLineageFor(path);

    expect(rows).toHaveLength(3);
    expect(rows?.map((row) => row.rawHash)).toEqual([undefined, undefined, undefined]);
    expect(rows?.map((row) => row.anchor)).toEqual(anchors);
    expect(rows?.map((row) => row.canonHash)).toEqual(
      content
        .replace(/\n$/, "")
        .split("\n")
        .map((line) => canonDigest(line)),
    );

    shutdownHashStore();
    const after = new DatabaseSync(sqlitePath(), { defensive: false } as never);
    try {
      expect(
        after
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'line_lineage'")
          .get(),
      ).toBeUndefined();
      const stored = after
        .prepare("SELECT length(lineage) AS bytes, lineage_mode FROM file_snapshots WHERE path = ?")
        .get(path) as { bytes: number; lineage_mode: string | null };
      expect(stored.bytes).toBe(8);
      expect(stored.lineage_mode).toBe("chunked");
      expect(
        (after.prepare("SELECT value FROM meta WHERE key = 'version'").get() as { value: string })
          .value,
      ).toBe(String(HASH_STORE_VERSION));
    } finally {
      after.close();
    }
  });

  it("migrates a legacy raw_hash column into packed records and keeps NULL as no evidence", async () => {
    const path = pathFor("legacy-raw.txt");
    const content = "a\nb\nc\n";
    const anchors = await lineHashes(content, path);
    shutdownHashStore();
    seedLegacyLineage(path, content, anchors, true);

    const reopened = await loadHashStore();
    const rows = reopened.latestLineageFor(path);

    expect(rows).toHaveLength(3);
    expect(rows?.map((row) => row.rawHash)).toEqual([rawDigest("a"), undefined, rawDigest("c")]);
    expect(rows?.map((row) => row.anchor)).toEqual(anchors);
  });
});
