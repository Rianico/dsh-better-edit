import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withWorkspace } from "../../src/workspace-context.js";

import { localIO } from "../../src/fs-bridge.js";
import { buildReadTool, type ReadToolOptions } from "../../src/tool-read.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import { _resetConfigCache } from "../../src/store-config.js";
import { loadServed } from "../../src/session-view.js";
import { selectionRangeNote } from "../../src/selection-note/selection-range-note.js";
import type {
  EnclosingChain,
  SpanProvider,
  SpanSource,
} from "../../src/selection-note/provider-contract.js";
import type { SpanKind } from "../../src/selection-note/span-kind.js";
import { makeExec, withTempFile } from "../support/fixtures.js";

beforeAll(async () => {
  await initHasher();
});

beforeEach(() => {
  delete process.env.DSH_BETTER_EDIT_SELECTION_RANGE;
  _resetConfigCache();
});

const ANCHOR_ROW = /^[A-Za-z0-9]{4}│/;
const NOTE_PREFIX = "◤ ";
const SECTION_TICK = /^=== Lines \d+-\d+ of \d+ ===$/;

/** Sixteen visible lines: `Language` (5-13), `Nested` (11-13), `Next` (14-16). */
const MARKDOWN = `# Guide

Intro.

## Language

Alpha.
Beta.

### Nested

Gamma.

## Next

Delta.
`;

/** Forty visible lines, so a window can sit far inside a fake chain. */
const FORTY = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";

/** Five visible lines for multi-section fake chains. */
const FIVE = "a\nb\nc\nd\ne\n";

type ReadValue = { text: string; presentation: unknown };

/** Build one read tool session; the provider and fault sink are the only seams the tests inject. */
function reader(options: ReadToolOptions = {}) {
  const tool = buildReadTool(localIO(), options) as unknown as {
    execute(args: unknown, exec: unknown): Promise<ReadValue>;
  };
  return (cwd: string, args: Record<string, unknown>) =>
    tool.execute(args, makeExec(cwd)(args) as never);
}

function rowsOf(text: string): string[] {
  return text
    .split("\n")
    .filter((line) => ANCHOR_ROW.test(line))
    .map((line) => line.slice(line.indexOf("│") + 1));
}

function noteLines(text: string): string[] {
  return text.split("\n").filter((line) => line.startsWith(NOTE_PREFIX));
}

function sectionTicks(text: string): string[] {
  return text.split("\n").filter((line) => SECTION_TICK.test(line));
}

function span(start: number, end: number, kind: SpanKind, name: string, source: SpanSource) {
  return { start, end, kind, name, source };
}

function chainProvider(spans: readonly ReturnType<typeof span>[]): SpanProvider {
  return { enclosingChain: () => ({ spans }) };
}

function spyProvider(onCall: () => void): SpanProvider {
  return {
    enclosingChain: () => {
      onCall();
      return { spans: [span(1, 5, "function", "f", "ast")] };
    },
  };
}

describe("selection-range note: grammar and placement", () => {
  it("puts one note above the section tick of a marked window", async () => {
    await withTempFile("guide.md", MARKDOWN, async ({ cwd, path }) => {
      const result = await reader()(cwd, { path: "guide.md", windows: [{ offset: 7, limit: 1 }] });
      const lines = result.text.split("\n");

      expect(lines[0]).toBe('◤ in section "Language" · span 5-13');
      expect(lines[1]).toBe("=== Lines 7-7 of 16 ===");
      expect(rowsOf(result.text)).toEqual(["Alpha."]);
      expect(ANCHOR_ROW.test(lines[0]!)).toBe(false);

      const served = (await withWorkspace(cwd, () => loadServed("test-session", path))).filter(
        (hash) => hash !== null,
      );
      expect(served).toHaveLength(1);
    });
  });

  it("strips Cc/Cf code points from note names and never splits an astral character", async () => {
    const provider = chainProvider([
      span(5, 13, "section", `a\u007f\u0085\u200bb${"😀".repeat(70)}`, "md"),
    ]);
    await withTempFile("guide.md", MARKDOWN, async ({ cwd }) => {
      const { text } = await reader({ spanProvider: provider })(cwd, {
        path: "guide.md",
        windows: [{ offset: 7, limit: 1 }],
      });
      const lines = noteLines(text);
      expect(lines).toHaveLength(1);
      const line = lines[0]!;
      expect(line).not.toContain("\u007f");
      expect(line).not.toContain("\u0085");
      expect(line).not.toContain("\u200b");
      expect([...line].filter((ch) => ch === "😀")).toHaveLength(58);
      expect(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(line),
      ).toBe(false);
    });
  });

  it("puts one note above the first row of an offset/limit page", async () => {
    await withTempFile("guide.md", MARKDOWN, async ({ cwd }) => {
      const { text } = await reader()(cwd, { path: "guide.md", offset: 7, limit: 1 });
      const lines = text.split("\n");

      expect(lines[0]).toBe('◤ in section "Language" · span 5-13');
      expect(ANCHOR_ROW.test(lines[1]!)).toBe(true);
      expect(rowsOf(text)).toEqual(["Alpha."]);
      expect(noteLines(text)).toHaveLength(1);
    });
  });

  it("says `starts in` when the window escapes the innermost span", async () => {
    const provider = chainProvider([
      span(10, 20, "method", "first", "ast"),
      span(1, 40, "class", "C", "ast"),
    ]);
    await withTempFile("big.md", FORTY, async ({ cwd }) => {
      const { text } = await reader({ spanProvider: provider })(cwd, {
        path: "big.md",
        offset: 18,
        limit: 10,
      });
      expect(noteLines(text)[0]).toBe("◤ starts in class C > method first · span 10-20");
    });
  });

  it("trims a four-level chain from the outer end and keeps the innermost", async () => {
    const provider = chainProvider([
      span(14, 15, "method", "inner", "ast"),
      span(12, 18, "class", "mid", "ast"),
      span(10, 20, "namespace", "outer", "ast"),
      span(1, 40, "module", "root", "ast"),
    ]);
    await withTempFile("big.md", FORTY, async ({ cwd }) => {
      const { text } = await reader({ spanProvider: provider })(cwd, {
        path: "big.md",
        offset: 14,
        limit: 1,
      });
      const note = noteLines(text)[0]!;
      expect(note).toBe("◤ in namespace outer > class mid > method inner · span 14-15");
      expect(note).not.toContain("root");
      expect(note.split(" > ")).toHaveLength(3);
    });
  });

  it("sanitizes brackets, newlines and control characters out of a name", async () => {
    const provider = chainProvider([span(1, 3, "method", "run[fast]\nnow\u0001", "ast")]);
    await withTempFile("big.md", FORTY, async ({ cwd }) => {
      const { text } = await reader({ spanProvider: provider })(cwd, {
        path: "big.md",
        offset: 2,
        limit: 1,
      });
      const note = noteLines(text)[0]!;
      expect(note).toBe("◤ in method runfast now · span 1-3");
      expect(note).not.toContain("\u0001");
      expect(note.match(/\[/g)).toBeNull();
    });
  });

  it("clamps a long name to 60 characters", async () => {
    const provider = chainProvider([span(1, 3, "function", "x".repeat(100), "ast")]);
    await withTempFile("big.md", FORTY, async ({ cwd }) => {
      const { text } = await reader({ spanProvider: provider })(cwd, {
        path: "big.md",
        offset: 2,
        limit: 1,
      });
      const note = noteLines(text)[0]!;
      expect(note).toContain("x".repeat(60));
      expect(note).not.toContain("x".repeat(61));
    });
  });

  it("keeps the innermost valid prefix when an outer level is invalid", async () => {
    const invalid = { start: 9, end: 4, kind: "class", name: "bad", source: "ast" };
    const provider = {
      enclosingChain: () => ({ spans: [span(10, 20, "method", "first", "ast"), invalid] }),
    } as unknown as SpanProvider;
    await withTempFile("big.md", FORTY, async ({ cwd }) => {
      const { text } = await reader({ spanProvider: provider })(cwd, {
        path: "big.md",
        offset: 12,
        limit: 1,
      });
      expect(noteLines(text)[0]).toBe("◤ in method first · span 10-20");
    });
  });
});

describe("selection-range note: silence", () => {
  it("never calls a provider for a whole-file read", async () => {
    let calls = 0;
    await withTempFile("guide.md", MARKDOWN, async ({ cwd }) => {
      const { text } = await reader({ spanProvider: spyProvider(() => (calls += 1)) })(cwd, {
        path: "guide.md",
      });
      expect(calls).toBe(0);
      expect(noteLines(text)).toEqual([]);
      expect(rowsOf(text)).toHaveLength(16);
    });
  });

  it("stays silent when the window equals its innermost span", async () => {
    const provider = chainProvider([span(5, 13, "section", "Language", "md")]);
    await withTempFile("guide.md", MARKDOWN, async ({ cwd }) => {
      const { text } = await reader({ spanProvider: provider })(cwd, {
        path: "guide.md",
        offset: 5,
        limit: 9,
      });
      expect(noteLines(text)).toEqual([]);
      expect(rowsOf(text)).toHaveLength(9);
    });
  });

  it("stays silent when nothing encloses the first line", async () => {
    const provider = chainProvider([span(10, 20, "method", "first", "ast")]);
    await withTempFile("big.md", FORTY, async ({ cwd }) => {
      const { text } = await reader({ spanProvider: provider })(cwd, {
        path: "big.md",
        offset: 2,
        limit: 1,
      });
      expect(noteLines(text)).toEqual([]);
    });
  });

  it("never calls a provider for a data path", async () => {
    let calls = 0;
    await withTempFile("rows.csv", "a,b\n1,2\n", async ({ cwd }) => {
      const { text } = await reader({ spanProvider: spyProvider(() => (calls += 1)) })(cwd, {
        path: "rows.csv",
        windows: [{ offset: 1, limit: 1 }],
      });
      expect(calls).toBe(0);
      expect(noteLines(text)).toEqual([]);
    });
  });

  it("never calls a provider for a path with no registered provider", async () => {
    let calls = 0;
    await withTempFile("blob.xyz", "a\nb\nc\n", async ({ cwd }) => {
      const { text } = await reader({ spanProvider: spyProvider(() => (calls += 1)) })(cwd, {
        path: "blob.xyz",
        windows: [{ offset: 2, limit: 1 }],
      });
      expect(calls).toBe(0);
      expect(noteLines(text)).toEqual([]);
    });
  });

  it("treats an ordinary decline as silence with no fault report", async () => {
    const onFault = vi.fn();
    const provider: SpanProvider = { enclosingChain: () => ({ refusal: "boundary_crossing" }) };
    await withTempFile("guide.md", MARKDOWN, async ({ cwd }) => {
      const { text } = await reader({ spanProvider: provider, onProviderFault: onFault })(cwd, {
        path: "guide.md",
        windows: [{ offset: 7, limit: 1 }],
      });
      expect(noteLines(text)).toEqual([]);
      expect(onFault).not.toHaveBeenCalled();
    });
  });

  it("turns the note off whole when the setting is false", async () => {
    await withTempFile("guide.md", MARKDOWN, async ({ cwd }) => {
      const noted = await reader()(cwd, { path: "guide.md", offset: 7, limit: 1 });
      process.env.DSH_BETTER_EDIT_SELECTION_RANGE = "false";
      _resetConfigCache();
      const bare = await reader()(cwd, { path: "guide.md", offset: 7, limit: 1 });

      expect(noteLines(noted.text)).toHaveLength(1);
      expect(noteLines(bare.text)).toEqual([]);
      expect(rowsOf(bare.text)).toEqual(rowsOf(noted.text));
      expect(bare.text).toBe(noted.text.split("\n").slice(1).join("\n"));
      const notedCard = noted.presentation as Record<string, unknown>;
      const bareCard = bare.presentation as Record<string, unknown>;
      expect(bareCard.lines).toEqual(notedCard.lines);
      expect("note" in bareCard).toBe(false);
      expect(notedCard.note).toBe('◤ in section "Language" · span 5-13');
    });
  });

  it("keeps served rows and the read card byte-identical when no note is due", async () => {
    await withTempFile("guide.md", MARKDOWN, async ({ cwd }) => {
      const enabled = await reader()(cwd, { path: "guide.md" });
      process.env.DSH_BETTER_EDIT_SELECTION_RANGE = "false";
      _resetConfigCache();
      const disabled = await reader()(cwd, { path: "guide.md" });

      expect(disabled.text).toBe(enabled.text);
      expect(disabled.presentation).toEqual(enabled.presentation);
    });
  });

  it("never carries a note in verbatim mode", async () => {
    await withTempFile("guide.md", MARKDOWN, async ({ cwd }) => {
      const { text } = await reader()(cwd, {
        path: "guide.md",
        mode: "verbatim",
        windows: [{ offset: 7, limit: 1 }],
      });
      expect(noteLines(text)).toEqual([]);
      expect(text).not.toContain("│");
      expect(text.split("\n")).toContain("Alpha.");
    });
  });
});

describe("selection-range note: multi-window keying", () => {
  it("puts one note above each section tick", async () => {
    await withTempFile("guide.md", MARKDOWN, async ({ cwd }) => {
      const { text } = await reader()(cwd, {
        path: "guide.md",
        windows: [
          { offset: 7, limit: 1 },
          { offset: 15, limit: 1 },
        ],
      });
      expect(sectionTicks(text)).toHaveLength(2);
      expect(noteLines(text)).toEqual([
        '◤ in section "Language" · span 5-13',
        '◤ in section "Next" · span 14-16',
      ]);
    });
  });

  it("renders one note when two windows sit in one chain", async () => {
    await withTempFile("guide.md", MARKDOWN, async ({ cwd }) => {
      const { text } = await reader()(cwd, {
        path: "guide.md",
        windows: [
          { offset: 7, limit: 1 },
          { offset: 9, limit: 1 },
        ],
      });
      expect(sectionTicks(text)).toHaveLength(2);
      expect(noteLines(text)).toHaveLength(1);
      expect(noteLines(text)[0]).toContain('section "Language"');
      expect(rowsOf(text)).toEqual(["Alpha.", ""]);
    });
  });

  it("leaves an unenclosed window's section bare", async () => {
    const provider: SpanProvider = {
      enclosingChain: (_file, window) => {
        const offset = "offset" in window ? window.offset : 0;
        if (offset === 3) return { refusal: "boundary_crossing" };
        return {
          spans: [
            offset <= 2
              ? span(1, 2, "function", "first", "ast")
              : span(4, 5, "function", "second", "ast"),
          ],
        };
      },
    };
    await withTempFile("app.md", FIVE, async ({ cwd }) => {
      const { text } = await reader({ spanProvider: provider })(cwd, {
        path: "app.md",
        windows: [
          { offset: 1, limit: 1 },
          { offset: 3, limit: 1 },
          { offset: 5, limit: 1 },
        ],
      });
      expect(sectionTicks(text)).toHaveLength(3);
      expect(noteLines(text)).toEqual([
        "◤ in function first · span 1-2",
        "◤ in function second · span 4-5",
      ]);
      expect(rowsOf(text)).toEqual(["a", "c", "e"]);
    });
  });
});

describe("selection-range note: faults are silent, reported once, and never break the read", () => {
  it("keeps the read complete and reports one fault when the provider throws", async () => {
    const onFault = vi.fn();
    const provider: SpanProvider = {
      enclosingChain() {
        throw new Error("boom");
      },
    };
    await withTempFile("guide.md", MARKDOWN, async ({ cwd }) => {
      const read = reader({ spanProvider: provider, onProviderFault: onFault });
      const first = await read(cwd, { path: "guide.md", windows: [{ offset: 7, limit: 1 }] });
      const second = await read(cwd, { path: "guide.md", windows: [{ offset: 7, limit: 1 }] });

      expect(rowsOf(first.text)).toEqual(["Alpha."]);
      expect(noteLines(first.text)).toEqual([]);
      expect(onFault).toHaveBeenCalledTimes(1);
      expect(String(onFault.mock.calls[0]![0])).toContain("provider_error");
      expect(noteLines(second.text)).toEqual([]);
    });
  });

  it("reports one fault for an invalid chain", async () => {
    const onFault = vi.fn();
    const provider = {
      enclosingChain: () => ({ spans: [span(1, 3, "function", "", "ast")] }),
    } as unknown as SpanProvider;
    await withTempFile("guide.md", MARKDOWN, async ({ cwd }) => {
      const read = reader({ spanProvider: provider, onProviderFault: onFault });
      await read(cwd, { path: "guide.md", windows: [{ offset: 7, limit: 1 }] });
      await read(cwd, { path: "guide.md", windows: [{ offset: 7, limit: 1 }] });
      expect(onFault).toHaveBeenCalledTimes(1);
      expect(String(onFault.mock.calls[0]![0])).toContain("invalid_answer");
    });
  });

  it("treats a hanging provider as a failure without holding the read", async () => {
    const note = await selectionRangeNote({
      file: "app.md",
      windows: [{ offset: 2, limit: 1 }],
      totalLines: 5,
      provider: { enclosingChain: () => new Promise<EnclosingChain>(() => {}) },
      enabled: true,
      timeoutMs: 5,
    });
    expect(note).toEqual({
      clauses: [undefined],
      failure: { source: "md", reason: "provider_error" },
    });
  });
});

describe("selection-range note: line-scan providers", () => {
  it("names the deepest Markdown heading section", async () => {
    await withTempFile("guide.md", MARKDOWN, async ({ cwd }) => {
      const { text } = await reader()(cwd, { path: "guide.md", offset: 12, limit: 1 });
      expect(noteLines(text)[0]).toBe('◤ in section "Nested" · span 10-13');
    });
  });

  it("declines a Markdown file with a Setext heading", async () => {
    await withTempFile("setext.md", "Title\n=====\n\nbody\nmore\n", async ({ cwd }) => {
      const { text } = await reader()(cwd, { path: "setext.md", offset: 4, limit: 1 });
      expect(noteLines(text)).toEqual([]);
    });
  });

  it("keeps the tolerant scan for unclosed leading frontmatter", async () => {
    await withTempFile("unclosed.md", "---\n# Real\ntail\n", async ({ cwd }) => {
      const { text } = await reader()(cwd, { path: "unclosed.md", offset: 2, limit: 1 });
      expect(noteLines(text)[0]).toBe('◤ in section "Real" · span 2-3');
    });
  });

  it("names a paragraph's extent without inventing a name", async () => {
    await withTempFile("note.txt", "one\ntwo\n\nthree\nfour\n", async ({ cwd }) => {
      const oneLine = await reader()(cwd, { path: "note.txt", offset: 1, limit: 1 });
      expect(noteLines(oneLine.text)[0]).toBe("◤ in paragraph · span 1-2");

      const wholeSpan = await reader()(cwd, { path: "note.txt", offset: 1, limit: 2 });
      expect(noteLines(wholeSpan.text)).toEqual([]);
    });
  });

  it("keeps a file with no blank line exact", async () => {
    await withTempFile("flat.txt", "one\ntwo\nthree\n", async ({ cwd }) => {
      const { text } = await reader()(cwd, { path: "flat.txt", offset: 2, limit: 1 });
      expect(noteLines(text)).toEqual([]);
    });
  });
});
