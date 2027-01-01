/**
 * Paragraph resolved-text reuse tests (#433 item 5): a supplied context must match raw-file
 * semantics, skip the provider's own read on the read path, and keep extension refusals intact.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { localIO } from "../../src/fs-bridge.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import { readAndServe } from "../../src/read-and-serve.js";
import { createParagraphSpanProvider } from "../../src/selection-note/paragraph-provider.js";
import type {
  OffsetWindow,
  ResolvedTextContext,
  SpanProvider,
  SpanSource,
} from "../../src/selection-note/provider-contract.js";
import { createReadSpanProvider } from "../../src/selection-note/read-provider.js";
import { selectionRangeNote } from "../../src/selection-note/selection-range-note.js";
import type { SpanKind } from "../../src/selection-note/span-kind.js";
import { decodeTextPassCounts } from "../../src/text-decode.js";
import { withTempFile } from "../support/fixtures.js";

beforeAll(async () => {
  await initHasher();
});

const BOM_CRLF_RAW = "\uFEFFone\r\ntwo\r\n\r\nthree\r\nfour\r\n";
const DATA_EXTENSIONS = [".log", ".csv", ".tsv", ".jsonl", ".ndjson"] as const;

function span(start: number, end: number, kind: SpanKind, name: string, source: SpanSource) {
  return { start, end, kind, name, source };
}

function paragraphSpan(start: number, end: number) {
  return {
    spans: [span(start, end, "paragraph", `lines ${start}-${end}`, "text")],
  };
}

function refusingProvider(): SpanProvider {
  return {
    enclosingChain: () => {
      throw new Error("provider must not be called");
    },
  };
}

describe("paragraph provider resolved-text reuse (#433 item 5)", () => {
  it("matches raw-file BOM/CRLF outcomes with and without resolved text", async () => {
    const raw = BOM_CRLF_RAW;
    const normalized = decodeTextPassCounts(raw).normalized;
    expect(normalized).toBe("one\ntwo\n\nthree\nfour\n");

    const rawProvider = createParagraphSpanProvider({ readTextFile: async () => raw });
    const reread = vi.fn(async () => {
      throw new Error("resolved text must not be re-read");
    });
    const contextProvider = createParagraphSpanProvider({ readTextFile: reread });
    const windows: OffsetWindow[] = [
      { offset: 1, limit: 1 },
      { offset: 2, limit: 1 },
      { offset: 1, limit: 2 },
      { offset: 4, limit: 1 },
      { offset: 5, limit: 1 },
      { offset: 9, limit: 1 },
    ];
    for (const window of windows) {
      const withoutContext = await rawProvider.enclosingChain("note.txt", window);
      const withContext = await contextProvider.enclosingChain("note.txt", window, {
        resolvedText: normalized,
      });
      expect(withContext, JSON.stringify(window)).toEqual(withoutContext);
    }
    expect(
      await contextProvider.enclosingChain(
        "note.txt",
        { offset: 1, limit: 1 },
        {
          resolvedText: normalized,
        },
      ),
    ).toEqual(paragraphSpan(1, 2));
    expect(
      await contextProvider.enclosingChain(
        "note.txt",
        { offset: 4, limit: 1 },
        {
          resolvedText: normalized,
        },
      ),
    ).toEqual(paragraphSpan(4, 5));
    expect(reread).not.toHaveBeenCalled();
  });

  it("matches raw-file outcomes for lone CR, leading blanks, and no-blank files", async () => {
    const raws = [
      "alpha\rbeta\r\r\ngamma\r",
      "\uFEFF\r\n\r\nbody\r\n",
      "flat\nno\nblank\n",
      "one\ntwo\n\nthree\nfour\n",
    ];
    const windows: OffsetWindow[] = [
      { offset: 1, limit: 1 },
      { offset: 1, limit: 2 },
      { offset: 3, limit: 1 },
      { offset: 4, limit: 1 },
    ];
    for (const raw of raws) {
      const normalized = decodeTextPassCounts(raw).normalized;
      const rawProvider = createParagraphSpanProvider({ readTextFile: async () => raw });
      const contextProvider = createParagraphSpanProvider({
        readTextFile: async () => {
          throw new Error("resolved text must not be re-read");
        },
      });
      for (const window of windows) {
        const withoutContext = await rawProvider.enclosingChain("note.txt", window);
        const withContext = await contextProvider.enclosingChain("note.txt", window, {
          resolvedText: normalized,
        });
        expect(withContext, `${JSON.stringify(raw)} ${JSON.stringify(window)}`).toEqual(
          withoutContext,
        );
      }
    }
  });

  it("falls back to the provider read when no context or resolved text is supplied", async () => {
    const readTextFile = vi.fn(async () => "one\ntwo\n\nthree\nfour\n");
    const provider = createParagraphSpanProvider({ readTextFile });
    expect(await provider.enclosingChain("note.txt", { offset: 1, limit: 1 })).toEqual(
      paragraphSpan(1, 2),
    );
    expect(await provider.enclosingChain("note.txt", { offset: 1, limit: 1 }, {})).toEqual(
      paragraphSpan(1, 2),
    );
    expect(readTextFile).toHaveBeenCalledTimes(2);

    const dying = createParagraphSpanProvider({ readTextFile: async () => undefined });
    expect(await dying.enclosingChain("note.txt", { offset: 1, limit: 1 })).toEqual({
      refusal: "provider_declined",
    });
    expect(
      await dying.enclosingChain(
        "note.txt",
        { offset: 1, limit: 1 },
        {
          resolvedText: "one\ntwo\n\nthree\n",
        },
      ),
    ).toEqual(paragraphSpan(1, 2));
  });

  it("hands resolved text through the selection-range note seam only when present", async () => {
    const contexts: Array<ResolvedTextContext | undefined> = [];
    const provider: SpanProvider = {
      enclosingChain: (_file, _window, context) => {
        contexts.push(context);
        return paragraphSpan(1, 2);
      },
    };
    const resolvedText = "one\ntwo\n\nthree\nfour\n";
    const withContext = await selectionRangeNote({
      file: "note.txt",
      windows: [{ offset: 1, limit: 1 }],
      totalLines: 5,
      provider,
      enabled: true,
      resolvedText,
    });
    expect(withContext.clauses).toEqual(["◤ in paragraph · span 1-2"]);
    expect(contexts).toEqual([{ resolvedText }]);

    contexts.length = 0;
    const withoutContext = await selectionRangeNote({
      file: "note.txt",
      windows: [{ offset: 1, limit: 1 }],
      totalLines: 5,
      provider,
      enabled: true,
    });
    expect(withoutContext.clauses).toEqual(["◤ in paragraph · span 1-2"]);
    expect(contexts).toEqual([undefined]);
  });

  it("passes normalized text through the read path without a provider re-read", async () => {
    await withTempFile("note.txt", BOM_CRLF_RAW, async ({ cwd }) => {
      const readTextFile = vi.fn(async () => {
        throw new Error("provider must reuse the normalized text");
      });
      const provider = createReadSpanProvider({ readTextFile });
      const result = await readAndServe(localIO(), "note.txt", cwd, {
        sessionKey: "paragraph-reuse-433",
        offset: 1,
        limit: 1,
        note: { provider, enabled: true },
      });
      expect(result.note).toBe("◤ in paragraph · span 1-2");
      expect(result.text.split("\n")[0]).toBe("◤ in paragraph · span 1-2");
      expect(result.shown.map((row) => row.text)).toEqual(["one"]);
      expect(readTextFile).not.toHaveBeenCalled();
    });
  });

  it("forwards the context through the composed read provider for plain-text paths", async () => {
    const readTextFile = vi.fn(async () => {
      throw new Error("composed provider must reuse the normalized text");
    });
    const provider = createReadSpanProvider({ readTextFile });
    const context: ResolvedTextContext = { resolvedText: "one\ntwo\n\nthree\nfour\n" };
    for (const file of ["note.txt", "note.text", "NOTE.TXT"]) {
      expect(await provider.enclosingChain(file, { offset: 1, limit: 1 }, context), file).toEqual(
        paragraphSpan(1, 2),
      );
    }
    expect(readTextFile).not.toHaveBeenCalled();
  });

  it("keeps data-extension refusals and provider declines unchanged", async () => {
    const context: ResolvedTextContext = { resolvedText: "a\n\nb\n" };
    for (const extension of DATA_EXTENSIONS) {
      const file = `data${extension}`;
      const paragraph = createParagraphSpanProvider({
        readTextFile: async () => "a\n\nb\n",
      });
      expect(await paragraph.enclosingChain(file, { offset: 1, limit: 1 }, context), file).toEqual({
        refusal: "no_provider",
      });
      const composed = createReadSpanProvider({ readTextFile: async () => "a\n\nb\n" });
      expect(await composed.enclosingChain(file, { offset: 1, limit: 1 }, context), file).toEqual({
        refusal: "no_provider",
      });
      expect(
        await paragraph.enclosingChain(file, { around_anchor: "AAAA", radius: 1 }, context),
        file,
      ).toEqual({ refusal: "provider_declined" });
    }

    const plain = createParagraphSpanProvider({ readTextFile: async () => undefined });
    expect(await plain.enclosingChain("note.txt", { offset: 1, limit: 1 })).toEqual({
      refusal: "provider_declined",
    });
    expect(
      await plain.enclosingChain("note.txt", { around_anchor: "AAAA", radius: 1 }, context),
    ).toEqual({ refusal: "provider_declined" });
    expect(await plain.enclosingChain("note.text", { offset: 1, limit: 1 }, context)).toEqual(
      paragraphSpan(1, 1),
    );
  });

  it("keeps data-extension reads silent without calling the provider", async () => {
    const provider = refusingProvider();
    for (const extension of DATA_EXTENSIONS) {
      const note = await selectionRangeNote({
        file: `data${extension}`,
        windows: [{ offset: 1, limit: 1 }],
        totalLines: 5,
        provider,
        enabled: true,
        resolvedText: "a\nb\nc\nd\ne\n",
      });
      expect(note.clauses, extension).toEqual([undefined]);
    }
    await withTempFile("data.csv", "a\nb\n\nc\n", async ({ cwd }) => {
      const readTextFile = vi.fn(async () => {
        throw new Error("data files must never reach a text provider");
      });
      const composed = createReadSpanProvider({ readTextFile });
      const result = await readAndServe(localIO(), "data.csv", cwd, {
        sessionKey: "paragraph-reuse-data",
        offset: 1,
        limit: 1,
        note: { provider: composed, enabled: true },
      });
      expect(result.note).toBeUndefined();
      expect(readTextFile).not.toHaveBeenCalled();
    });
  });
});
