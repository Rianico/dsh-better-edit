import { beforeAll, describe, expect, it } from "vitest";

import { assertReadRequest } from "../../src/contract.js";
import {
  DEFAULT_MAX_LINES,
  READ_MODE_REFUSAL,
  readView,
  fmtReadPreview,
} from "../../src/file-view.js";
import { MAX_READ_LINE_BYTES } from "../../src/constants.js";
import { localIO } from "../../src/fs-bridge.js";
import { loadHashStore, type InternalHashStore } from "../../src/hash-store.js";
import { readAndServe } from "../../src/read-and-serve.js";
import { driftReported, loadServed, markDriftReported } from "../../src/session-view.js";
import { buildReadTool } from "../../src/tool-read.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import {
  extractHash,
  getText,
  makeExec,
  setupIntegrationTest,
  withTempBytes,
  withTempFile,
} from "../support/fixtures.js";

beforeAll(async () => {
  await initHasher();
});

const ANCHOR_ROW = /^[A-Za-z0-9]{4}│/;

function rowsOf(text: string): string[] {
  return text
    .split("\n")
    .filter((line) => ANCHOR_ROW.test(line))
    .map((line) => line.split("│")[1]!);
}

async function internalStore(): Promise<InternalHashStore> {
  return (await loadHashStore()) as InternalHashStore;
}

type ReadValue = { text: string; warning?: string; presentation: unknown };
type RawReadTool = {
  execute(args: unknown, exec: unknown): Promise<ReadValue>;
};

describe("read wire — mode", () => {
  it("admits outline on the live schema gate", async () => {
    await withTempFile("t.txt", "a\nb\n", async ({ cwd }) => {
      const { readTool } = setupIntegrationTest(cwd);
      const result = await readTool.execute("r", { path: "t.txt", mode: "outline" });
      expect(getText(result)).toContain("[No symbols found.]");
    });
  });

  it("admits outline on the direct contract path and keeps one sentence for unknown modes", () => {
    expect(() => assertReadRequest({ path: "t.txt", mode: "outline" })).not.toThrow();
    expect(() => assertReadRequest({ path: "t.txt", mode: "bogus" })).toThrow(READ_MODE_REFUSAL);
    expect(READ_MODE_REFUSAL).toBe(
      'Read request field "mode" must be "served", "verbatim" or "outline".',
    );
    expect(() => assertReadRequest({ path: "t.txt", mode: "served" })).not.toThrow();
    expect(() => assertReadRequest({ path: "t.txt", mode: "verbatim" })).not.toThrow();
    expect(() => assertReadRequest({ path: "t.txt" })).not.toThrow();
  });

  it("advertises served, verbatim and outline in the live schema", () => {
    const tool = buildReadTool(localIO()) as unknown as {
      parameters: { properties: { mode: { enum?: string[] } } };
    };
    expect(tool.parameters.properties.mode.enum).toEqual(["served", "verbatim", "outline"]);
  });
});

describe("verbatim — hashless render", () => {
  it("renders plain rows, serves nothing, and never allocates anchors", async () => {
    const content = "alpha\nbeta\ngamma\n";
    await withTempFile("plain.txt", content, async ({ cwd, path }) => {
      const sessionKey = "verbatim-hashless";
      const store = await internalStore();

      const view = await readView(localIO(), "plain.txt", cwd, {
        mode: "verbatim",
        reservedHashes: new Set<string>(),
        retiredHashes: new Set<string>(),
      });
      expect(view.hashes).toEqual([]);
      expect(view.served).toEqual([]);
      expect(view.shown.map((row) => row.text)).toEqual(["alpha", "beta", "gamma"]);
      expect(view.text).toBe("alpha\nbeta\ngamma");
      expect(view.text.split("\n").some((line) => ANCHOR_ROW.test(line))).toBe(false);

      const result = await readAndServe(localIO(), "plain.txt", cwd, {
        sessionKey,
        mode: "verbatim",
      });
      expect(result.text).toBe("alpha\nbeta\ngamma");
      expect(result.served).toEqual([]);
      expect(await loadServed(sessionKey, path)).toEqual([]);
      expect(await driftReported(sessionKey, path)).toEqual(new Set());
      expect(store.latestLineageFor(path), "no snapshot lineage was materialized").toBeUndefined();

      const served = await readAndServe(localIO(), "plain.txt", cwd, { sessionKey });
      expect(served.served.length).toBe(3);
      expect(store.latestLineageFor(path)).toBeDefined();
    });
  });

  it("keeps paging and the continuation hint identical across modes", async () => {
    const lines = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`);
    await withTempFile("paging.txt", `${lines.join("\n")}\n`, async ({ cwd }) => {
      const served = await readView(localIO(), "paging.txt", cwd, { offset: 3, limit: 2 });
      const verbatim = await readView(localIO(), "paging.txt", cwd, {
        offset: 3,
        limit: 2,
        mode: "verbatim",
      });
      expect(verbatim.nextOffset).toBe(served.nextOffset);
      expect(verbatim.nextOffset).toBe(5);
      expect(verbatim.text).toBe("line 3\nline 4\n\n" + served.text.split("\n\n").at(-1)!);
      expect(rowsOf(served.text)).toEqual(["line 3", "line 4"]);
      expect(verbatim.served).toEqual([]);
    });
  });

  it("unions verbatim windows exactly like served windows", async () => {
    const lines = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`);
    await withTempFile("union.txt", `${lines.join("\n")}\n`, async ({ cwd }) => {
      const windows = [
        { offset: 1, limit: 3 },
        { offset: 2, limit: 3 },
      ];
      const served = await readView(localIO(), "union.txt", cwd, { windows });
      const verbatim = await readView(localIO(), "union.txt", cwd, { windows, mode: "verbatim" });
      expect(verbatim.text).toContain("=== Lines 1-4 of 20 ===");
      expect(served.text).toContain("=== Lines 1-4 of 20 ===");
      expect(verbatim.text).toBe("=== Lines 1-4 of 20 ===\nline 1\nline 2\nline 3\nline 4");
      expect(rowsOf(served.text)).toEqual(["line 1", "line 2", "line 3", "line 4"]);
      expect(verbatim.served).toEqual([]);
    });
  });

  it("sizes the per-line cap without the anchor prefix", async () => {
    const ten = "0123456789";
    const served = await fmtReadPreview(
      `${ten}\n`,
      { windows: [{ offset: 1, limit: 1 }] },
      undefined,
      "/tmp/cap.txt",
      10,
      100,
    );
    expect(served.text).toContain("exceeds the 10B limit");

    const verbatim = await fmtReadPreview(
      `${ten}\n`,
      { windows: [{ offset: 1, limit: 1 }], verbatim: true },
      undefined,
      "/tmp/cap.txt",
      10,
      100,
    );
    expect(verbatim.text).toBe("=== Lines 1-1 of 1 ===\n0123456789");
    expect(verbatim.shown.map((row) => row.text)).toEqual([ten]);

    const prefixCost = "aaaa\nbbbb\n";
    const budget = 12;
    const servedBudget = await fmtReadPreview(
      prefixCost,
      { offset: 1, limit: 2 },
      undefined,
      "/tmp/cap.txt",
      budget,
      100,
    );
    const verbatimBudget = await fmtReadPreview(
      prefixCost,
      { offset: 1, limit: 2, verbatim: true },
      undefined,
      "/tmp/cap.txt",
      budget,
      100,
    );
    expect(
      servedBudget.served.map((row) => row.position),
      "the prefix spends budget",
    ).toEqual([0]);
    expect(servedBudget.text).toContain("Use offset=2 to continue.");
    expect(
      verbatimBudget.shown.map((row) => row.text),
      "prefix-free budget fits both",
    ).toEqual(["aaaa", "bbbb"]);
    expect(verbatimBudget.text).toBe("aaaa\nbbbb");
  });

  it("renders an oversized verbatim row as the same placeholder the served mode uses", async () => {
    const huge = "x".repeat(MAX_READ_LINE_BYTES + 5);
    await withTempFile("huge.txt", `${huge}\ntail\n`, async ({ cwd }) => {
      const view = await readView(localIO(), "huge.txt", cwd, { mode: "verbatim" });
      expect(view.text).toContain("[Line 1:");
      expect(view.text).toContain("not shown.");
      expect(view.text).toContain("tail");
      expect(view.shown.map((row) => row.text)).toEqual([view.shown[0]!.text, "tail"]);
      expect(view.shown[0]!.text.startsWith("[Line 1:")).toBe(true);
    });
  });

  it("renders an empty file at any offset with the plain marker", async () => {
    await withTempFile("empty.txt", "", async ({ cwd }) => {
      for (const offset of [undefined, 1, 5]) {
        const view = await readView(localIO(), "empty.txt", cwd, {
          mode: "verbatim",
          ...(offset === undefined ? {} : { offset }),
        });
        expect(view.text).toBe("[File is empty.]");
        expect(view.served).toEqual([]);
        expect(view.shown).toEqual([]);
        expect(view.text).not.toContain("Use edit to insert");
      }

      const served = await readView(localIO(), "empty.txt", cwd, {});
      expect(served.text).toContain("[File is empty. Use edit to insert content.]");
      expect(served.served).toHaveLength(1);
      const beyond = await readView(localIO(), "empty.txt", cwd, { offset: 5 });
      expect(beyond.text).toContain("The file is empty. Use edit to insert content.");
    });
  });

  it("renders a lone blank line as its own verbatim marker", async () => {
    await withTempFile("blank.txt", "\n", async ({ cwd }) => {
      const verbatim = await readView(localIO(), "blank.txt", cwd, { mode: "verbatim" });
      expect(verbatim.text).toBe("[1 empty line]");
      expect(verbatim.served).toEqual([]);

      const served = await readView(localIO(), "blank.txt", cwd, {});
      expect(served.served).toHaveLength(1);
      expect(served.text.split("\n")[0]).toMatch(/^[A-Za-z0-9]{4}│$/);
    });
  });
});

describe("verbatim — serve and drift gate", () => {
  it("leaves reported drift reported on a full-file verbatim read", async () => {
    await withTempFile("drift.txt", "a\nb\nc\n", async ({ cwd, path }) => {
      const sessionKey = "verbatim-drift";
      await markDriftReported(sessionKey, path, ["abca"]);
      const result = await readAndServe(localIO(), "drift.txt", cwd, {
        sessionKey,
        mode: "verbatim",
      });
      expect(result.text).toBe("a\nb\nc");
      expect(await driftReported(sessionKey, path)).toEqual(new Set(["abca"]));

      await readAndServe(localIO(), "drift.txt", cwd, { sessionKey });
      expect(await driftReported(sessionKey, path)).toEqual(new Set());
    });
  });

  it("serves no rows and clears no served state it did not create", async () => {
    await withTempFile("state.txt", "one\ntwo\n", async ({ cwd, path }) => {
      const sessionKey = "verbatim-state";
      const first = await readAndServe(localIO(), "state.txt", cwd, { sessionKey });
      const before = await loadServed(sessionKey, path);

      const verbatim = await readAndServe(localIO(), "state.txt", cwd, {
        sessionKey,
        mode: "verbatim",
      });
      expect(verbatim.served).toEqual([]);
      expect(await loadServed(sessionKey, path)).toEqual(before);
      expect(getText({ content: [{ text: first.text }] })).toContain("│");
    });
  });

  it("still resolves an anchor window against earlier leases but serves nothing", async () => {
    const lines = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`);
    await withTempFile("anchor.txt", `${lines.join("\n")}\n`, async ({ cwd }) => {
      const sessionKey = "verbatim-anchor";
      const served = await readAndServe(localIO(), "anchor.txt", cwd, { sessionKey });
      const anchor = extractHash(served.text.split("\n").find((line) => line.endsWith("│line 5"))!);

      const verbatim = await readAndServe(localIO(), "anchor.txt", cwd, {
        sessionKey,
        mode: "verbatim",
        windows: [{ around_anchor: anchor, radius: 1 }],
      });
      expect(verbatim.text).toContain("=== Lines 4-6 of 12 ===");
      expect(verbatim.text).toContain("line 4\nline 5\nline 6");
      expect(verbatim.served).toEqual([]);
    });
  });
});

describe("verbatim — encoding and notices", () => {
  it("keeps the encoding reopen contract in both modes", async () => {
    const gbk = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a]);
    await withTempBytes("gbk.txt", gbk, async ({ cwd }) => {
      const served = await readView(localIO(), "gbk.txt", cwd, { encoding: "gbk" });
      const verbatim = await readView(localIO(), "gbk.txt", cwd, {
        encoding: "gbk",
        mode: "verbatim",
      });
      expect(served.text).toContain("你好");
      expect(verbatim.text).toBe("你好");
    });
  });

  it("carries the mixed-EOL notice in both modes", async () => {
    await withTempFile("mixed.txt", "a\r\nb\r\nc\n", async ({ cwd }) => {
      const served = await readAndServe(localIO(), "mixed.txt", cwd, { sessionKey: "mixed" });
      const verbatim = await readAndServe(localIO(), "mixed.txt", cwd, {
        sessionKey: "mixed",
        mode: "verbatim",
      });
      expect(served.text).toContain("[W_MIXED_EOL]");
      expect(verbatim.text).toContain("[W_MIXED_EOL]");
    });
  });
});

describe("verbatim — read card", () => {
  it("keeps served-mode card rows exactly as before", async () => {
    await withTempFile("card.txt", "a\nb\nc\n", async ({ cwd }) => {
      const tool = buildReadTool(localIO()) as unknown as RawReadTool;
      const execFor = makeExec(cwd, "card-served");
      const value = await tool.execute({ path: "card.txt" }, execFor({ path: "card.txt" }));
      const lines = (value.presentation as { lines: { number: number; text: string }[] }).lines;
      expect(lines).toEqual([
        { number: 1, text: "a" },
        { number: 2, text: "b" },
        { number: 3, text: "c" },
      ]);
      expect(rowsOf(value.text)).toEqual(["a", "b", "c"]);
    });
  });

  it("builds the verbatim card from the plain rows, with the oversize placeholder", async () => {
    const huge = "x".repeat(MAX_READ_LINE_BYTES + 5);
    await withTempFile("vcard.txt", `${huge}\ntail\n`, async ({ cwd }) => {
      const tool = buildReadTool(localIO()) as unknown as RawReadTool;
      const execFor = makeExec(cwd, "card-verbatim");
      const value = await tool.execute(
        { path: "vcard.txt", mode: "verbatim" },
        execFor({ path: "vcard.txt" }),
      );
      const lines = (value.presentation as { lines: { number: number; text: string }[] }).lines;
      expect(lines).toHaveLength(2);
      expect(lines[0]!.text.startsWith("[Line 1:")).toBe(true);
      expect(lines[1]).toEqual({ number: 2, text: "tail" });
    });
  });

  it("caps the verbatim card at the same line budget as served", async () => {
    const lines = Array.from({ length: DEFAULT_MAX_LINES + 5 }, (_, index) => `l${index + 1}`);
    await withTempFile("vlong.txt", `${lines.join("\n")}\n`, async ({ cwd }) => {
      const tool = buildReadTool(localIO()) as unknown as RawReadTool;
      const execFor = makeExec(cwd, "card-long");
      const value = await tool.execute(
        { path: "vlong.txt", mode: "verbatim" },
        execFor({ path: "vlong.txt" }),
      );
      const card = value.presentation as { lines: unknown[]; totalLines: number };
      expect(card.totalLines).toBe(DEFAULT_MAX_LINES + 5);
      expect(card.lines).toHaveLength(DEFAULT_MAX_LINES);
      expect(value.text).toContain(`Use offset=${DEFAULT_MAX_LINES + 1} to continue.`);
      expect(value.text.split("\n").some((line) => ANCHOR_ROW.test(line))).toBe(false);
    });
  });
});
