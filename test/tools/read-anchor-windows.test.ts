import { writeFile } from "node:fs/promises";
import { beforeAll, describe, expect, it } from "vitest";

import { assertReadRequest } from "../../src/contract.js";
import {
  DEFAULT_ANCHOR_RADIUS,
  DEFAULT_WINDOW_LIMIT,
  MAX_READ_WINDOWS,
  WINDOWS_ARRAY_CONTRACT,
  fmtReadPreview,
  readView,
} from "../../src/file-view.js";
import { localIO } from "../../src/fs-bridge.js";
import { buildReadTool } from "../../src/tool-read.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import type { LeaseSpanSource } from "../../src/hashline/served-evidence.js";
import {
  extractHash,
  getText,
  setupIntegrationTest,
  useTestHome,
  withTempFile,
} from "../support/fixtures.js";

beforeAll(async () => {
  await initHasher();
});

const home = useTestHome();

const LINES = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`);
const TWENTY = `${LINES.join("\n")}\n`;

function rowsOf(text: string): string[] {
  return text
    .split("\n")
    .filter((line) => /^[A-Za-z0-9]{4}│/.test(line))
    .map((line) => line.split("│")[1]!);
}

function anchorsByLine(text: string): Map<string, string> {
  const rows = text.split("\n").filter((line) => /^[A-Za-z0-9]{4}│/.test(line));
  return new Map(rows.map((row) => [row.split("│")[1]!, extractHash(row)]));
}

/** A stable lease source: one anchor resolves to `line`, everything else misses. */
function sourceFor(anchor: string, line: number, retiredAt: number | null = null): LeaseSpanSource {
  return {
    leaseFor: (candidate) =>
      candidate === anchor
        ? { lineId: 7, servedLineNumber: line, servedSnapshotHash: "current", retiredAt }
        : undefined,
    rebasedLineOf: (lineId) => (lineId === 7 ? line : undefined),
    anchorHomes: () => [],
  };
}

describe("read admission — window shapes and bounds (contract seam)", () => {
  it("admits both window kinds and applies the upstream defaults", () => {
    const request = {
      path: "t.txt",
      windows: [{ offset: 3 }, { around_anchor: "aB1c" }],
    };
    assertReadRequest(request);
    expect(request.windows).toEqual([{ offset: 3 }, { around_anchor: "aB1c" }]);
    expect(DEFAULT_WINDOW_LIMIT).toBe(50);
    expect(DEFAULT_ANCHOR_RADIUS).toBe(10);
  });

  it("refuses a non-array windows value with the window-shape sentence", () => {
    expect(() => assertReadRequest({ path: "t.txt", windows: { offset: 1 } })).toThrow(
      WINDOWS_ARRAY_CONTRACT,
    );
  });

  it("parses a JSON-stringified windows array for direct callers", () => {
    const request: Record<string, unknown> = {
      path: "t.txt",
      windows: JSON.stringify([{ offset: 1, limit: 2 }]),
    };
    assertReadRequest(request);
    expect(request.windows).toEqual([{ offset: 1, limit: 2 }]);
  });

  it("refuses a malformed JSON string with the same window-shape sentence", () => {
    expect(() => assertReadRequest({ path: "t.txt", windows: "[{" })).toThrow(
      WINDOWS_ARRAY_CONTRACT,
    );
  });

  it("counts the cap over mixed kinds and refuses a window with both shapes", () => {
    const mixed = Array.from({ length: MAX_READ_WINDOWS + 1 }, (_, index) =>
      index % 2 === 0 ? { offset: 1, limit: 1 } : { around_anchor: "aB1c" },
    );
    expect(() => assertReadRequest({ path: "t.txt", windows: mixed })).toThrow(
      `at most ${MAX_READ_WINDOWS} windows`,
    );
    expect(() =>
      assertReadRequest({ path: "t.txt", windows: [{ offset: 1, around_anchor: "aB1c" }] }),
    ).toThrow("line window");
    expect(() => assertReadRequest({ path: "t.txt", windows: [{ radius: 3 }] })).toThrow(
      "line window",
    );
  });

  it("refuses an anchor that is not four characters", () => {
    expect(() => assertReadRequest({ path: "t.txt", windows: [{ around_anchor: "aB1" }] })).toThrow(
      "4-character anchor",
    );
  });

  it("the live gate still rejects a stringified windows array before the body runs", async () => {
    await withTempFile("t.txt", TWENTY, async ({ cwd }) => {
      const { readTool } = setupIntegrationTest(cwd);
      await expect(
        readTool.execute("r", { path: "t.txt", windows: "[{ offset: 1, limit: 2 }]" }),
      ).rejects.toMatchObject({ code: "INVALID_ARGS" });
    });
  });
});

describe("fmtReadPreview — anchor windows", () => {
  it("defaults a line window to 50 lines and an anchor window to radius 10", async () => {
    const lineWindow = await fmtReadPreview(
      TWENTY,
      { windows: [{ offset: 11 }] },
      undefined,
      home.testPath,
    );
    expect(lineWindow.text).toContain("=== Lines 11-20 of 20 ===");
    expect(lineWindow.served.map((row) => row.position)).toEqual(
      [...Array(10).keys()].map((i) => i + 10),
    );

    const anchorWindow = await fmtReadPreview(
      TWENTY,
      {
        windows: [{ around_anchor: "aB1c" }],
        leaseSource: async () => sourceFor("aB1c", 10),
      },
      undefined,
      home.testPath,
    );
    expect(anchorWindow.text).toContain("=== Lines 1-20 of 20 ===");
    expect(rowsOf(anchorWindow.text)).toEqual(LINES);
  });

  it("clamps an anchor window at both ends of the file", async () => {
    const top = await fmtReadPreview(
      TWENTY,
      {
        windows: [{ around_anchor: "aB1c" }],
        leaseSource: async () => sourceFor("aB1c", 1),
      },
      undefined,
      home.testPath,
    );
    expect(top.text).toContain("=== Lines 1-11 of 20 ===");

    const bottom = await fmtReadPreview(
      TWENTY,
      {
        windows: [{ around_anchor: "aB1c", radius: 3 }],
        leaseSource: async () => sourceFor("aB1c", 19),
      },
      undefined,
      home.testPath,
    );
    expect(bottom.text).toContain("=== Lines 16-20 of 20 ===");
  });

  it("omits an anchor window on an empty file with a warning, never a zero-limit window", async () => {
    const result = await fmtReadPreview(
      "",
      {
        windows: [{ around_anchor: "aB1c" }],
        leaseSource: async () => sourceFor("aB1c", 1),
      },
      undefined,
      home.testPath,
    );
    expect(result.text).toBe("[Window warning: Anchor 'aB1c' not found; window omitted]");
    expect(result.served).toEqual([]);
    expect(result.text).not.toContain("=== Lines");
  });

  it("keeps anchor-miss warnings in request order and renders the surviving windows", async () => {
    const result = await fmtReadPreview(
      TWENTY,
      {
        windows: [
          { around_anchor: "aaaa" },
          { offset: 1, limit: 2 },
          { around_anchor: "bbbb" },
          { offset: 19, limit: 2 },
        ],
        leaseSource: async () => sourceFor("aB1c", 10),
      },
      undefined,
      home.testPath,
    );
    expect(result.text.indexOf("Anchor 'aaaa'")).toBeLessThan(result.text.indexOf("Anchor 'bbbb'"));
    expect(result.text.indexOf("Anchor 'bbbb'")).toBeLessThan(result.text.indexOf("=== Lines"));
    expect(result.text.indexOf("=== Lines 1-2 of 20 ===")).toBeLessThan(
      result.text.indexOf("=== Lines 19-20 of 20 ==="),
    );
    expect(result.served.map((row) => row.position)).toEqual([0, 1, 18, 19]);
  });

  it("keeps a past-EOF message in its caller slot after the leading warning block", async () => {
    const result = await fmtReadPreview(
      TWENTY,
      {
        windows: [
          { around_anchor: "aaaa" },
          { offset: 1, limit: 2 },
          { offset: 99, limit: 1 },
          { around_anchor: "bbbb" },
          { around_anchor: "bbbb" },
          { offset: 19, limit: 2 },
        ],
        leaseSource: async () => sourceFor("aB1c", 10),
      },
      undefined,
      home.testPath,
    );
    const warning = "Anchor 'aaaa' not found";
    const header = "=== Lines 1-2 of 20 ===";
    const pastEof = "Offset 99 is beyond end of file (20 lines total)";
    const lastWarning = "Anchor 'bbbb' not found";
    expect(result.text.indexOf(warning)).toBeLessThan(result.text.indexOf(lastWarning));
    expect(result.text.indexOf(lastWarning)).toBeLessThan(result.text.indexOf(header));
    expect(result.text.indexOf(header)).toBeLessThan(result.text.indexOf(pastEof));
    expect(result.text.indexOf(pastEof)).toBeLessThan(
      result.text.indexOf("=== Lines 19-20 of 20 ==="),
    );
  });

  it("renders warnings only when every window is unresolved", async () => {
    const result = await fmtReadPreview(
      TWENTY,
      {
        windows: [{ around_anchor: "aaaa" }, { around_anchor: "bbbb" }],
        leaseSource: async () => sourceFor("aB1c", 10),
      },
      undefined,
      home.testPath,
    );
    expect(result.text).toBe(
      "[Window warning: Anchor 'aaaa' not found; window omitted]\n\n" +
        "[Window warning: Anchor 'bbbb' not found; window omitted]",
    );
    expect(result.served).toEqual([]);
    expect(result.text).not.toContain("beyond end of file");
  });

  it("merges a resolved anchor window into the union of an overlapping line window", async () => {
    const result = await fmtReadPreview(
      TWENTY,
      {
        windows: [
          { offset: 1, limit: 3 },
          { around_anchor: "aB1c", radius: 2 },
        ],
        leaseSource: async () => sourceFor("aB1c", 3),
      },
      undefined,
      home.testPath,
    );
    expect(result.text.match(/^=== Lines /gm)).toHaveLength(1);
    expect(result.text).toContain("=== Lines 1-5 of 20 ===");
    expect(result.served.map((row) => row.position)).toEqual([0, 1, 2, 3, 4]);
  });

  it("keeps windows: [] and top-level offset/limit precedence unchanged", async () => {
    const empty = await fmtReadPreview(TWENTY, { windows: [] }, undefined, home.testPath);
    expect(empty.served).toHaveLength(20);

    const precedence = await fmtReadPreview(
      TWENTY,
      { offset: 5, limit: 5, windows: [{ offset: 1, limit: 1 }] },
      undefined,
      home.testPath,
    );
    expect(precedence.served.map((row) => row.position)).toEqual([0]);
  });
});

describe("readView — injected lease source", () => {
  it("renders a live anchor window through the shared lease gate", async () => {
    await withTempFile("live.ts", TWENTY, async ({ cwd }) => {
      const view = await readView(localIO(), "live.ts", cwd, {
        windows: [{ around_anchor: "aB1c", radius: 1 }],
        leaseSource: async () => sourceFor("aB1c", 4),
      });
      expect(view.text).toContain("=== Lines 3-5 of 20 ===");
      expect(view.served.map((row) => row.position)).toEqual([2, 3, 4]);
    });
  });

  it("treats a retired lease and an unknown anchor as misses", async () => {
    await withTempFile("retired.ts", TWENTY, async ({ cwd }) => {
      const retired = await readView(localIO(), "retired.ts", cwd, {
        windows: [{ around_anchor: "aB1c" }],
        leaseSource: async () => sourceFor("aB1c", 4, 123),
      });
      expect(retired.text).toBe("[Window warning: Anchor 'aB1c' not found; window omitted]");
      expect(retired.served).toEqual([]);

      const unknown = await readView(localIO(), "retired.ts", cwd, {
        windows: [{ around_anchor: "cccc" }],
        leaseSource: async () => sourceFor("aB1c", 4),
      });
      expect(unknown.text).toBe("[Window warning: Anchor 'cccc' not found; window omitted]");
      expect(unknown.served).toEqual([]);
    });
  });

  it("misses an anchor that belongs to another file's lease table", async () => {
    await withTempFile("foreign.ts", TWENTY, async ({ cwd, path }) => {
      const view = await readView(localIO(), "foreign.ts", cwd, {
        windows: [{ around_anchor: "aB1c" }, { offset: 1, limit: 1 }],
        leaseSource: async (absolutePath) =>
          absolutePath === path ? undefined : sourceFor("aB1c", 4),
      });
      expect(view.text).toContain("Anchor 'aB1c' not found");
      expect(view.text).toContain("=== Lines 1-1 of 20 ===");
      expect(view.served.map((row) => row.position)).toEqual([0]);
    });
  });

  it("does not build the lease source when the request names no anchor window", async () => {
    await withTempFile("plain.ts", TWENTY, async ({ cwd }) => {
      let built = false;
      await readView(localIO(), "plain.ts", cwd, {
        windows: [{ offset: 1, limit: 2 }],
        leaseSource: async () => {
          built = true;
          return undefined;
        },
      });
      expect(built).toBe(false);
    });
  });
});

describe("read tool — anchor windows", () => {
  it("returns the centred rows, serves them, and edits through the anchors they carry", async () => {
    await withTempFile("around.ts", TWENTY, async ({ cwd, path }) => {
      const { readTool, editTool } = setupIntegrationTest(cwd);
      const first = await readTool.execute("r1", { path: "around.ts" });
      const target = anchorsByLine(getText(first)).get("line 10")!;

      const around = await readTool.execute("r2", {
        path: "around.ts",
        windows: [{ around_anchor: target, radius: 2 }],
      });
      const text = getText(around);
      expect(text).toContain("=== Lines 8-12 of 20 ===");
      expect(rowsOf(text)).toEqual(LINES.slice(7, 12));

      const byLine = anchorsByLine(text);
      const edited = await editTool.execute("e1", {
        path: "around.ts",
        anchor_from: byLine.get("line 8")!,
        anchor_to: byLine.get("line 12")!,
        replace_with: "X",
      });
      expect(getText(edited)).toContain("Successfully edited");
      expect(await import("node:fs/promises").then((fs) => fs.readFile(path, "utf-8"))).toBe(
        [...LINES.slice(0, 7), "X", ...LINES.slice(12)].join("\n") + "\n",
      );
    });
  });

  it("follows the anchor's current line after an external shift above it", async () => {
    await withTempFile("shift.ts", TWENTY, async ({ cwd, path }) => {
      const { readTool } = setupIntegrationTest(cwd);
      const first = await readTool.execute("r1", { path: "shift.ts" });
      const target = anchorsByLine(getText(first)).get("line 10")!;

      await writeFile(path, `prepended one\nprepended two\n${TWENTY}`, "utf-8");

      const around = await readTool.execute("r2", {
        path: "shift.ts",
        windows: [{ around_anchor: target, radius: 1 }],
      });
      const text = getText(around);
      expect(text).toContain("=== Lines 11-13 of 22 ===");
      expect(rowsOf(text)).toEqual(["line 9", "line 10", "line 11"]);
    });
  });

  it("misses an anchor served for another file while the rest of the call returns", async () => {
    await withTempFile("a.ts", TWENTY, async ({ cwd }) => {
      const foreignContent = "alpha\nbeta\ngamma\n";
      await writeFile(`${cwd}/b.ts`, foreignContent, "utf-8");
      const { readTool } = setupIntegrationTest(cwd);
      const first = await readTool.execute("r1", { path: "a.ts" });
      const target = anchorsByLine(getText(first)).get("line 10")!;

      const mixed = await readTool.execute("r2", {
        path: "b.ts",
        windows: [{ around_anchor: target }, { offset: 2, limit: 1 }],
      });
      const text = getText(mixed);
      expect(text).toContain(`Anchor '${target}' not found`);
      expect(rowsOf(text)).toEqual(["beta"]);
    });
  });

  it("serves a line shared by an anchor window and a line window exactly once", async () => {
    await withTempFile("union.ts", TWENTY, async ({ cwd }) => {
      const { readTool } = setupIntegrationTest(cwd);
      const first = await readTool.execute("r1", { path: "union.ts" });
      const target = anchorsByLine(getText(first)).get("line 4")!;

      const union = await readTool.execute("r2", {
        path: "union.ts",
        windows: [
          { offset: 1, limit: 3 },
          { around_anchor: target, radius: 1 },
        ],
      });
      const text = getText(union);
      expect(text.match(/^=== Lines /gm)).toHaveLength(1);
      expect(text).toContain("=== Lines 1-5 of 20 ===");
      expect(rowsOf(text)).toEqual(LINES.slice(0, 5));
    });
  });

  it("advertises both window branches in the read schema", () => {
    const tool = buildReadTool(localIO()) as unknown as {
      parameters: {
        properties: { windows: { items: { oneOf: Array<Record<string, unknown>> } } };
      };
    };
    const branches = tool.parameters.properties.windows.items.oneOf;
    expect(branches).toHaveLength(2);
    for (const branch of branches) {
      expect(branch.additionalProperties).toBe(false);
    }
    const [offsetBranch, anchorBranch] = branches as [
      { properties: Record<string, unknown>; required?: string[] },
      { properties: Record<string, unknown>; required?: string[] },
    ];
    expect(Object.keys(offsetBranch.properties).sort()).toEqual(["limit", "offset"]);
    expect(offsetBranch.required).toEqual(["offset"]);
    expect(Object.keys(anchorBranch.properties).sort()).toEqual(["around_anchor", "radius"]);
    expect(anchorBranch.required).toEqual(["around_anchor"]);
  });
});
