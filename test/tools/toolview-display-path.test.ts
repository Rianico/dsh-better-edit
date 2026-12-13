/**
 * #348 display path: the metadata `path` is `relative(cwd, absolutePath)`, so a file outside the
 * workspace replays with a leading `..` run. Compaction is display-only — the persisted `path`
 * stays the tooltip's full value — so these tests pin the fold table, the chip split, and the
 * model carrying both forms while a cold replay leaves `presentationMeta.version` untouched.
 */
import { describe, expect, it } from "vitest";
import { PRESENTATION_META_VERSION } from "../../src/presentation-meta.js";
import type { DiffHunk } from "../../src/presentation-meta.js";
import { chipPathParts, compactDisplayPath, editCardModel } from "../../src/client/toolview.js";

const FOLD_TABLE: Array<[string, string]> = [
  ["..\\..\\..\\Desktop\\x.txt", "…\\Desktop\\x.txt"],
  ["../../../a/b.txt", "…/a/b.txt"],
  [".\\..\\x.txt", "…\\x.txt"],
  ["..", "…"],
  ["../", "…/"],
  ["../..", "…"],
  ["..foo/bar", "..foo/bar"],
  [".\\a\\b.txt", ".\\a\\b.txt"],
  ["a/b.txt", "a/b.txt"],
  ["a/../b.txt", "a/../b.txt"],
  ["/abs/x.txt", "/abs/x.txt"],
  ["C:\\abs\\x.txt", "C:\\abs\\x.txt"],
  ["C:x", "C:x"],
  ["\\\\server\\share\\x", "\\\\server\\share\\x"],
  ["~/a", "~/a"],
  ["~\\a", "~\\a"],
  ["…/a", "…/a"],
  ["", ""],
];

function meta(path: string): unknown {
  const diff: DiffHunk = {
    path,
    absolutePath: `/repo/${path}`,
    oldText: "a\n",
    newText: "b\n",
    rows: [
      { marker: "-", anchor: "Kd4m", text: "a" },
      { marker: "+", anchor: "Rq7x", text: "b" },
    ],
    added: 1,
    removed: 1,
  };
  return {
    diffs: [diff],
    presentationMeta: {
      version: PRESENTATION_META_VERSION,
      kind: "diff",
      dryRun: false,
      warnings: { count: 0, codes: [] },
    },
  };
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

describe("display path compaction (#348)", () => {
  it("folds only a leading run of whole `..` segments", () => {
    for (const [input, expected] of FOLD_TABLE) {
      expect(compactDisplayPath(input), `fold ${JSON.stringify(input)}`).toBe(expected);
    }
  });

  it("folds a `./` prefix only when a parent run follows it", () => {
    expect(compactDisplayPath("./../a.txt")).toBe("…/a.txt");
    expect(compactDisplayPath("./a.txt")).toBe("./a.txt");
  });
});

describe("chip path split (#348)", () => {
  it("separates the directory from the filename on either separator", () => {
    expect(chipPathParts("src/a.ts")).toEqual({ directory: "src/", filename: "a.ts" });
    expect(chipPathParts("…\\Desktop\\x.txt")).toEqual({
      directory: "…\\Desktop\\",
      filename: "x.txt",
    });
  });

  it("keeps a bare or trailing-separator path whole in the filename arm", () => {
    expect(chipPathParts("a.ts")).toEqual({ directory: "", filename: "a.ts" });
    expect(chipPathParts("…")).toEqual({ directory: "", filename: "…" });
    expect(chipPathParts("…/")).toEqual({ directory: "…/", filename: "" });
  });
});

describe("card model display path (#348)", () => {
  it("carries the full path and the folded chip text beside it", () => {
    const path = "..\\..\\..\\Desktop\\x.txt";
    const model = editCardModel(meta(path));
    expect(model?.summary.path).toBe(path);
    expect(model?.summary.displayPath).toBe("…\\Desktop\\x.txt");
    expect(model?.sections[0]?.path).toBe(path);
    expect(model?.sections[0]?.displayPath).toBe("…\\Desktop\\x.txt");
  });

  it("folds every section header of a multi-file edit", () => {
    const first = meta("../a/one.txt") as {
      diffs: DiffHunk[];
      presentationMeta: Record<string, unknown>;
    };
    const second = meta("src/two.txt") as { diffs: DiffHunk[] };
    const multi = {
      diffs: [first.diffs[0]!, second.diffs[0]!],
      presentationMeta: first.presentationMeta,
    };
    const model = editCardModel(multi);
    expect(model?.sections.map((section) => section.path)).toEqual(["../a/one.txt", "src/two.txt"]);
    expect(model?.sections.map((section) => section.displayPath)).toEqual([
      "…/a/one.txt",
      "src/two.txt",
    ]);
  });

  it("narrows a frozen cold replay without mutating it or the version", () => {
    const persisted = deepFreeze(meta("../../../Desktop/x.txt"));
    const before = JSON.stringify(persisted);
    const model = editCardModel(persisted);
    expect(model?.summary.path).toBe("../../../Desktop/x.txt");
    expect(model?.summary.displayPath).toBe("…/Desktop/x.txt");
    expect(JSON.stringify(persisted)).toBe(before);
    expect((persisted as { presentationMeta: { version: unknown } }).presentationMeta.version).toBe(
      PRESENTATION_META_VERSION,
    );
  });
});
