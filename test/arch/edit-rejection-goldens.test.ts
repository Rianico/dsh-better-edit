import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import { initHasher } from "../../src/hashline/hash-assign.js";
import { seededHashes } from "../support/anchors.js";
import { _resetConfigCache } from "../../src/store-config.js";
import { getText, setupIntegrationTest, withTempFile } from "../support/fixtures.js";
import { loadHashStore } from "../../src/hash-store.js";
import { hashStorePath } from "../../src/store-tenancy.js";
import { snapshotEpochKey } from "../../src/snapshot-store/epoch.js";

beforeAll(async () => {
  await initHasher();
});

/**
 * Full-message goldens for the edit rejection surface (#218, spec #214 T5).
 *
 * Every cell drives the REAL `edit` tool through `setupIntegrationTest(cwd)` and asserts the whole
 * model-facing string with `toBe`. The expected text is built from named fragments of the registry
 * formatters — the verdict (`batchAbortFormat`), the list entry (`batchAbortItem`), the range
 * headings (`staleRangeFormat`, `noopLoopFormat`), the row renderer (`fmtServedRows`) and the two
 * serve dispositions (`ROWS_SERVED_NOTE`/`ROWS_NOT_SERVED_NOTE` in `src/mutation/batch-rejection.ts`)
 *
 * The seed is file-scoped, so an anchor served for one file is not among the target file's derived
 * anchors: a pasted cross-file anchor now reads as stale in the target, not as foreign.
 */

const verdict = (failed: number, total: number): string =>
  `[TO MODEL] [E_BATCH_ABORT] Batch rejected: ${failed} of ${total} edits failed; nothing was written.`;
const bullet = (index: number, path: string, code: string, body: string): string =>
  `- edits[${index}] (${path}) [${code}]: ${body}`;

/** A heading plus `hash│line` rows, joined as one block at the given continuation indent. */
const rowBlock = (
  heading: string,
  hashes: readonly string[],
  lines: readonly string[],
  indent = "  ",
): string =>
  [heading, ...hashes.map((hash, index) => `${hash}│${lines[index]!}`)].join(`\n${indent}`);

/** `ROWS_SERVED_NOTE` — src/mutation/batch-rejection.ts, rendered under a single failure. */
const ROWS_SERVED_NOTE =
  "These rows are the file's current anchors and were recorded as served — retry with them.";

/** The served-or-absent sentence `shiftedBufferProjection` appends (src/mutation/engine.ts). */
const changedBufferNote = (lines: string): string =>
  " An earlier item of this call had already changed the temporary batch buffer, so this " +
  "rejection's rows come from an uncommitted buffer and are not guaranteed current-file rows: " +
  `none are shown, none grant leases and none were recorded as served. An anchored read of current-file lines ${lines} would serve that range.`;

/** Every row of a rendered read, in served order. */
async function anchorsOf(read: Promise<unknown>): Promise<string[]> {
  return getText((await read) as { content: Array<{ text?: string }> })
    .split("\n")
    .filter((line) => line.includes("│"))
    .map((line) => line.split("│")[0]!);
}

async function capture(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return String((error as Error).message);
  }
  throw new Error("expected a refusal");
}

async function lineageEvidence(cwd: string, path: string): Promise<string> {
  const rows = (await loadHashStore(cwd)).latestLineageFor(path) ?? [];
  return [
    `store: ${hashStorePath(cwd)}`,
    `epoch key: ${snapshotEpochKey()}`,
    `latest-lineage rows: ${rows.length}`,
  ].join("\n");
}

describe("edit rejection goldens (#218)", () => {
  it("s1-stale-range: one row-carrying bullet for the stale span, in a 2-item batch", async () => {
    const content = "left\nmiddle\nright\n";
    const disk = "left\nexternal\nright\n";
    await withTempFile("s1.txt", content, async ({ cwd, path }) => {
      const served = await seededHashes(content.trimEnd(), path);
      const harness = setupIntegrationTest(cwd);
      const anchors = await anchorsOf(harness.readTool.execute("read", { path: "s1.txt" }));
      expect(anchors).toEqual(served);
      await writeFile(path, disk, "utf-8");
      const message = await capture(() =>
        harness.editTool.execute("s1", {
          file: "s1.txt",
          edits: [
            { anchor_from: served[2]!, anchor_to: served[2]!, text: "RIGHT" },
            { anchor_from: served[0]!, anchor_to: served[2]!, text: "X" },
          ],
        }),
      );
      const hashes = await seededHashes(disk.trimEnd(), path);
      const lines = disk.split("\n").slice(0, -1);
      expect(message).toBe(
        [
          verdict(1, 2),
          bullet(
            1,
            "s1.txt",
            "E_STALE_RANGE",
            `line 2 in s1.txt no longer resolves to the line identity it was served with.\n  ` +
              `${rowBlock("Current range:", hashes, lines)}\n  ${ROWS_SERVED_NOTE}`,
          ),
        ].join("\n"),
      );
      expect(await readFile(path, "utf-8")).toBe(disk);
    });
  });

  it("s2-strict-rowless: the strict span refusal is one rowless bullet", async () => {
    const content = "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\n";
    await withTempFile("s2.txt", content, async ({ cwd, path }) => {
      const hashes = await seededHashes(content.trimEnd(), path);
      const harness = setupIntegrationTest(cwd);
      const window1 = await anchorsOf(
        harness.readTool.execute("read", { path: "s2.txt", offset: 1, limit: 3 }),
      );
      const window2 = await anchorsOf(
        harness.readTool.execute("read", { path: "s2.txt", offset: 7, limit: 3 }),
      );
      expect(window1).toEqual(hashes.slice(0, 3));
      expect(window2).toEqual(hashes.slice(6, 9));
      process.env.DSH_BETTER_EDIT_SPAN_MODE = "strict";
      _resetConfigCache();
      try {
        const message = await capture(() =>
          harness.editTool.execute("s2", {
            file: "s2.txt",
            edits: [
              { anchor_from: window1[0]!, anchor_to: window1[0]!, text: "L1" },
              { anchor_from: window1[2]!, anchor_to: window2[0]!, text: "R" },
            ],
          }),
        );
        expect(message).toBe(
          [
            verdict(1, 2),
            bullet(
              1,
              "s2.txt",
              "E_UNSERVED_RANGE",
              "Strict span mode refused the edit to s2.txt: 3 of the 5 file lines it replaces " +
                "were never served.\n  Unserved file lines: 4-6",
            ),
          ].join("\n"),
        );
      } finally {
        delete process.env.DSH_BETTER_EDIT_SPAN_MODE;
        _resetConfigCache();
      }
    });
  });

  it("s3-cross-file: an anchor served for another file is stale in the target", async () => {
    await withTempFile("a3.txt", "shared\nleft\n", async ({ cwd }) => {
      await writeFile(join(cwd, "b3.txt"), "shared\nright\n", "utf-8");
      const harness = setupIntegrationTest(cwd);
      const a = await anchorsOf(harness.readTool.execute("read", { path: "a3.txt" }));
      const b = await anchorsOf(
        harness.readTool.execute("read", { path: "b3.txt", offset: 2, limit: 1 }),
      );
      const message = await capture(() =>
        harness.editTool.execute("s3", {
          file: "b3.txt",
          edits: [
            { anchor_from: b[0]!, anchor_to: b[0]!, text: "RIGHT" },
            { anchor_from: a[0]!, anchor_to: a[0]!, text: "R" },
          ],
        }),
      );
      expect(message).toBe(
        [
          verdict(1, 2),
          bullet(
            1,
            "b3.txt",
            "E_STALE_ANCHOR",
            `1 stale anchor in b3.txt: "${a[0]!}". Re-read for fresh anchors.`,
          ),
        ].join("\n"),
      );
      expect(await readFile(join(cwd, "a3.txt"), "utf-8")).toBe("shared\nleft\n");
      expect(await readFile(join(cwd, "b3.txt"), "utf-8")).toBe("shared\nright\n");
    });
  });

  it("s4-malformed-anchor-item: a shape-invalid anchor is one bullet naming the fault", async () => {
    const content = "one\ntwo\n";
    await withTempFile("s4.txt", content, async ({ cwd, path }) => {
      const hashes = await seededHashes(content.trimEnd(), path);
      const harness = setupIntegrationTest(cwd);
      const anchors = await anchorsOf(harness.readTool.execute("read", { path: "s4.txt" }));
      expect(anchors).toEqual(hashes);
      const message = await capture(() =>
        harness.editTool.execute("s4", {
          file: "s4.txt",
          edits: [
            { anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "ONE" },
            { anchor_from: "zz", anchor_to: hashes[1]!, text: "R" },
          ],
        }),
      );
      expect(message).toBe(
        [
          verdict(1, 2),
          bullet(
            1,
            "s4.txt",
            "E_MALFORMED_ANCHOR",
            'Invalid anchor "zz": Expected a 4-char alphanumeric anchor (e.g. "aB3c").',
          ),
        ].join("\n"),
      );
    });
  });

  it("s5-noop-loop: the rejected repeat carries the on-disk range and its serve note", async () => {
    const content = "one\ntwo\nthree\nfour\n";
    await withTempFile("s5.txt", content, async ({ cwd, path }) => {
      const hashes = await seededHashes(content.trimEnd(), path);
      const lines = content.split("\n").slice(0, -1);
      const harness = setupIntegrationTest(cwd);
      const first = await anchorsOf(
        harness.readTool.execute("read", { path: "s5.txt", offset: 1, limit: 1 }),
      );
      const last = await anchorsOf(
        harness.readTool.execute("read", { path: "s5.txt", offset: 4, limit: 1 }),
      );
      expect(first).toEqual([hashes[0]!]);
      expect(last).toEqual([hashes[3]!]);
      const call = () =>
        harness.editTool.execute("s5", {
          file: "s5.txt",
          edits: [
            { anchor_from: first[0]!, anchor_to: last[0]!, text: "one\ntwo\nthree\nfour" },
            { anchor_from: first[0]!, anchor_to: last[0]!, text: "one\ntwo\nthree\nfour" },
          ],
        });
      expect(getText(await call())).toContain("was a noop");
      const message = await capture(call);
      expect(message).toBe(
        [
          verdict(1, 2),
          bullet(
            0,
            "s5.txt",
            "E_NOOP_LOOP",
            `identical edit (${hashes[0]!} → ${hashes[3]!}) submitted 3×, no changes each time. ` +
              "Range already contains this text; resend will reject the batch." +
              `\n  ${rowBlock("Current on-disk range:", hashes, lines)}\n  ${ROWS_SERVED_NOTE}`,
          ),
        ].join("\n"),
      );
    });
  });

  it("s6-one-item-range: a one-item call throws the bare range refusal with its rows", async () => {
    const content = "one\ntwo\nthree\n";
    const disk = "one\nTWO\nthree\n";
    await withTempFile("s6.txt", content, async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const anchors = await anchorsOf(harness.readTool.execute("read", { path: "s6.txt" }));
      expect(anchors).toEqual(await seededHashes(content.trimEnd(), path));
      await writeFile(path, disk, "utf-8");
      const message = await capture(() =>
        harness.editTool.execute("s6", {
          file: "s6.txt",
          edits: [{ anchor_from: anchors[0]!, anchor_to: anchors[2]!, text: "X" }],
        }),
      );
      const hashes = await seededHashes(disk.trimEnd(), path);
      const lines = disk.split("\n").slice(0, -1);
      const evidence = await lineageEvidence(cwd, path);
      const onDisk = await readFile(path, "utf-8");
      expect(message, `${evidence}\non-disk bytes: ${JSON.stringify(onDisk)}`).toBe(
        `[TO MODEL] [E_STALE_RANGE] line 2 in s6.txt no longer resolves to the line identity ` +
          `it was served with.\n${rowBlock("Current range:", hashes, lines, "")}`,
      );
      expect(onDisk).toBe(disk);
    });
  });

  it("s7-two-failures: two bullets render in item order, each with its own region", async () => {
    const content = "alpha\nbeta\ngamma\ndelta\nepsilon\nzeta\n";
    const disk = "alpha\nBETA\ngamma\ndelta\nEPSILON\nzeta\n";
    await withTempFile("s7.txt", content, async ({ cwd, path }) => {
      const served = await seededHashes(content.trimEnd(), path);
      const harness = setupIntegrationTest(cwd);
      const anchors = await anchorsOf(harness.readTool.execute("read", { path: "s7.txt" }));
      expect(anchors).toEqual(served);
      await writeFile(path, disk, "utf-8");
      const message = await capture(() =>
        harness.editTool.execute("s7", {
          file: "s7.txt",
          edits: [
            { anchor_from: served[0]!, anchor_to: served[2]!, text: "R1" },
            { anchor_from: served[3]!, anchor_to: served[5]!, text: "R2" },
          ],
        }),
      );
      const hashes = await seededHashes(disk.trimEnd(), path);
      const lines = disk.split("\n").slice(0, -1);
      expect(message).toBe(
        [
          verdict(2, 2),
          bullet(
            0,
            "s7.txt",
            "E_STALE_RANGE",
            `line 2 in s7.txt no longer resolves to the line identity it was served with.\n  ` +
              rowBlock("Current range:", hashes.slice(0, 3), lines.slice(0, 3)),
          ),
          bullet(
            1,
            "s7.txt",
            "E_STALE_RANGE",
            `line 5 in s7.txt no longer resolves to the line identity it was served with.\n  ` +
              rowBlock("Current range:", hashes.slice(3, 6), lines.slice(3, 6)),
          ),
        ].join("\n"),
      );
    });
  });

  it("s8-rowless-stale-anchor: a one-item stale anchor renders the bare rowless refusal", async () => {
    const content = "one\ntwo\nthree\nfour\n";
    const disk = "ONE\nTWO\nTHREE\nFOUR\n";
    await withTempFile("s8.txt", content, async ({ cwd, path }) => {
      const served = await seededHashes(content.trimEnd(), path);
      const harness = setupIntegrationTest(cwd);
      const anchors = await anchorsOf(harness.readTool.execute("read", { path: "s8.txt" }));
      expect(anchors).toEqual(served);
      await writeFile(path, disk, "utf-8");
      const message = await capture(() =>
        harness.editTool.execute("s8", {
          file: "s8.txt",
          edits: [{ anchor_from: served[0]!, anchor_to: served[1]!, text: "R" }],
        }),
      );
      expect(message).toBe(
        `[TO MODEL] [E_STALE_ANCHOR] 2 stale anchors in s8.txt: "${served[0]!}", ` +
          `"${served[1]!}". Re-read for fresh anchors.`,
      );
      expect(await readFile(path, "utf-8")).toBe(disk);
    });
  });

  it("s9-changed-buffer: a failure behind a changed buffer is rowless and names the read", async () => {
    const content = "alpha\nbeta\ngamma\ndelta\n";
    await withTempFile("s9.txt", content, async ({ cwd, path }) => {
      const served = await seededHashes(content.trimEnd(), path);
      const harness = setupIntegrationTest(cwd);
      const anchors = await anchorsOf(harness.readTool.execute("read", { path: "s9.txt" }));
      expect(anchors).toEqual(served);
      const message = await capture(() =>
        harness.editTool.execute("s9", {
          file: "s9.txt",
          edits: [
            { anchor_from: served[1]!, anchor_to: served[1]!, text: "beta\nINSERTED" },
            { anchor_from: served[0]!, anchor_to: served[2]!, text: "R" },
          ],
        }),
      );
      expect(message).toBe(
        [
          verdict(1, 2),
          bullet(
            1,
            "s9.txt",
            "E_STALE_RANGE",
            "served span (3 lines) no longer matches current range (4 lines) in s9.txt. " +
              "Re-read." +
              changedBufferNote("1-3"),
          ),
        ].join("\n"),
      );
    });
  });

  it("s10-control: a two-item batch applies and its success shape is unchanged", async () => {
    const content = "alpha\nbeta\n";
    await withTempFile("s10.txt", content, async ({ cwd, path }) => {
      const harness = setupIntegrationTest(cwd);
      const anchors = await anchorsOf(harness.readTool.execute("read", { path: "s10.txt" }));
      expect(anchors).toEqual(await seededHashes(content.trimEnd(), path));
      const text = getText(
        await harness.editTool.execute("s10", {
          file: "s10.txt",
          edits: [
            { anchor_from: anchors[0]!, anchor_to: anchors[0]!, text: "ALPHA" },
            { anchor_from: anchors[1]!, anchor_to: anchors[1]!, text: "BETA" },
          ],
        }),
      );
      expect(text.startsWith("Successfully edited 1 file(s) — 2 of 2 edit(s) applied")).toBe(true);
      expect(await readFile(path, "utf-8")).toBe("ALPHA\nBETA\n");
    });
  });
});
