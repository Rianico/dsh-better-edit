import { describe, expect, it, beforeAll, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { splitLines } from "../../src/utils.js";
import {
  ANCHOR_GENERATION,
  CANON_VERSION,
  canonDigest,
  contentChecksum,
  initHasher,
} from "../../src/hashline/hash-assign.js";
import {
  createLineageStore,
  snapshotHashFor,
  type LineageStore,
} from "../../src/snapshot-store/lineage-store.js";
import { validAnchorsFor } from "../support/packed-lineage.js";

beforeAll(async () => {
  await initHasher();
});

function open(): { db: DatabaseSync; lineage: LineageStore } {
  const db = new DatabaseSync(":memory:");
  return { db, lineage: createLineageStore(db) };
}

function hashesFor(content: string, tag: string): string[] {
  return validAnchorsFor(content, tag);
}

function idsOf(lineage: LineageStore, path: string, content: string): number[] {
  return lineage.lineageFor(path, snapshotHashFor(content)).map((row) => row.lineId);
}

function commit(
  lineage: LineageStore,
  path: string,
  content: string,
  tag: string,
  leases?: { sessionKey: string; rows: { position: number; hash: string | null }[] },
): string[] {
  const hashes = hashesFor(content, tag);
  lineage.commitSnapshot({ path, content, hashes, leases });
  return hashes;
}

describe("lineage-store — first snapshot and lineage shape", () => {
  it("assigns fresh ids in line order and records canon digests", () => {
    const { lineage } = open();
    const content = "alpha\nbeta\ngamma";
    const hashes = commit(lineage, "/a.ts", content, "A");
    const rows = lineage.lineageFor("/a.ts", snapshotHashFor(content));
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.lineNumber)).toEqual([1, 2, 3]);
    expect(rows.map((row) => row.lineId)).toEqual([1, 2, 3]);
    expect(rows.map((row) => row.canonHash)).toEqual(
      splitLines(content).map((line) => canonDigest(line)),
    );
    expect(rows.map((row) => row.anchor)).toEqual(hashes);
    expect(snapshotHashFor(content)).toBe(
      `${CANON_VERSION}:${ANCHOR_GENERATION}:${contentChecksum(content)}`,
    );
  });

  it("returns [] for an unknown snapshot", () => {
    const { lineage } = open();
    expect(lineage.lineageFor("/missing.ts", "2:deadbeef")).toEqual([]);
    expect(lineage.leaseFor("s", "/missing.ts", "AAA")).toBeUndefined();
  });
});

describe("lineage-store — patience pairing engine", () => {
  it("pure edit inherits, changed line takes a fresh id, counter continues", () => {
    const { lineage } = open();
    commit(lineage, "/a.ts", "alpha\nbeta\ngamma", "A");
    commit(lineage, "/a.ts", "alpha\nBETA\ngamma", "B");
    expect(idsOf(lineage, "/a.ts", "alpha\nBETA\ngamma")).toEqual([1, 4, 3]);
    commit(lineage, "/a.ts", "alpha\nBETA\ngamma\ndelta", "C");
    expect(idsOf(lineage, "/a.ts", "alpha\nBETA\ngamma\ndelta")).toEqual([1, 4, 3, 5]);
  });

  it("whitespace-only edit inherits every id", () => {
    const { lineage } = open();
    commit(lineage, "/a.ts", "alpha\nbeta\ngamma", "A");
    commit(lineage, "/a.ts", "alpha\n  beta\t\ngamma", "B");
    expect(idsOf(lineage, "/a.ts", "alpha\n  beta\t\ngamma")).toEqual([1, 2, 3]);
  });

  it("an unambiguous rotation keeps the moved lines' identity, retires the displaced one", () => {
    const { lineage } = open();
    commit(lineage, "/m.ts", "alpha\nbeta\ngamma", "A");
    commit(lineage, "/m.ts", "gamma\nalpha\nbeta", "B");
    expect(idsOf(lineage, "/m.ts", "gamma\nalpha\nbeta")).toEqual([4, 1, 2]);
  });

  it("inserted line takes a fresh id, neighbours inherit", () => {
    const { lineage } = open();
    commit(lineage, "/i.ts", "alpha\ngamma", "A");
    commit(lineage, "/i.ts", "alpha\nbeta\ngamma", "B");
    expect(idsOf(lineage, "/i.ts", "alpha\nbeta\ngamma")).toEqual([1, 3, 2]);
  });

  it("deleted line, survivors inherit", () => {
    const { lineage } = open();
    commit(lineage, "/d.ts", "alpha\nbeta\ngamma", "A");
    commit(lineage, "/d.ts", "alpha\ngamma", "B");
    expect(idsOf(lineage, "/d.ts", "alpha\ngamma")).toEqual([1, 3]);
  });

  it("duplicate canon pairs nothing — the current line takes a fresh id", () => {
    const { lineage } = open();
    commit(lineage, "/t.ts", "b\na\na", "A");
    commit(lineage, "/t.ts", "a", "B");
    expect(idsOf(lineage, "/t.ts", "a")).toEqual([4]);
  });

  it("a bare symmetric swap retires both lines (no unique LCS embedding)", () => {
    const { lineage } = open();
    commit(lineage, "/s.ts", "alpha\nbeta", "A");
    commit(lineage, "/s.ts", "beta\nalpha", "B");
    expect(idsOf(lineage, "/s.ts", "beta\nalpha")).toEqual([3, 4]);
  });

  it("the deleted twin does not inherit the deleted line's lineId (contract fixture)", () => {
    const { lineage } = open();
    const contentA =
      "export function alpha() {\n" +
      "  return compute(value);\n" +
      "}\n" +
      "\n" +
      "export function beta() {\n" +
      "  return compute(value);\n" +
      "}\n";
    const contentB = contentA.replace("  return compute(value);\n", "");
    commit(lineage, "/twins.ts", contentA, "A");
    const before = lineage.lineageFor("/twins.ts", snapshotHashFor(contentA));
    const deletedId = before[1]!.lineId;
    const survivingId = before[5]!.lineId;
    commit(lineage, "/twins.ts", contentB, "B");
    const after = lineage.lineageFor("/twins.ts", snapshotHashFor(contentB));
    expect(after.map((row) => row.lineId)).not.toContain(deletedId);
    expect(after[4]!.lineId).toBe(survivingId);
    expect(after.map((row) => row.lineId)).toEqual([1, 3, 4, 5, 6, 7]);
  });

  it("an exterior insert preserves every served line's lineId at its shifted coordinate", () => {
    const { lineage } = open();
    commit(lineage, "/shift.ts", "alpha\nbeta\ngamma", "A");
    const shifted = "inserted\nalpha\nbeta\ngamma";
    commit(lineage, "/shift.ts", shifted, "B");
    expect(
      lineage
        .lineageFor("/shift.ts", snapshotHashFor(shifted))
        .map((row) => [row.lineNumber, row.lineId]),
    ).toEqual([
      [1, 4],
      [2, 1],
      [3, 2],
      [4, 3],
    ]);
  });

  it("a duplicate exterior insert carries the prior identity and mints the tail", () => {
    const { lineage } = open();
    commit(lineage, "/dup.ts", "alpha\nbeta\ngamma", "A");
    const duplicated = "alpha\nalpha\nbeta\ngamma";
    commit(lineage, "/dup.ts", duplicated, "B");
    expect(idsOf(lineage, "/dup.ts", duplicated)).toEqual([1, 4, 2, 3]);
  });
});

describe("lineage-store — adopt on re-commit", () => {
  it("leaves the counter and lineage byte-identical, still grants leases", () => {
    const { lineage } = open();
    const content = "alpha\nbeta\ngamma";
    const hashes = commit(lineage, "/a.ts", content, "A");
    const before = JSON.stringify(lineage.lineageFor("/a.ts", snapshotHashFor(content)));
    lineage.commitSnapshot({
      path: "/a.ts",
      content,
      hashes,
      leases: { sessionKey: "s2", rows: [{ position: 1, hash: hashes[1]! }] },
    });
    expect(JSON.stringify(lineage.lineageFor("/a.ts", snapshotHashFor(content)))).toBe(before);
    commit(lineage, "/a.ts", "alpha\nBETA\ngamma", "B");
    expect(idsOf(lineage, "/a.ts", "alpha\nBETA\ngamma")).toEqual([1, 4, 3]);
    const lease = lineage.leaseFor("s2", "/a.ts", hashes[1]!);
    expect(lease?.lineId).toBe(2);
    expect(lease?.lineNumber).toBe(2);
  });
});

describe("lineage-store — lease grant", () => {
  it("resolves rows to the served span", () => {
    const { lineage } = open();
    const content = "alpha\nbeta";
    const hashes = hashesFor(content, "A");
    lineage.commitSnapshot({
      path: "/a.ts",
      content,
      hashes,
      leases: {
        sessionKey: "s1",
        rows: [
          { position: 0, hash: hashes[0]! },
          { position: 1, hash: hashes[1]! },
        ],
      },
    });
    const first = lineage.leaseFor("s1", "/a.ts", hashes[0]!);
    expect(first).toEqual({
      lineId: 1,
      canonHash: canonDigest("alpha"),
      snapshotHash: snapshotHashFor(content),
      lineNumber: 1,
      retiredAt: null,
      updatedAt: expect.any(Number),
    });
    expect(lineage.leaseFor("s1", "/a.ts", hashes[1]!)?.lineNumber).toBe(2);
  });

  it("unknown anchors and null hashes grant nothing", () => {
    const { db, lineage } = open();
    const content = "alpha\nbeta";
    const hashes = hashesFor(content, "A");
    lineage.commitSnapshot({
      path: "/a.ts",
      content,
      hashes,
      leases: {
        sessionKey: "s1",
        rows: [
          { position: 0, hash: "ZZZZ" },
          { position: 1, hash: null },
          { position: 0, hash: hashes[0]! },
        ],
      },
    });
    expect(lineage.leaseFor("s1", "/a.ts", "ZZZZ")).toBeUndefined();
    const count = (db.prepare("SELECT COUNT(*) AS n FROM served_leases").get() as { n: number }).n;
    expect(count).toBe(1);
  });

  it("a repeated anchor inside one batch keeps the last serve", () => {
    const { lineage } = open();
    const content = "alpha\nbeta\ngamma";
    const hashes = hashesFor(content, "A");
    lineage.commitSnapshot({
      path: "/a.ts",
      content,
      hashes,
      leases: {
        sessionKey: "s1",
        rows: [
          { position: 0, hash: hashes[0]! },
          { position: 2, hash: hashes[0]! },
        ],
      },
    });
    expect(lineage.leaseFor("s1", "/a.ts", hashes[0]!)?.lineNumber).toBe(3);
  });

  it("re-serve revives: retired_at resets to NULL", () => {
    const { db, lineage } = open();
    const content = "alpha\nbeta";
    const hashes = hashesFor(content, "A");
    lineage.commitSnapshot({
      path: "/a.ts",
      content,
      hashes,
      leases: { sessionKey: "s1", rows: [{ position: 0, hash: hashes[0]! }] },
    });
    db.exec(
      `UPDATE served_leases SET retired_at = 7 WHERE session_id = 's1' AND file_path = '/a.ts'`,
    );
    expect(lineage.leaseFor("s1", "/a.ts", hashes[0]!)?.retiredAt).toBe(7);
    lineage.commitSnapshot({
      path: "/a.ts",
      content,
      hashes,
      leases: { sessionKey: "s1", rows: [{ position: 0, hash: hashes[0]! }] },
    });
    expect(lineage.leaseFor("s1", "/a.ts", hashes[0]!)?.retiredAt).toBeNull();
  });
});

describe("lineage-store — atomicity (fault injection)", () => {
  it("a lease-write failure leaves no snapshot or lineage behind", () => {
    const { db, lineage } = open();
    db.exec(
      "CREATE TRIGGER t2b_fail BEFORE INSERT ON served_leases " +
        "BEGIN SELECT RAISE(ABORT, 'injected'); END;",
    );
    const content = "alpha\nbeta";
    const hashes = hashesFor(content, "A");
    expect(() =>
      lineage.commitSnapshot({
        path: "/a.ts",
        content,
        hashes,
        leases: { sessionKey: "s1", rows: [{ position: 0, hash: hashes[0]! }] },
      }),
    ).toThrow("injected");
    const snapshots = (
      db.prepare("SELECT COUNT(*) AS n FROM file_snapshots").get() as { n: number }
    ).n;
    const lineageRows = (
      db.prepare("SELECT COUNT(*) AS n FROM file_snapshots WHERE lineage IS NOT NULL").get() as {
        n: number;
      }
    ).n;
    expect(snapshots).toBe(0);
    expect(lineageRows).toBe(0);
  });
});

describe("lineage-store — input validation", () => {
  it("length mismatch throws before any write", () => {
    const { db, lineage } = open();
    expect(() =>
      lineage.commitSnapshot({ path: "/x.ts", content: "a\nb\nc", hashes: ["H000", "H001"] }),
    ).toThrow("2 hashes for 3 lines");
    const snapshots = (
      db.prepare("SELECT COUNT(*) AS n FROM file_snapshots").get() as { n: number }
    ).n;
    const lineageRows = (
      db.prepare("SELECT COUNT(*) AS n FROM file_snapshots WHERE lineage IS NOT NULL").get() as {
        n: number;
      }
    ).n;
    const counters = (
      db.prepare("SELECT COUNT(*) AS n FROM line_id_counters").get() as { n: number }
    ).n;
    expect(snapshots).toBe(0);
    expect(lineageRows).toBe(0);
    expect(counters).toBe(0);
  });
});

describe("lineage-store — adopt refreshes anchors, never identity", () => {
  it("same content with a new assignment updates anchors only", () => {
    const { db, lineage } = open();
    const content = "alpha\nbeta\ngamma";
    const h1 = ["AAAA", "AAAB", "AAAC"];
    const h2 = ["BBBB", "BBBC", "BBBD"];
    lineage.commitSnapshot({ path: "/r.ts", content, hashes: h1 });
    const before = lineage.lineageFor("/r.ts", snapshotHashFor(content));
    expect(before.map((row) => row.anchor)).toEqual(h1);
    const counterBefore = db.prepare("SELECT * FROM line_id_counters WHERE path = ?").get("/r.ts");
    lineage.commitSnapshot({ path: "/r.ts", content, hashes: h2 });
    const after = lineage.lineageFor("/r.ts", snapshotHashFor(content));
    expect(after.map((row) => row.anchor)).toEqual(h2);
    expect(after.map((row) => row.lineId)).toEqual(before.map((row) => row.lineId));
    expect(after.map((row) => row.canonHash)).toEqual(before.map((row) => row.canonHash));
    expect(after.map((row) => row.lineNumber)).toEqual([1, 2, 3]);
    expect(db.prepare("SELECT * FROM line_id_counters WHERE path = ?").get("/r.ts")).toEqual(
      counterBefore,
    );
  });

  it("identical adopt writes nothing and a changed anchor writes one chunk plus the row", () => {
    const { db, lineage } = open();
    const content = "alpha\nbeta";
    lineage.commitSnapshot({ path: "/c.ts", content, hashes: ["AAAA", "AAAB"] });
    const changes = () => (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    const before = changes();
    lineage.commitSnapshot({ path: "/c.ts", content, hashes: ["AAAA", "AAAB"] });
    expect(changes() - before).toBe(0);
    lineage.commitSnapshot({ path: "/c.ts", content, hashes: ["AAAA", "BBBB"] });
    expect(changes() - before).toBe(2);
  });

  it("adopt with emptied lineage repairs it instead of silently no-oping", () => {
    const { db, lineage } = open();
    const content = "alpha\nbeta";
    lineage.commitSnapshot({ path: "/e.ts", content, hashes: ["AAAA", "AAAB"] });
    const before = lineage.lineageFor("/e.ts", snapshotHashFor(content));
    db.exec("UPDATE file_snapshots SET lineage = NULL");
    expect(lineage.lineageFor("/e.ts", snapshotHashFor(content))).toEqual([]);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    lineage.commitSnapshot({ path: "/e.ts", content, hashes: ["BBBB", "BBBC"] });
    const repaired = lineage.lineageFor("/e.ts", snapshotHashFor(content));
    const warned = warn.mock.calls.map((call) => String(call[0])).join(" ");
    warn.mockRestore();

    expect({
      lines: repaired.map((row) => row.lineNumber),
      anchors: repaired.map((row) => row.anchor),
      idsAreFresh: repaired.every((row) => before.every((old) => old.lineId !== row.lineId)),
      snapshotRows: (
        db.prepare("SELECT COUNT(*) AS n FROM file_snapshots WHERE path = ?").get("/e.ts") as {
          n: number;
        }
      ).n,
      warned: /repairing corrupt lineage/.test(warned) && /invalid packed lineage/.test(warned),
    }).toEqual({
      lines: [1, 2],
      anchors: ["BBBB", "BBBC"],
      idsAreFresh: true,
      snapshotRows: 1,
      warned: true,
    });
  });

  it("leases granted with reassignment resolve by anchor through the refreshed lineage", () => {
    const { lineage } = open();
    const content = "alpha\nbeta";
    lineage.commitSnapshot({ path: "/h.ts", content, hashes: ["AAAA", "AAAB"] });
    lineage.commitSnapshot({
      path: "/h.ts",
      content,
      hashes: ["BBBB", "BBBC"],
      leases: {
        sessionKey: "s",
        rows: [
          { position: 0, hash: "BBBC" },
          { position: 1, hash: "AAAB" },
        ],
      },
    });
    const lease = lineage.leaseFor("s", "/h.ts", "BBBC");
    expect(lease).toBeDefined();
    expect(lease?.lineId).toBe(2);
    expect(lease?.canonHash).toBe(canonDigest("beta"));
    expect(lease?.lineNumber).toBe(1);
    expect(lineage.leaseFor("s", "/h.ts", "AAAB")).toBeUndefined();
  });
  it("truncated stored lineage repairs it instead of silently no-oping", () => {
    const { db, lineage } = open();
    const content = "alpha\nbeta";
    lineage.commitSnapshot({ path: "/s.ts", content, hashes: ["AAAA", "AAAB"] });
    db.exec("UPDATE file_snapshots SET lineage = substr(lineage, 1, length(lineage) - 16)");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    lineage.commitSnapshot({ path: "/s.ts", content, hashes: ["BBBB", "BBBC"] });
    const repaired = lineage.lineageFor("/s.ts", snapshotHashFor(content));
    const warned = warn.mock.calls.map((call) => String(call[0])).join(" ");
    warn.mockRestore();

    expect({
      lines: repaired.map((row) => row.lineNumber),
      anchors: repaired.map((row) => row.anchor),
      warned: /invalid packed lineage/.test(warned),
    }).toEqual({ lines: [1, 2], anchors: ["BBBB", "BBBC"], warned: true });
  });
});

describe("lineage-store — the commit insert flag", () => {
  it("reports an insert for a fresh snapshot and adoption for its re-commit", () => {
    const { lineage } = open();
    const content = "alpha\nbeta";
    const hashes = ["AAAA", "AAAB"];
    const first = lineage.commitSnapshot({ path: "/f.ts", content, hashes });
    const second = lineage.commitSnapshot({ path: "/f.ts", content, hashes });
    expect({ first: first.inserted, second: second.inserted }).toEqual({
      first: true,
      second: false,
    });
    expect(second.snapshotId).toBe(first.snapshotId);
  });

  it("reports an insert when the repair arm re-materializes an unusable family", () => {
    const { db, lineage } = open();
    const content = "alpha\nbeta";
    lineage.commitSnapshot({ path: "/f2.ts", content, hashes: ["AAAA", "AAAB"] });
    db.exec("UPDATE file_snapshots SET lineage = NULL");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const repaired = lineage.commitSnapshot({ path: "/f2.ts", content, hashes: ["BBBB", "BBBC"] });
    warn.mockRestore();
    expect(repaired.inserted).toBe(true);
    expect(lineage.lineageFor("/f2.ts", snapshotHashFor(content)).map((row) => row.anchor)).toEqual(
      ["BBBB", "BBBC"],
    );
  });
});

describe("lineage-store — retirement on snapshot resolution", () => {
  it("leases absent from the resolved snapshot retire; survivors stay live", () => {
    const { lineage } = open();
    const contentA = "alpha\nbeta\ngamma";
    const contentB = "alpha\ngamma";
    lineage.commitSnapshot({
      path: "/p.ts",
      content: contentA,
      hashes: ["AAAA", "AAAB", "AAAC"],
      leases: {
        sessionKey: "s",
        rows: [
          { position: 0, hash: "AAAA" },
          { position: 1, hash: "AAAB" },
          { position: 2, hash: "AAAC" },
        ],
      },
    });
    lineage.commitSnapshot({ path: "/p.ts", content: contentB, hashes: ["BBBB", "BBBC"] });
    const beta = lineage.leaseFor("s", "/p.ts", "AAAB");
    expect(beta).toBeDefined();
    expect(beta?.retiredAt).not.toBeNull();
    expect(lineage.leaseFor("s", "/p.ts", "AAAA")?.retiredAt).toBeNull();
    expect(lineage.leaseFor("s", "/p.ts", "AAAC")?.retiredAt).toBeNull();
  });

  it("a retire-write failure rolls back the whole snapshot commit", () => {
    const { db, lineage } = open();
    lineage.commitSnapshot({
      path: "/q.ts",
      content: "alpha\nbeta",
      hashes: ["AAAA", "AAAB"],
      leases: { sessionKey: "s", rows: [{ position: 1, hash: "AAAB" }] },
    });
    db.exec(
      "CREATE TRIGGER t2b_retire BEFORE UPDATE OF retired_at ON served_leases " +
        "BEGIN SELECT RAISE(ABORT, 'injected'); END;",
    );
    expect(() =>
      lineage.commitSnapshot({ path: "/q.ts", content: "alpha", hashes: ["BBBB"] }),
    ).toThrow("injected");
    const snaps = (
      db
        .prepare("SELECT COUNT(*) AS n FROM file_snapshots WHERE snapshot_hash = ?")
        .get(snapshotHashFor("alpha")) as { n: number }
    ).n;
    expect(snaps).toBe(0);
  });
});
