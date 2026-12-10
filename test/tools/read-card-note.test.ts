import { beforeAll, describe, expect, it } from "vitest";

import { localIO } from "../../src/fs-bridge.js";
import { buildReadTool } from "../../src/tool-read.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import type { SpanProvider } from "../../src/selection-note/provider-contract.js";
import { makeExec, withTempFile } from "../support/fixtures.js";

beforeAll(async () => {
  await initHasher();
});

const MARKDOWN = `# Guide

Intro.

## Language

Alpha.
Beta.

## Next

Delta.
`;

type ReadValue = { text: string; presentation: Record<string, unknown> };

function reader(provider: SpanProvider) {
  const tool = buildReadTool(localIO(), { spanProvider: provider }) as unknown as {
    execute(args: unknown, exec: unknown): Promise<ReadValue>;
  };
  return (cwd: string, args: Record<string, unknown>) =>
    tool.execute(args, makeExec(cwd)(args) as never);
}

function chainProvider(): SpanProvider {
  return {
    enclosingChain: () => ({
      spans: [{ start: 5, end: 9, kind: "section", name: "Language", source: "md" }],
    }),
  };
}

function outlineProvider(): SpanProvider {
  return {
    enclosingChain: () => null,
    outline: async () => [
      { name: "Language", kind: "section" as const, line: 5 },
      { name: "Next", kind: "section" as const, line: 10 },
    ],
  } as unknown as SpanProvider;
}

describe("read card: the note is chrome above the rows", () => {
  it("carries the served note without adding a numbered row", async () => {
    await withTempFile("guide.md", MARKDOWN, async ({ cwd }) => {
      const { presentation } = await reader(chainProvider())(cwd, {
        path: "guide.md",
        offset: 7,
        limit: 1,
      });
      expect(presentation.note).toBe('◤ in section "Language" · span 5-9');
      expect(presentation.lines).toEqual([{ number: 7, text: "Alpha." }]);
      expect((presentation.lines as unknown[]).length).toBe(1);
    });
  });

  it("carries the outline banner as the note", async () => {
    await withTempFile("guide.md", MARKDOWN, async ({ cwd }) => {
      const { presentation } = await reader(outlineProvider())(cwd, {
        path: "guide.md",
        mode: "outline",
      });
      expect(presentation.note).toBe(
        "◤ outline · guide.md · 2 symbols in 12 lines · 1 folded regions",
      );
      expect(presentation.lines).toHaveLength(2);
      expect((presentation.lines as { number: number }[]).map((line) => line.number)).toEqual([
        5, 10,
      ]);
    });
  });

  it("omits the note key entirely when no note is due", async () => {
    await withTempFile("guide.md", MARKDOWN, async ({ cwd }) => {
      const { presentation } = await reader(chainProvider())(cwd, { path: "guide.md" });
      expect("note" in presentation).toBe(false);
      expect(presentation.lines).toHaveLength(12);
    });
  });
});
