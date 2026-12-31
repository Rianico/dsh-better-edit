import { beforeAll, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";

import { fmtReadPreview, readView } from "../../src/file-view.js";
import { readAndServe } from "../../src/read-and-serve.js";
import { localIO } from "../../src/fs-bridge.js";
import { loadHashStore, type InternalHashStore } from "../../src/hash-store.js";
import { hashStorePath } from "../../src/store-tenancy.js";
import { makeLeaseSource } from "../../src/lease-source.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import { resolveSnapshotLineageBytes } from "../../src/snapshot-lineage.js";
import { seededHashes } from "../support/anchors.js";
import { withTempFile } from "../support/fixtures.js";

const FULL_SEAMS = ["statSnapshotFor", "getSnapshot", "latestLineageFor", "commitSnapshot"];

beforeAll(async () => {
  await initHasher();
});

function forbidFullStoreSeams(store: InternalHashStore): () => void {
  const record = store as unknown as Record<string, unknown>;
  const saved = FULL_SEAMS.map((name) => [name, record[name]] as const);
  for (const name of FULL_SEAMS) {
    record[name] = () => {
      throw new Error(`unexpected full-file store seam: ${name}`);
    };
  }
  return () => {
    for (const [name, value] of saved) record[name] = value;
  };
}

function wrapStatWindowAdoption(store: InternalHashStore): {
  calls: () => number;
  restore: () => void;
} {
  const record = store as unknown as Record<string, unknown>;
  const original = store.adoptStatWindow.bind(store);
  let calls = 0;
  record["adoptStatWindow"] = (input: Parameters<InternalHashStore["adoptStatWindow"]>[0]) => {
    calls += 1;
    return original(input);
  };
  return {
    calls: () => calls,
    restore: () => {
      record["adoptStatWindow"] = original;
    },
  };
}

function expectedRanges(
  expected: readonly string[],
  ranges: readonly { startLine: number; endLine: number }[],
): string[] {
  return ranges.flatMap((range) => expected.slice(range.startLine - 1, range.endLine));
}

function tamperSnapshotCanon(path: string, statKey: string, lineNumber: number): void {
  const raw = new DatabaseSync(hashStorePath());
  try {
    const row = raw
      .prepare(
        "SELECT snapshot_id, lineage, lineage_mode, line_count FROM file_snapshots " +
          "WHERE path = ? AND stat_key = ? ORDER BY snapshot_id DESC LIMIT 1",
      )
      .get(path, statKey) as {
      snapshot_id: number;
      lineage: Uint8Array;
      lineage_mode: string | null;
      line_count: number;
    };
    const resolved = resolveSnapshotLineageBytes(
      raw,
      row.lineage_mode,
      row.lineage,
      row.line_count,
    );
    if (resolved === null) throw new Error("tamperSnapshotCanon: unreadable snapshot lineage");
    const bytes = Uint8Array.from(resolved);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const offset = (lineNumber - 1) * 16 + 4;
    view.setUint32(offset, (view.getUint32(offset, true) ^ 0xffffffff) >>> 0, true);
    raw
      .prepare("UPDATE file_snapshots SET lineage = ?, lineage_mode = NULL WHERE snapshot_id = ?")
      .run(bytes, row.snapshot_id);
  } finally {
    raw.close();
  }
}

describe("windowed anchor output for warm chunk-range reads (#419)", () => {
  it("matches the full-hash path byte for byte while touching only window seams", async () => {
    const lines = Array.from({ length: 120 }, (_, index) => `window anchor line ${index + 1}`);
    const content = `${lines.join("\n")}\n`;
    await withTempFile("window-anchor-output.txt", content, async ({ cwd }) => {
      const io = localIO();
      const sessionKey = "window-anchor-seed";
      const absolutePath = await io.resolve("window-anchor-output.txt", cwd);
      const expected = await seededHashes(content, absolutePath);
      await readAndServe(io, "window-anchor-output.txt", cwd, { sessionKey });
      const store = (await loadHashStore()) as InternalHashStore;
      const restoreSeams = forbidFullStoreSeams(store);
      try {
        const requests: {
          name: string;
          request: Parameters<typeof readView>[3];
          ranges: { startLine: number; endLine: number }[];
        }[] = [
          {
            name: "single page",
            request: { offset: 50, limit: 7 },
            ranges: [{ startLine: 50, endLine: 56 }],
          },
          {
            name: "short page at EOF",
            request: { offset: 118, limit: 10 },
            ranges: [{ startLine: 118, endLine: 120 }],
          },
          {
            name: "overlapping reversed windows with past-EOF",
            request: {
              windows: [
                { offset: 95, limit: 6 },
                { offset: 100, limit: 10 },
                { offset: 20, limit: 3 },
                { offset: 99, limit: 2 },
                { offset: 200, limit: 5 },
              ],
            },
            ranges: [
              { startLine: 20, endLine: 22 },
              { startLine: 95, endLine: 109 },
            ],
          },
        ];
        for (const { name, request, ranges } of requests) {
          const warm = await readView(io, "window-anchor-output.txt", cwd, request);
          const baseline = await fmtReadPreview(
            content,
            { ...request, lineCount: 120 },
            expected,
            absolutePath,
          );
          expect(warm.hashes, name).toEqual(expectedRanges(expected, ranges));
          expect(warm.statWindow?.ranges.map((range) => [range.startLine, range.endLine])).toEqual(
            ranges.map((range) => [range.startLine, range.endLine]),
          );
          expect(warm.text, name).toBe(baseline.text);
          expect(warm.served, name).toEqual(baseline.served);
          expect(warm.shown, name).toEqual(baseline.shown);
          expect(warm.truncation, name).toEqual(baseline.truncation);
          expect(warm.nextOffset, name).toBe(baseline.nextOffset);
          expect(warm.fullRead, name).toBe(false);
        }

        const leaseSource = async (targetPath: string, normalized: string) => {
          const current = await loadHashStore();
          return makeLeaseSource(current, sessionKey, targetPath, normalized);
        };
        const anchorRequest = {
          windows: [
            { around_anchor: expected[29]!, radius: 2 },
            { around_anchor: "0000", radius: 1 },
            { around_anchor: expected[89]!, radius: 1 },
          ],
        };
        const anchorWarm = await readView(io, "window-anchor-output.txt", cwd, {
          ...anchorRequest,
          leaseSource,
        });
        const anchorBaseline = await fmtReadPreview(
          content,
          { ...anchorRequest, lineCount: 120, leaseSource },
          expected,
          absolutePath,
        );
        expect(anchorWarm.hashes).toEqual(
          expectedRanges(expected, [
            { startLine: 28, endLine: 32 },
            { startLine: 89, endLine: 91 },
          ]),
        );
        expect(anchorWarm.text).toBe(anchorBaseline.text);
        expect(anchorWarm.served).toEqual(anchorBaseline.served);
        expect(anchorWarm.shown).toEqual(anchorBaseline.shown);
      } finally {
        restoreSeams();
      }
    });
  });

  it("serves and leases a warm page without full snapshot commit or anchor assembly", async () => {
    const lines = Array.from({ length: 160 }, (_, index) => `served page line ${index + 1}`);
    const content = `${lines.join("\n")}\n`;
    await withTempFile("window-serve-output.txt", content, async ({ cwd }) => {
      const io = localIO();
      const absolutePath = await io.resolve("window-serve-output.txt", cwd);
      const expected = await seededHashes(content, absolutePath);
      await readAndServe(io, "window-serve-output.txt", cwd, { sessionKey: "seed" });
      const store = (await loadHashStore()) as InternalHashStore;
      const restoreSeams = forbidFullStoreSeams(store);
      const adoption = wrapStatWindowAdoption(store);
      try {
        const result = await readAndServe(io, "window-serve-output.txt", cwd, {
          sessionKey: "page-session",
          offset: 70,
          limit: 6,
        });
        expect(result.text).toContain("served page line 70");
        expect(result.text).not.toContain("served page line 76");
        expect(result.text).not.toContain("SERVE_NOT_RECORDED");
        expect(adoption.calls()).toBe(1);
        expect(result.served).toEqual(
          expected.slice(69, 75).map((hash, index) => ({ position: 69 + index, hash })),
        );
        const lease = store.leaseFor("page-session", absolutePath, expected[69]!);
        expect(lease).toBeDefined();
        expect(lease?.lineNumber).toBe(70);
      } finally {
        adoption.restore();
        restoreSeams();
      }
    });
  });

  it("falls back to full anchors when a warm window snapshot canon is corrupt", async () => {
    const lines = Array.from({ length: 90 }, (_, index) => `fallback line ${index + 1}`);
    const content = `${lines.join("\n")}\n`;
    await withTempFile("window-fallback.txt", content, async ({ cwd, path }) => {
      const io = localIO();
      const absolutePath = await io.resolve("window-fallback.txt", cwd);
      const expected = await seededHashes(content, absolutePath);
      await readAndServe(io, "window-fallback.txt", cwd, { sessionKey: "fallback-seed" });
      const store = await loadHashStore();
      const statKey = (await io.statVersion(absolutePath))!;
      tamperSnapshotCanon(path, statKey, 55);
      const page = await readView(io, "window-fallback.txt", cwd, { offset: 50, limit: 10 });
      expect(page.statWindow).toBeUndefined();
      expect(page.hashes).toEqual(expected);
      expect(page.text).toContain("fallback line 50");
      const windowed = await readView(io, "window-fallback.txt", cwd, {
        windows: [
          { offset: 1, limit: 3 },
          { offset: 50, limit: 10 },
        ],
      });
      expect(windowed.statWindow).toBeUndefined();
      expect(windowed.hashes).toEqual(expected);
      expect(windowed.served).toEqual(
        expected
          .slice(0, 3)
          .concat(expected.slice(49, 59))
          .map((hash, index) =>
            index < 3 ? { position: index, hash } : { position: 49 + (index - 3), hash },
          ),
      );
      expect(store).toBeDefined();
    });
  });

  it("keeps a 20k-line warm page output anchored to its window and fetch-bounded", async () => {
    const lineCount = 20_000;
    const lines = Array.from({ length: lineCount }, (_, index) => `big line ${index + 1}`);
    const content = `${lines.join("\n")}\n`;
    await withTempFile("window-big.txt", content, async ({ cwd }) => {
      const io = localIO();
      const absolutePath = await io.resolve("window-big.txt", cwd);
      await readAndServe(io, "window-big.txt", cwd, { sessionKey: "big-seed" });
      const expected = await seededHashes(content, absolutePath);
      const store = (await loadHashStore()) as InternalHashStore;
      const restoreSeams = forbidFullStoreSeams(store);
      try {
        const page = await readView(io, "window-big.txt", cwd, {
          offset: 10_000,
          limit: 25,
        });
        expect(page.hashes).toEqual(expected.slice(9999, 10024));
        expect(page.statWindow?.ranges).toEqual([
          { startLine: 10_000, endLine: 10_024, hashes: expected.slice(9999, 10024) },
        ]);
        expect(page.text).toContain("big line 10000");
        expect(page.lineCount).toBe(lineCount);
      } finally {
        restoreSeams();
      }
    });
  });
});
