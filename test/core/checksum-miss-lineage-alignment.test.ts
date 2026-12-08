import { beforeAll, describe, expect, it } from "vitest";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { loadHashStore, shutdownHashStore } from "../../src/hash-store.js";
import {
  canonDigest,
  HASH_RE,
  lineHashesAligned,
  rawDigest,
  initHasher,
} from "../../src/hashline/hash-assign.js";
import { alignToLatestLineage, fileAnchorSeed, lineHashes } from "../../src/hashline/hash.js";
import { normFromText } from "../../src/file-view.js";
import type { LineageRow } from "../../src/snapshot-store/lineage-store.js";
import { useTestHome } from "../support/fixtures.js";
import { seededHashes } from "../support/anchors.js";
import { hashStorePath } from "../../src/store-tenancy.js";
import { snapshotEpochKey } from "../../src/snapshot-store/epoch.js";
import { pairLineage } from "../../src/snapshot-store/pairing.js";
import { splitLines } from "../../src/utils.js";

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

interface LineageEvidence {
  storePath: string;
  epochKey: string;
  seed: number;
  rows: LineageRow[];
}

/**
 * Snapshot the lineage the next alignment will read, before that read persists rows of its own.
 */
async function captureLineage(path: string): Promise<LineageEvidence> {
  const rows = (await loadHashStore()).latestLineageFor(path) ?? [];
  return {
    storePath: sqlitePath(),
    epochKey: snapshotEpochKey(),
    seed: await fileAnchorSeed(path),
    rows,
  };
}

/**
 * The failure evidence for a pairing mismatch: the store and epoch the alignment read, how many
 * prior rows the latest lineage held, and — per moved line — a pair or a fresh allocation (#323).
 */
function pairingEvidence(
  evidence: LineageEvidence,
  content: string,
  expected: readonly string[],
  received: readonly string[],
): string {
  const prev = evidence.rows.map((row) => ({
    lineNumber: row.lineNumber,
    canonHash: row.canonHash,
    rawHash: row.rawHash,
  }));
  const lines = splitLines(content);
  const curr = lines.map((line, index) => ({
    lineNumber: index + 1,
    canonHash: canonDigest(line),
    rawHash: rawDigest(line),
  }));
  const pairedTo = new Map<number, number>();
  for (const [prevLine, currLine] of pairLineage(prev, curr)) pairedTo.set(currLine, prevLine);
  const derived = lineHashesAligned(
    content,
    new Map<number, string>(),
    new Set(),
    undefined,
    undefined,
    evidence.seed,
  );
  const aligned = alignToLatestLineage(content, evidence.rows, new Set(), 0, 0, evidence.seed);
  const rowFor = new Map(evidence.rows.map((row) => [row.lineNumber, row]));
  const decisions = lines.flatMap((line, index) => {
    if (expected[index] === received[index]) return [];
    const prevLine = pairedTo.get(index + 1);
    const row = prevLine === undefined ? undefined : rowFor.get(prevLine);
    const decision =
      prevLine === undefined
        ? "allocated fresh (no prior line paired)"
        : `paired to prior line ${prevLine} (anchor ${row?.anchor ?? "<missing>"}, ` +
          `in-alphabet ${row !== undefined && HASH_RE.test(row.anchor)})`;
    const expectedAnchor = expected[index];
    const retired =
      expectedAnchor !== undefined && aligned.retired.has(expectedAnchor) ? "yes" : "no";
    return [
      `  line ${index + 1} ${JSON.stringify(line)}: ${decision}`,
      `    expected ${expectedAnchor ?? "<missing>"}, received ${received[index] ?? "<missing>"}, ` +
        `raw-derived ${derived[index] ?? "<missing>"}, expected anchor retired: ${retired}`,
    ];
  });
  return [
    `store: ${evidence.storePath}`,
    `epoch key: ${evidence.epochKey}`,
    `latest-lineage rows: ${evidence.rows.length}`,
    "pairing decisions:",
    ...(decisions.length > 0 ? decisions : ["  none (every line matched)"]),
  ].join("\n");
}

function lineageRows(anchors: string[], lines: string[]): LineageRow[] {
  return lines.map((line, index) => ({
    lineNumber: index + 1,
    lineId: index + 1,
    canonHash: canonDigest(line),
    anchor: anchors[index]!,
  }));
}

describe("lineHashesAligned — allocation around carried anchors", () => {
  it("serves carried anchors verbatim and allocates every other line", () => {
    const hashes = lineHashesAligned("a\nb\nc\n", new Map([[2, "BBBB"]]));

    expect(hashes).toHaveLength(3);
    expect(hashes[1]).toBe("BBBB");
    expect(new Set(hashes).size).toBe(3);
    for (const hash of hashes) expect(HASH_RE.test(hash)).toBe(true);
  });

  it("keeps fresh allocation off blocked and carried anchors", () => {
    const hashes = lineHashesAligned("a\nb\nc\n", new Map([[1, "AAAA"]]), new Set(["BBBB"]));

    expect(hashes[0]).toBe("AAAA");
    expect(hashes).not.toContain("BBBB");
    expect(new Set(hashes).size).toBe(3);
  });
});

/** The read path's opt-in: align a checksum miss against the latest committed lineage. */
const ALIGN: { enabled: boolean } = { enabled: true };

describe("alignToLatestLineage — pairing against prior rows", () => {
  it("keeps a surviving twin's anchor and retires the deleted twin", () => {
    const latest = lineageRows(["AAAA", "BBBB", "CCCC", "DDDD", "EEEE"], ["x", "a", "y", "a", "z"]);

    const aligned = alignToLatestLineage("x\ny\na\nz\n", latest);

    expect(aligned.hashes).toEqual(["AAAA", "CCCC", "DDDD", "EEEE"]);
    expect([...aligned.retired]).toEqual(["BBBB"]);
  });

  it("blocks a retired twin's canonical anchor from fresh allocation", () => {
    const latest = lineageRows(["AAAA", "BBBB", "CCCC", "DDDD"], ["a", "a", "a", "b"]);

    const aligned = alignToLatestLineage("a\na\nb\n", latest);

    expect(aligned.hashes[2]).toBe("DDDD");
    expect(aligned.hashes).not.toContain("AAAA");
    expect(aligned.hashes).not.toContain("BBBB");
    expect(aligned.hashes).not.toContain("CCCC");
    expect([...aligned.retired].sort()).toEqual(["AAAA", "BBBB", "CCCC"]);
  });
});

describe("checksum miss aligns against the latest committed lineage", () => {
  it("keeps the surviving twin's anchor and drops the deleted twin's", async () => {
    const path = pathFor("twin-delete.txt");
    const prior = await lineHashes("x\na\ny\na\nz\n", path);

    const drifted = await lineHashes(
      "x\ny\na\nz\n",
      path,
      undefined,
      undefined,
      true,
      new Set(),
      new Set(),
      ALIGN,
    );

    expect(drifted).toHaveLength(4);
    expect(drifted[0]).toBe(prior[0]);
    expect(drifted[1]).toBe(prior[2]);
    expect(drifted[2]).toBe(prior[3]);
    expect(drifted[3]).toBe(prior[4]);
    expect(drifted).not.toContain(prior[1]);
  });

  it("carries anchors across a pure reorder — the pairing, not the position, decides", async () => {
    const path = pathFor("reorder.txt");
    const prior = await lineHashes("a\nb\nc\n", path);
    const lineage = await captureLineage(path);

    const reordered = await lineHashes(
      "b\na\nc\n",
      path,
      undefined,
      undefined,
      true,
      new Set(),
      new Set(),
      ALIGN,
    );

    const expected = [prior[1]!, prior[0]!, prior[2]!];
    expect(reordered, pairingEvidence(lineage, "b\na\nc\n", expected, reordered)).toEqual(expected);
  });

  it("reports the retired twin through the alignment sink", async () => {
    const path = pathFor("twin-retired-sink.txt");
    const prior = await lineHashes("x\na\ny\na\nz\n", path);
    const retired = new Set<string>();

    const drifted = await lineHashes(
      "x\ny\na\nz\n",
      path,
      undefined,
      undefined,
      true,
      new Set(),
      new Set(),
      { enabled: true, retired },
    );

    expect(retired.has(prior[1]!)).toBe(true);
    expect(retired.has(prior[3]!)).toBe(false);
    expect(drifted).not.toContain(prior[1]);
  });

  it("carries a homogeneous shrink by ordinal — the k-th copy answers the k-th copy (T2)", async () => {
    const path = pathFor("homogeneous-shrink.txt");
    const prior = await lineHashes("a\na\na\nb\n", path);
    const retired = new Set<string>();

    const drifted = await lineHashes(
      "a\na\nb\n",
      path,
      undefined,
      undefined,
      true,
      new Set(),
      new Set(),
      { enabled: true, retired },
    );

    expect(drifted[0]).toBe(prior[0]);
    expect(drifted[1]).toBe(prior[1]);
    expect(drifted[2]).toBe(prior[3]);
    expect(retired).toEqual(new Set([prior[2]]));
  });

  it("returns the stored anchors unchanged on a checksum hit", async () => {
    const path = pathFor("checksum-hit.txt");
    const first = await lineHashes("alpha\nbeta\n", path);

    const second = await lineHashes("alpha\nbeta\n", path);

    expect(second).toEqual(first);
  });

  it("falls back to fresh allocation when the path has no prior lineage", async () => {
    const path = pathFor("no-prior.txt");

    const hashes = await lineHashes("hello\nworld\n", path);

    expect(hashes).toHaveLength(2);
    for (const hash of hashes) expect(HASH_RE.test(hash)).toBe(true);
  });

  it("falls back to fresh allocation when the prior lineage is corrupt", async () => {
    const path = pathFor("corrupt-lineage.txt");
    await lineHashes("a\nb\nc\n", path);
    shutdownHashStore();
    const db = new DatabaseSync(sqlitePath(), { defensive: false } as any);
    db.prepare(
      "UPDATE line_lineage SET anchor = ? WHERE snapshot_id = " +
        "(SELECT MAX(snapshot_id) FROM file_snapshots WHERE path = ?)",
    ).run("zz", path);
    db.close();

    const control = await seededHashes("a\nb\nd\n", path);
    const corrupted = await lineHashes(
      "a\nb\nd\n",
      path,
      undefined,
      undefined,
      true,
      new Set(),
      new Set(),
      ALIGN,
    );

    expect(corrupted).toEqual(control);
    for (const hash of corrupted) expect(HASH_RE.test(hash)).toBe(true);
  });

  it("aligns through normFromText — the read path's checksum-miss call site", async () => {
    const path = pathFor("norm-from-text.txt");
    const prior = await normFromText({
      absolutePath: path,
      rawText: "x\na\ny\na\nz\n",
      displayPath: "norm-from-text.txt",
      alignOnMiss: true,
    });

    const drifted = await normFromText({
      absolutePath: path,
      rawText: "x\ny\na\nz\n",
      displayPath: "norm-from-text.txt",
      alignOnMiss: true,
    });

    expect(drifted.fileHashes[0]).toBe(prior.fileHashes[0]);
    expect(drifted.fileHashes[2]).toBe(prior.fileHashes[3]);
    expect(drifted.fileHashes).not.toContain(prior.fileHashes[1]);
  });

  it("carries a homogeneous growth by ordinal and allocates the fresh tail", async () => {
    const path = pathFor("homogeneous-growth.txt");
    const prior = await lineHashes("head\nx\nx\ntail\n", path);

    const drifted = await lineHashes(
      "head\nx\nx\nx\nx\ntail\n",
      path,
      undefined,
      undefined,
      true,
      new Set(),
      new Set(),
      ALIGN,
    );

    expect(drifted[0]).toBe(prior[0]);
    expect(drifted[1]).toBe(prior[1]);
    expect(drifted[2]).toBe(prior[2]);
    expect(drifted[5]).toBe(prior[3]);
    expect(prior).not.toContain(drifted[3]);
    expect(prior).not.toContain(drifted[4]);
    expect(drifted[3]).not.toBe(drifted[4]);
  });

  it("never carries across an indentation change — the raw digest gates the run", async () => {
    const path = pathFor("indent-neighbours.txt");
    const prior = await lineHashes("head\n  }\n    }\ntail\n", path);
    const retired = new Set<string>();

    const drifted = await lineHashes(
      "head\n    }\ntail\n",
      path,
      undefined,
      undefined,
      true,
      new Set(),
      new Set(),
      { enabled: true, retired },
    );

    expect(drifted[0]).toBe(prior[0]);
    expect(drifted[2]).toBe(prior[3]);
    expect(drifted[1]).not.toBe(prior[1]);
    expect(drifted[1]).not.toBe(prior[2]);
    expect(retired.has(prior[1]!)).toBe(true);
    expect(retired.has(prior[2]!)).toBe(true);
  });

  it("fails closed when the prior lineage predates the raw digest", async () => {
    const path = pathFor("legacy-null-raw.txt");
    const prior = await lineHashes("x\na\na\ny\n", path);
    shutdownHashStore();
    const db = new DatabaseSync(sqlitePath(), { defensive: false } as any);
    db.prepare(
      "UPDATE line_lineage SET raw_hash = NULL WHERE snapshot_id = " +
        "(SELECT MAX(snapshot_id) FROM file_snapshots WHERE path = ?)",
    ).run(path);
    db.close();

    const drifted = await lineHashes(
      "x\na\ny\n",
      path,
      undefined,
      undefined,
      true,
      new Set(),
      new Set(),
      ALIGN,
    );

    expect(drifted[0]).toBe(prior[0]);
    expect(drifted[2]).toBe(prior[3]);
    expect(drifted[1]).not.toBe(prior[1]);
    expect(drifted[1]).not.toBe(prior[2]);
  });

  it("records the raw-line digest the carry reads", async () => {
    const path = pathFor("raw-digest-recorded.txt");
    await lineHashes("  a\nb\n", path);

    const rows = (await loadHashStore()).latestLineageFor(path);

    expect(rows?.map((row) => row.rawHash)).toEqual([rawDigest("  a"), rawDigest("b")]);
    expect(rows?.[0]?.canonHash).toBe(canonDigest("  a"));
  });
});
