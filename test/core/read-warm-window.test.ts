import { beforeAll, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { HASH_RE, initHasher, lineDigestsU32 } from "../../src/hashline/hash-assign.js";
import { lineHashes, type HashSnapshotIO } from "../../src/hashline/hash.js";
import {
  resolveSnapshotLineageBytes,
  type LoadedSnapshotView,
} from "../../src/snapshot-lineage.js";
import { snapshotHashFor } from "../../src/snapshot-store/lineage-store.js";
import { RAW_RETAIN_MAX_BYTES, decodeTextPassCounts } from "../../src/text-decode.js";
import { sliceVisLines, splitLines, visLines, visibleLineCount } from "../../src/utils.js";
import { DEFAULT_MAX_LINES, fmtReadPreview, normFromText, readView } from "../../src/file-view.js";
import { MAX_READ_LINE_BYTES } from "../../src/constants.js";
import { readAndServe } from "../../src/read-and-serve.js";
import { localIO } from "../../src/fs-bridge.js";
import { loadHashStore, type InternalHashStore } from "../../src/hash-store.js";
import { hashStorePath } from "../../src/store-tenancy.js";
import { withTempFile } from "../support/fixtures.js";
import { seededHashes } from "../support/anchors.js";

beforeAll(async () => {
  await initHasher();
});

function checkSliceParity(text: string): void {
  const expected = visLines(text);
  expect(visibleLineCount(text)).toBe(expected.length);
  for (let start = -expected.length - 1; start <= expected.length + 1; start++) {
    for (let end = -expected.length - 1; end <= expected.length + 1; end++) {
      expect(sliceVisLines(text, start, end), `${JSON.stringify(text)}[${start},${end}]`).toEqual(
        expected.slice(start, end),
      );
    }
  }
  expect(sliceVisLines(text, 0)).toEqual(expected);
}

describe("decode counts and visible slicing (#447b)", () => {
  it("matches visLines and sliceVisLines over edge and random corpora", () => {
    let state = 0x447b;
    const rand = (): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
    const parts = ["a", "bc", " ", "\t", "\n", "\r", "\r\n", "\uFEFF", "é"];
    const corpus = ["", "a", "a\n", "a\nb", "a\nb\n", "\n", "\n\n", "a\r\nb\r\nc\rd"];
    for (let trial = 0; trial < 200; trial++) {
      let raw = "";
      const length = Math.floor(rand() * 24);
      for (let index = 0; index < length; index++) raw += parts[Math.floor(rand() * parts.length)]!;
      corpus.push(raw);
    }
    for (const raw of corpus) {
      const decoded = decodeTextPassCounts(raw);
      const visible = visLines(decoded.normalized).length;
      expect(visibleLineCount(decoded.normalized), JSON.stringify(raw)).toBe(visible);
      expect(decoded.lineCount, JSON.stringify(raw)).toBe(splitLines(decoded.normalized).length);
      expect(decoded.normalized.length === 0 ? 0 : decoded.lineCount).toBe(visible);
      checkSliceParity(decoded.normalized);
    }
  });

  it("exposes the 1 MiB raw retention budget", () => {
    expect(RAW_RETAIN_MAX_BYTES).toBe(1024 * 1024);
  });

  it("normFromText reports the visible line count and keeps empty-file maxLines semantics", async () => {
    await withTempFile("norm-counts.txt", "a\nb\n", async ({ path }) => {
      for (const rawText of ["", "\uFEFF", "a", "a\n", "a\nb\n", "a\nb"]) {
        const norm = await normFromText({
          absolutePath: path,
          rawText,
          displayPath: "norm-counts.txt",
          hashless: true,
        });
        expect(norm.lineCount, JSON.stringify(rawText)).toBe(visLines(norm.normalized).length);
      }
      const empty = await normFromText({
        absolutePath: path,
        rawText: "",
        displayPath: "norm-counts.txt",
        hashless: true,
      });
      expect(empty.lineCount).toBe(0);
      await expect(
        normFromText({
          absolutePath: path,
          rawText: "",
          displayPath: "norm-counts.txt",
          maxLines: 0,
          hashless: true,
        }),
      ).resolves.toBeDefined();
      await expect(
        normFromText({
          absolutePath: path,
          rawText: "a",
          displayPath: "norm-counts.txt",
          maxLines: 0,
          hashless: true,
        }),
      ).rejects.toThrow(/E_LARGE_FILE/);
    });
  });

  it("fmtReadPreview matches the baseline with a precomputed line count", async () => {
    const cases = ["", "l1\nl2\nl3\n", "l1\nl2\nl3", "\n\n", "a"];
    for (const text of cases) {
      const total = visibleLineCount(text);
      const hashes = Array.from(
        { length: Math.max(1, total) },
        (_, index) => `H${String(index).padStart(3, "0")}`,
      );
      const optionsList: Parameters<typeof fmtReadPreview>[1][] = [
        {},
        { offset: 1 },
        { offset: 2, limit: 2 },
        { offset: 99 },
        { limit: 2 },
        { offset: 1, limit: 100 },
      ];
      for (const options of optionsList) {
        const baseline = await fmtReadPreview(text, options, hashes, "/tmp/preview.txt");
        const optionCount = await fmtReadPreview(
          text,
          { ...options, lineCount: total },
          hashes,
          "/tmp/preview.txt",
        );
        const positionalCount = await fmtReadPreview(
          text,
          options,
          hashes,
          "/tmp/preview.txt",
          MAX_READ_LINE_BYTES,
          DEFAULT_MAX_LINES,
          total,
        );
        expect(optionCount, `${JSON.stringify(text)} ${JSON.stringify(options)}`).toEqual(baseline);
        expect(positionalCount, `${JSON.stringify(text)} ${JSON.stringify(options)}`).toEqual(
          baseline,
        );
        if (text === "") {
          const splitCount = await fmtReadPreview(
            text,
            { ...options, lineCount: 1 },
            hashes,
            "/tmp/preview.txt",
          );
          expect(splitCount).toEqual(baseline);
        }
      }
    }
  });
});

describe("readView and readAndServe line counts", () => {
  it("carries the visible line count through pages and results", async () => {
    const content = "a\nb\nc\n";
    await withTempFile("counts.txt", content, async ({ cwd, path }) => {
      const full = await readView(localIO(), "counts.txt", cwd, {});
      expect(full.lineCount).toBe(3);
      expect(full.hashes).toEqual(await seededHashes(content, path));
      const page = await readView(localIO(), "counts.txt", cwd, { offset: 2, limit: 1 });
      expect(page.lineCount).toBe(3);
      const served = await readAndServe(localIO(), "counts.txt", cwd, {
        sessionKey: "counts",
      });
      expect(served.totalLines).toBe(3);
    });
    await withTempFile("empty-counts.txt", "", async ({ cwd }) => {
      const view = await readView(localIO(), "empty-counts.txt", cwd, {});
      expect(view.lineCount).toBe(0);
      const served = await readAndServe(localIO(), "empty-counts.txt", cwd, {
        sessionKey: "empty-counts",
      });
      expect(served.totalLines).toBe(0);
    });
  });
});

describe("stat-hit warm window reads (#463a)", () => {
  it("serves pages with the same anchors and rendering as the cold path", async () => {
    const content = `${Array.from({ length: 80 }, (_, index) => `line ${index + 1} ${"x".repeat(index % 5)}`).join("\n")}\n`;
    await withTempFile("warm-window.txt", content, async ({ cwd, path }) => {
      const expected = await seededHashes(content, path);
      const pageRequests: {
        offset?: number;
        limit?: number;
      }[] = [{ offset: 40, limit: 11 }, { offset: 1, limit: 5 }, { offset: 75 }, { limit: 3 }];
      for (const request of pageRequests) {
        const cold = await readView(localIO(), "warm-window.txt", cwd, request);
        const warm = await readView(localIO(), "warm-window.txt", cwd, request);
        const startLine = request.offset ?? 1;
        const endLine = Math.min(
          request.limit === undefined ? 80 : startLine - 1 + request.limit,
          80,
        );
        expect(warm.hashes, JSON.stringify(request)).toEqual(
          expected.slice(startLine - 1, endLine),
        );
        expect(warm.statWindow?.ranges, JSON.stringify(request)).toEqual([
          { startLine, endLine, hashes: expected.slice(startLine - 1, endLine) },
        ]);
        expect(warm.text, JSON.stringify(request)).toBe(cold.text);
        expect(warm.served, JSON.stringify(request)).toEqual(cold.served);
        expect(warm.shown, JSON.stringify(request)).toEqual(cold.shown);
        expect(warm.lineCount, JSON.stringify(request)).toBe(80);
      }
      const full = await readView(localIO(), "warm-window.txt", cwd, {});
      expect(full.hashes).toEqual(expected);
      const windowed = await readView(localIO(), "warm-window.txt", cwd, {
        windows: [
          { offset: 10, limit: 3 },
          { offset: 40, limit: 2 },
        ],
      });
      expect(windowed.hashes).toEqual([...expected.slice(9, 12), ...expected.slice(39, 41)]);
      expect(windowed.statWindow?.ranges.map((range) => [range.startLine, range.endLine])).toEqual([
        [10, 12],
        [40, 41],
      ]);
      expect(windowed.served).toHaveLength(5);
    });
  });

  it("falls back fail-closed on a wrong-canon stat hit for a page", async () => {
    const actual =
      Array.from({ length: 30 }, (_, index) => `actual line ${index + 1}`).join("\n") + "\n";
    const stale =
      Array.from({ length: 30 }, (_, index) => `stale row ${index + 1}`).join("\n") + "\n";
    await withTempFile("wrong-canon-page.txt", actual, async ({ cwd, path }) => {
      const io = localIO();
      const absolutePath = await io.resolve("wrong-canon-page.txt", cwd);
      const statKey = (await io.statVersion(absolutePath))!;
      const staleHashes = await seededHashes(stale, absolutePath);
      const store = (await loadHashStore()) as InternalHashStore;
      store.commitSnapshot({
        path: absolutePath,
        content: stale,
        hashes: staleHashes,
        statKey,
      });
      expect(store.statSnapshotFor(absolutePath, statKey)?.anchors()).toEqual(staleHashes);

      const page = await readView(io, "wrong-canon-page.txt", cwd, {
        offset: 10,
        limit: 5,
      });
      expect(page.hashes).not.toEqual(staleHashes);
      for (const anchor of staleHashes) expect(page.hashes).not.toContain(anchor);
      expect(page.hashes).toEqual(await seededHashes(actual, absolutePath));
    });
  });

  it("falls back when content changed outside or inside the served window", async () => {
    const original =
      Array.from({ length: 50 }, (_, index) => `original line ${index + 1}`).join("\n") + "\n";
    await withTempFile("tampered-content.txt", original, async ({ cwd, path }) => {
      const first = await readView(localIO(), "tampered-content.txt", cwd, {});
      const statKey = first.statKey!;
      const originalHashes = await seededHashes(original, path);
      expect(first.hashes).toEqual(originalHashes);
      const lines = original.slice(0, -1).split("\n");
      for (const changedLine of [7, 45]) {
        const changedLines = [...lines];
        changedLines[changedLine - 1] = `changed line ${changedLine}`;
        const changed = `${changedLines.join("\n")}\n`;
        const base = localIO();
        const fake = { ...base, readText: async () => changed };
        const page = await readView(fake, "tampered-content.txt", cwd, {
          offset: 5,
          limit: 5,
          statKey,
        });
        const full = await readView(fake, "tampered-content.txt", cwd, { statKey });
        expect(page.hashes, `changed line ${changedLine}`).toEqual(full.hashes);
        expect(page.hashes, `changed line ${changedLine}`).not.toEqual(originalHashes);
        if (changedLine === 7) {
          expect(page.text).toContain("changed line 7");
          expect(page.text).not.toContain("original line 7");
        } else {
          expect(page.text).toContain("original line 5");
          expect(full.text).toContain("changed line 45");
        }
      }
    });
  });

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

  it("validates snapshot canon digests for window lines and outside-window tampering stays harmless", async () => {
    const content =
      Array.from({ length: 90 }, (_, index) => `canon line ${index + 1}`).join("\n") + "\n";
    await withTempFile("canon-in-window.txt", content, async ({ cwd, path }) => {
      const first = await readView(localIO(), "canon-in-window.txt", cwd, {});
      const statKey = first.statKey!;
      tamperSnapshotCanon(path, statKey, 20);
      const page = await readView(localIO(), "canon-in-window.txt", cwd, {
        offset: 15,
        limit: 11,
      });
      expect(page.hashes).toEqual(await seededHashes(content, path));
      expect(page.text).toContain("canon line 15");
    });
    await withTempFile("canon-out-window.txt", content, async ({ cwd, path }) => {
      const first = await readView(localIO(), "canon-out-window.txt", cwd, {});
      const statKey = first.statKey!;
      tamperSnapshotCanon(path, statKey, 70);
      const page = await readView(localIO(), "canon-out-window.txt", cwd, {
        offset: 15,
        limit: 11,
      });
      expect(page.hashes).toEqual((await seededHashes(content, path)).slice(14, 25));
      expect(page.text).toContain("canon line 15");
    });
  });

  it("keeps CRLF and BOM pages correct on the full-validation fallback path", async () => {
    const crlf = `${Array.from({ length: 12 }, (_, index) => `crlf ${index + 1}`).join("\r\n")}\r\n`;
    await withTempFile("warm-crlf.txt", crlf, async ({ cwd, path }) => {
      const first = await readView(localIO(), "warm-crlf.txt", cwd, {});
      expect(first.lineCount).toBe(12);
      const page = await readView(localIO(), "warm-crlf.txt", cwd, { offset: 3, limit: 2 });
      expect(page.hashes).toEqual(await seededHashes(crlf.replace(/\r\n/g, "\n"), path));
      expect(page.text).toContain("crlf 3");
      expect(page.text).toContain("crlf 4");
      expect(page.text).not.toContain("crlf 5");
    });
    const bom = `\uFEFF${Array.from({ length: 12 }, (_, index) => `bom ${index + 1}`).join("\n")}\n`;
    await withTempFile("warm-bom.txt", bom, async ({ cwd, path }) => {
      const first = await readView(localIO(), "warm-bom.txt", cwd, {});
      expect(first.lineCount).toBe(12);
      const page = await readView(localIO(), "warm-bom.txt", cwd, { offset: 3, limit: 2 });
      expect(page.hashes).toEqual((await seededHashes(bom.slice(1), path)).slice(2, 4));
      expect(page.text).toContain("bom 3");
      expect(page.text).not.toContain("bom 5");
    });
  });
});

describe("lineHashes warm stat window unit (#463a)", () => {
  const FAKE_ANCHORS = ["AAAA", "BBBB", "CCCC", "DDDD", "EEEE"];
  const CONTENT = "alpha\nbravo\ncharlie\ndelta\necho\n";

  function viewFor(
    content: string,
    anchors: string[],
    options: { tamperCanonIndex?: number; snapshotHash?: string } = {},
  ): LoadedSnapshotView {
    const lines = splitLines(content);
    return {
      snapshotId: 1,
      snapshotHash: options.snapshotHash ?? snapshotHashFor(content),
      lineCount: lines.length,
      bytes: new Uint8Array(0),
      anchorAt: (index: number) => anchors[index]!,
      lineIdAt: (index: number) => index + 1,
      canonHashAt: (index: number) => {
        const digest = lineDigestsU32(lines[index]!).canonHash;
        return index === options.tamperCanonIndex ? (digest ^ 0xffffffff) >>> 0 : digest;
      },
      rawHashAt: () => null,
      anchors: () => [...anchors],
      lineIds: () => Uint32Array.from({ length: lines.length }, (_, index) => index + 1),
      digests: () => ({ canonHashes: new Uint32Array(0), rawHashes: undefined }),
      entries: () => [],
    } as LoadedSnapshotView;
  }

  function ioFor(view: LoadedSnapshotView | undefined): HashSnapshotIO {
    return {
      get: async () => undefined,
      upsert: async () => {},
      statSnapshot: async () => view,
    };
  }

  async function adopt(
    path: string,
    view: LoadedSnapshotView | undefined,
    options: {
      lineCount?: number;
      warmWindow?: { startLine: number; endLine: number };
      canWarmStatWindow?: boolean;
      retiredHashes?: ReadonlySet<string>;
    } = {},
  ): Promise<string[]> {
    return lineHashes(
      CONTENT,
      path,
      undefined,
      ioFor(view),
      false,
      new Set(),
      options.retiredHashes ?? new Set(),
      {
        enabled: true,
        statKey: "stat-key",
        lineCount: options.lineCount ?? splitLines(CONTENT).length,
        ...(options.warmWindow === undefined ? {} : { warmWindow: options.warmWindow }),
        ...(options.canWarmStatWindow === undefined
          ? {}
          : { canWarmStatWindow: options.canWarmStatWindow }),
      },
    );
  }

  it("accepts out-of-window canonical tampering on the warm path", async () => {
    await withTempFile("warm-unit.txt", CONTENT, async ({ path }) => {
      expect(FAKE_ANCHORS.every((anchor) => HASH_RE.test(anchor))).toBe(true);
      const view = viewFor(CONTENT, FAKE_ANCHORS, { tamperCanonIndex: 3 });
      const hashes = await adopt(path, view, { warmWindow: { startLine: 1, endLine: 2 } });
      expect(hashes).toEqual(FAKE_ANCHORS);
    });
  });

  it("falls back to fresh anchors on window canon mismatch, count mismatch, checksum mismatch, retired, duplicate and budget gates", async () => {
    await withTempFile("warm-unit-fallback.txt", CONTENT, async ({ path }) => {
      const expected = await seededHashes(CONTENT, path);
      const tamperedInWindow = viewFor(CONTENT, FAKE_ANCHORS, { tamperCanonIndex: 1 });
      expect(
        await adopt(path, tamperedInWindow, { warmWindow: { startLine: 1, endLine: 2 } }),
      ).toEqual(expected);
      expect(
        await adopt(path, viewFor(CONTENT, FAKE_ANCHORS), {
          warmWindow: { startLine: 1, endLine: 2 },
          lineCount: splitLines(CONTENT).length + 1,
        }),
      ).toEqual(expected);
      expect(
        await adopt(
          path,
          viewFor(CONTENT, FAKE_ANCHORS, { snapshotHash: snapshotHashFor("other\n") }),
          {
            warmWindow: { startLine: 1, endLine: 2 },
          },
        ),
      ).toEqual(expected);
      expect(
        await adopt(path, viewFor(CONTENT, FAKE_ANCHORS), {
          warmWindow: { startLine: 1, endLine: 2 },
          retiredHashes: new Set(["BBBB"]),
        }),
      ).toEqual(expected);
      expect(
        await adopt(path, viewFor(CONTENT, ["AAAA", "AAAA", "CCCC", "DDDD", "EEEE"]), {
          warmWindow: { startLine: 1, endLine: 2 },
        }),
      ).toEqual(expected);
      const tamperedOutOfWindow = viewFor(CONTENT, FAKE_ANCHORS, { tamperCanonIndex: 3 });
      expect(
        await adopt(path, tamperedOutOfWindow, {
          warmWindow: { startLine: 1, endLine: 2 },
          canWarmStatWindow: false,
        }),
      ).toEqual(expected);
      expect(
        await adopt(path, viewFor(CONTENT, FAKE_ANCHORS), {
          warmWindow: { startLine: 99, endLine: 100 },
        }),
      ).toEqual(expected);
    });
  });
});
