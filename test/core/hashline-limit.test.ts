import { describe, expect, it, vi } from "vitest";
import {
  lineHashesPure,
  lineHashes,
  HASH_SPACE,
  USABLE_HASH_SPACE,
  MAX_HASH_LINES,
  SERVED_MAX_LINES,
} from "../../src/hashline/index.js";
import { findFreeSlot, markSlot, occupancyFrom } from "../../src/hashline/anchor-space.js";
import {
  AnchorSpaceExhaustedError,
  isAnchorSpaceExhaustion,
  isPromotableAnchorSpaceExhaustion,
} from "../../src/hashline/hash-assign.js";
import { eLargeFileMsg } from "../../src/constants.js";
import { formatError } from "../../src/domain-errors.js";
import { readAndServe } from "../../src/read-and-serve.js";
import { localIO } from "../../src/fs-bridge.js";
import { loadHashStore, type InternalHashStore } from "../../src/hash-store.js";
import { sessionKeyFor } from "../../src/workspace-context.js";
import { useTestHome, withTempFile, setupReadTest } from "../support/fixtures.js";

const home = useTestHome();

describe("hashline limits", () => {
  it("derives the hash space from the alphabet and hash length", () => {
    expect(HASH_SPACE).toBe(62 ** 4);
    expect(USABLE_HASH_SPACE).toBe(62 ** 4 - 10 ** 4);
    expect(MAX_HASH_LINES).toBe(USABLE_HASH_SPACE);
    expect(SERVED_MAX_LINES).toBe(200_000);
    expect(MAX_HASH_LINES).toBeLessThan(HASH_SPACE);
  });

  it("classifies allocator exhaustion as E_LARGE_FILE over the usable space", () => {
    const error = new AnchorSpaceExhaustedError(1_000, 2_000);
    expect(error.code).toBe("E_LARGE_FILE");
    expect(error.payload).toEqual({ limitKind: "hash-space", limit: MAX_HASH_LINES });
    expect(MAX_HASH_LINES).toBe(USABLE_HASH_SPACE);
    expect(String(error)).toContain(`${MAX_HASH_LINES}`);
    expect(String(error)).toContain("4-char hashline anchors");
  });

  it("hashes exactly SERVED_MAX_LINES lines with unique anchors", () => {
    const content = Array.from({ length: SERVED_MAX_LINES }, (_, i) => `line ${i}`).join("\n");
    const hashes = lineHashesPure(content);
    expect(hashes).toHaveLength(SERVED_MAX_LINES);
    expect(new Set(hashes).size).toBe(SERVED_MAX_LINES);
  }, 300_000);

  it("exhausts a synthetic anchor space once every slot is used", () => {
    const space = 12;
    const stride = 5;
    const bits = occupancyFrom(space, []);
    const picked: number[] = [];
    let slot = findFreeSlot(space, stride, bits, 0);
    while (slot !== undefined) {
      markSlot(bits, slot);
      picked.push(slot);
      slot = findFreeSlot(space, stride, bits, slot + 1);
    }
    expect(picked).toHaveLength(space);
    expect(new Set(picked).size).toBe(space);
    expect(findFreeSlot(space, stride, bits, 0)).toBeUndefined();
  });

  it("preserves unique hashes at the boundary through the store path", async () => {
    const content = Array.from({ length: SERVED_MAX_LINES }, (_, i) => `x${i}`).join("\n");
    const hashes = await lineHashes(content, home.testPath);
    expect(hashes).toHaveLength(SERVED_MAX_LINES);
    expect(new Set(hashes).size).toBe(SERVED_MAX_LINES);
  }, 300_000);
});

describe("anchor-space-exhaustion predicates (exhaustion vs. promotion)", () => {
  const TYPED = new AnchorSpaceExhaustedError(2, 3);
  const PROBE = new Error(
    `Anchor space exhausted — probing failed over ${HASH_SPACE} slots (reserved full).`,
  );
  const HASH_SPACE_HEADLINE = new Error(
    `[TO MODEL] [E_LARGE_FILE] Cannot allocate a unique hash anchor: the file exceeds the ${HASH_SPACE}-line limit`,
  );
  const LINE_CAP = new Error(eLargeFileMsg("huge.ts", SERVED_MAX_LINES + 1, SERVED_MAX_LINES));

  it.each([
    ["the typed error", TYPED, true, true],
    ["the probe-exhaustion wording", PROBE, true, true],
    ["the hash-space headline", HASH_SPACE_HEADLINE, true, false],
    ["the line-cap refusal", LINE_CAP, false, false],
  ])("classifies %s", (_label, e, exhaustion: boolean, promotable: boolean) => {
    expect(isAnchorSpaceExhaustion(e)).toBe(exhaustion);
    expect(isPromotableAnchorSpaceExhaustion(e)).toBe(promotable);
  });

  it("declines an unrelated failure and a non-Error on both questions", () => {
    for (const predicate of [isAnchorSpaceExhaustion, isPromotableAnchorSpaceExhaustion]) {
      expect(predicate(new Error("ENOENT: no such file or directory"))).toBe(false);
      expect(predicate("probing failed over")).toBe(false);
      expect(predicate(undefined)).toBe(false);
    }
  });
});

describe("read tool line cap", () => {
  it("rejects oversized files with E_LARGE_FILE before hashing", async () => {
    const content = Array.from({ length: SERVED_MAX_LINES + 1 }, () => "x").join("\n");
    await withTempFile("huge.ts", content, async ({ cwd }) => {
      const { readTool, ctx } = setupReadTest(cwd);
      const message = await readTool
        .execute("r1", { path: "huge.ts" }, undefined, undefined, ctx)
        .then(
          () => expect.unreachable("an oversized read must refuse"),
          (error: unknown) => String((error as Error).message),
        );
      expect(message).toContain("[E_LARGE_FILE]");
      expect(message).toContain("huge.ts has 200001 lines, exceeding the 200000-line read limit");
      expect(message).toContain("A served read holds one anchor per line");
      expect(message).not.toContain("write");
      expect(message).not.toContain("split");
      expect(message).not.toContain("Cannot allocate a unique hash anchor");
    });
  });

  it("reads a file at the limit without hashing errors", async () => {
    const content = Array.from({ length: SERVED_MAX_LINES }, (_, i) => `x${i}`).join("\n");
    await withTempFile("big.ts", content, async ({ cwd }) => {
      const { readTool, ctx } = setupReadTest(cwd);
      const result = await readTool.execute("r1", { path: "big.ts" }, undefined, undefined, ctx);
      const text = result.content?.[0]?.text ?? "";
      expect(text).toContain("│x0");
      expect(text).toContain("[Showing lines 1-");
    });
  }, 300_000);

  it("clears no hazard state on the uncurable line-cap refusal", async () => {
    const content = Array.from({ length: SERVED_MAX_LINES + 1 }, () => "x").join("\n");
    await withTempFile("huge.txt", content, async ({ cwd, path }) => {
      const sessionKey = sessionKeyFor("arch-t8-line-cap-no-clear");
      const store = (await loadHashStore()) as InternalHashStore;
      store.clearRetiredAnchors(sessionKey, path);
      store.upsertRetiredAnchors(
        sessionKey,
        path,
        JSON.stringify([{ hash: "ZZZZ", deathPos: null }]),
      );
      store.clearCards(sessionKey, path);
      store.upsertCards(sessionKey, path, JSON.stringify([7]));
      const clearRetired = vi.spyOn(store, "clearRetiredAnchors");
      const clearCards = vi.spyOn(store, "clearCards");

      const refused = await readAndServe(localIO(), "huge.txt", cwd, { sessionKey }).then(
        () => {
          throw new Error("the oversized read must refuse");
        },
        (e: unknown) => e,
      );
      expect(String(refused)).toContain("E_LARGE_FILE");
      expect(isPromotableAnchorSpaceExhaustion(refused)).toBe(false);

      expect(clearRetired).not.toHaveBeenCalled();
      expect(clearCards).not.toHaveBeenCalled();
      expect(store.getRetiredEntries(sessionKey, path).map((entry) => entry.hash)).toEqual([
        "ZZZZ",
      ]);
      expect([...store.getCards(sessionKey, path)]).toEqual([7]);
      clearRetired.mockRestore();
      clearCards.mockRestore();
    });
  }, 300_000);
});

describe("E_LARGE_FILE names the tool whose cap refused", () => {
  it("keeps the edit remedy on the edit path", () => {
    const message = formatError("E_LARGE_FILE", {
      path: "huge.ts",
      lineCount: SERVED_MAX_LINES + 1,
      limit: SERVED_MAX_LINES,
      limitKind: "lines",
      context: "edit",
    });
    expect(message).toContain("200000-line edit limit");
    expect(message).toContain("use write or a non-line-based approach");
    expect(message).not.toContain("A served read holds one anchor per line");
  });

  it("names no arm and no remedy when no context is threaded", () => {
    const message = eLargeFileMsg("huge.ts", SERVED_MAX_LINES + 1, SERVED_MAX_LINES);
    expect(message).toContain("200000-line limit for hash-anchored rows");
    expect(message).not.toContain("read limit");
    expect(message).not.toContain("edit limit");
    expect(message).not.toContain("write");
    expect(message).not.toContain("split");
    expect(message).not.toContain("non-line-based");
  });

  it("ends the hash-space sentence at the anchor width and carries no remedy", () => {
    const message = formatError("E_LARGE_FILE", {
      limitKind: "hash-space",
      limit: MAX_HASH_LINES,
      context: "read",
    });
    expect(message).toContain("Cannot allocate a unique hash anchor");
    expect(message).toContain(`${MAX_HASH_LINES}-line limit for 4-char hashline anchors.`);
    expect(message.endsWith("anchors.")).toBe(true);
    expect(message).not.toContain("write");
    expect(message).not.toContain("read limit");
  });
});

describe("E_LARGE_FILE arms never inherit another arm's remedy", () => {
  const lineCap = (context?: "read" | "edit") =>
    formatError("E_LARGE_FILE", {
      path: "huge.ts",
      lineCount: SERVED_MAX_LINES + 1,
      limit: SERVED_MAX_LINES,
      limitKind: "lines",
      context,
    });

  it("pins read/edit/neutral arms side by side", () => {
    const read = lineCap("read");
    const edit = lineCap("edit");
    const neutral = lineCap();

    expect(read).toContain("read limit");
    expect(read).toContain("A served read holds one anchor per line");
    expect(read).not.toContain("write");
    expect(read).not.toContain("split");

    expect(edit).toContain("edit limit");
    expect(edit).toContain("use write or a non-line-based approach");
    expect(edit).not.toContain("A served read holds one anchor per line");

    expect(neutral).toContain("limit for hash-anchored rows");
    expect(neutral).not.toContain("read limit");
    expect(neutral).not.toContain("edit limit");
    expect(neutral).not.toContain("write");
  });
});
