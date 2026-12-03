import { readFile } from "node:fs/promises";

import { beforeAll, describe, expect, it } from "vitest";

import { extractHash, getText, setupIntegrationTest, withTempFile } from "../support/fixtures.js";
import { seededHashes } from "../support/anchors.js";
import { applyEdit, canon, lineHashesPure, resEdit } from "../../src/hashline/index.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import {
  ANCHOR_PREFIX_REMEDY,
  BARE_SERVED_TOKEN_REMEDY,
  buildBareServedAnchorHint,
  findBareServedAnchorTokens,
} from "../../src/hashline/served-guard.js";

/**
 * Bare served-anchor tier (#182 bare-token repro, #264).
 *
 * A replacement line that IS a served anchor for this session and file used to
 * apply silently. The tier below warns on the model-visible channel instead:
 * evidence-gated (served-ness, never shape alone), applied-only, one counted
 * hint per call, and `mode: "literal"` still writes through.
 */

beforeAll(async () => {
  await initHasher();
});

const file = "alpha\nbeta\ngamma\ndelta";

describe("findBareServedAnchorTokens — evidence-gated, shape alone never reports", () => {
  it("reports a bare line exactly equal to a served anchor", () => {
    const hashes = lineHashesPure(file);
    const hits = findBareServedAnchorTokens([hashes[1]!, "plain"], hashes, 1);
    expect(hits).toEqual([{ k: 1, line: 1, anchor: hashes[1], servedLine: 2 }]);
  });

  it("shifts the reported line with start, keeps the first served position", () => {
    const hashes = lineHashesPure(file);
    const served = [null, hashes[1], hashes[1], null];
    const hits = findBareServedAnchorTokens(["plain", hashes[1]!], served, 10);
    expect(hits).toEqual([{ k: 2, line: 11, anchor: hashes[1], servedLine: 2 }]);
  });

  it("stays silent on bare tokens never served — the repeated-content case", () => {
    const hashes = lineHashesPure(file);
    expect(findBareServedAnchorTokens(["beta", "beta-changed"], hashes, 1)).toEqual([]);
    expect(findBareServedAnchorTokens(["ZZZZ"], hashes, 1)).toEqual([]);
  });

  it("ignores non-shape lines and HASH│ rows (other tiers own those)", () => {
    const hashes = lineHashesPure(file);
    const served = [hashes[0], hashes[1], hashes[2], hashes[3]];
    expect(
      findBareServedAnchorTokens([`${hashes[1]}│beta`, "toolongtoken", ""], served, 1),
    ).toEqual([]);
  });

  it("strips one leading diff marker and trims whitespace", () => {
    const hashes = lineHashesPure(file);
    expect(findBareServedAnchorTokens([`+${hashes[2]}`], hashes, 1).map((hit) => hit.k)).toEqual([
      1,
    ]);
    expect(findBareServedAnchorTokens([`  ${hashes[0]}  `], hashes, 1).map((hit) => hit.k)).toEqual(
      [1],
    );
  });

  it("stays silent without served evidence", () => {
    expect(findBareServedAnchorTokens(["abcd"], [], 1)).toEqual([]);
    expect(findBareServedAnchorTokens(["abcd"], [null, null], 1)).toEqual([]);
  });
});

describe("applyEdit — the bare-token repro warns and applies, never refuses", () => {
  it("applies a bare served token with the count as data, no rendered hint", () => {
    const hashes = lineHashesPure(file);
    const result = applyEdit(
      file,
      resEdit({ anchor_from: hashes[1]!, anchor_to: hashes[1]!, replace_with: hashes[1]! }),
      undefined,
      hashes,
      undefined,
      hashes,
    );
    expect(result.content).toBe(`alpha\n${hashes[1]}\ngamma\ndelta`);
    expect(result.bareServedCount).toBe(1);
    expect(result.neverServedCount).toBeUndefined();
    expect(result.warnings ?? []).toEqual([]);
  });

  it("writes through under mode literal with the count still recorded", () => {
    const hashes = lineHashesPure(file);
    const result = applyEdit(
      file,
      resEdit({ anchor_from: hashes[0]!, anchor_to: hashes[0]!, replace_with: hashes[2]! }),
      undefined,
      hashes,
      undefined,
      hashes,
      undefined,
      undefined,
      "literal",
    );
    expect(result.content).toBe(`${hashes[2]}\nbeta\ngamma\ndelta`);
    expect(result.bareServedCount).toBe(1);
  });

  it("leaves the served-echo refusal and the prefix-mismatch tier in place", () => {
    const hashes = lineHashesPure(file);
    const served: (string | null)[] = [hashes[0]!, "OLDX", hashes[2]!, hashes[3]!];
    const servedCanons = ["alpha", "beta-old", "gamma", "delta"].map((line) => canon(line));
    const bare = applyEdit(
      file,
      resEdit({
        anchor_from: hashes[2]!,
        anchor_to: hashes[2]!,
        replace_with: `${"OLDX"}│changed\n${hashes[0]}`,
      }),
      undefined,
      hashes,
      undefined,
      served,
      servedCanons,
    );
    expect(bare.content).toContain(hashes[0]!);
    expect(bare.bareServedCount).toBe(1);
    expect(bare.warnings ?? []).toHaveLength(1);
    expect(bare.warnings?.[0]).toContain("[MODEL] [W_SERVED_PREFIX_MISMATCH]");
    expect(() =>
      applyEdit(
        file,
        resEdit({
          anchor_from: hashes[0]!,
          anchor_to: hashes[0]!,
          replace_with: `${hashes[0]}│alpha`,
        }),
        undefined,
        hashes,
        undefined,
        hashes,
      ),
    ).toThrow(/E_SUSPICIOUS_TEXT/);
  });
});

describe("buildBareServedAnchorHint — pinned model-visible wording", () => {
  it("renders the singular body verbatim", () => {
    expect(buildBareServedAnchorHint({ count: 1 })).toBe(
      "[MODEL] [W_SERVED_BARE_TOKEN] 1 replacement line replays the bare anchor " +
        "served for this session and file. Applied verbatim. " +
        BARE_SERVED_TOKEN_REMEDY,
    );
  });

  it("renders the counted plural body verbatim", () => {
    expect(buildBareServedAnchorHint({ count: 3 })).toBe(
      "[MODEL] [W_SERVED_BARE_TOKEN] 3 replacement lines replay bare anchors " +
        "served for this session and file. Applied verbatim. " +
        BARE_SERVED_TOKEN_REMEDY,
    );
  });

  it("carries its own bare-token remedy — a bare line has no prefix to drop", () => {
    expect(buildBareServedAnchorHint({ count: 1 }).endsWith(BARE_SERVED_TOKEN_REMEDY)).toBe(true);
    expect(BARE_SERVED_TOKEN_REMEDY).toContain("`undo_last_edit`");
    expect(BARE_SERVED_TOKEN_REMEDY).toContain("from `text`");
    expect(BARE_SERVED_TOKEN_REMEDY).not.toContain("replace_with");
    expect(BARE_SERVED_TOKEN_REMEDY).not.toContain("drop the anchor prefix");
    expect(buildBareServedAnchorHint({ count: 1 }).endsWith(ANCHOR_PREFIX_REMEDY)).toBe(false);
  });
});

describe("tool level — one counted hint per call on the model-visible channel", () => {
  it("warns once with the count when one item replays a bare served anchor", async () => {
    await withTempFile("bare-one.txt", "one\ntwo\nthree\n", async ({ cwd, path }) => {
      const { readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await seededHashes("one\ntwo\nthree\n", path);
      await readTool.execute("r1", { path });
      const result = await editTool.execute("e1", {
        path,
        edits: [[hashes[1]!, hashes[1]!, hashes[1]!]],
      });
      const text = getText(result);
      expect(text).toContain("Successfully edited");
      const hints = text.split("\n").filter((line) => line.includes("[W_SERVED_BARE_TOKEN]"));
      expect(hints).toHaveLength(1);
      expect(hints[0]).toContain("[MODEL] [W_SERVED_BARE_TOKEN]");
      expect(hints[0]).toContain("1 replacement line replays the bare anchor");
      expect(hints[0]).toContain(BARE_SERVED_TOKEN_REMEDY);
      expect(await readFile(path, "utf-8")).toBe(`one\n${hashes[1]}\nthree\n`);
    });
  });

  it("emits exactly one hint for the whole call when 2 batch items replay", async () => {
    await withTempFile("bare-two.txt", "one\ntwo\nthree\nfour\n", async ({ cwd, path }) => {
      const { readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await seededHashes("one\ntwo\nthree\nfour\n", path);
      await readTool.execute("r1", { path });
      const result = await editTool.execute("e1", {
        path,
        edits: [
          [hashes[0]!, hashes[0]!, hashes[0]!],
          [hashes[3]!, hashes[3]!, `kept\n${hashes[3]}`],
        ],
      });
      const text = getText(result);
      const hints = text.split("\n").filter((line) => line.includes("[W_SERVED_BARE_TOKEN]"));
      expect(hints).toHaveLength(1);
      expect(hints[0]).toContain("2 replacement lines replay bare anchors");
      const bytes = await readFile(path, "utf-8");
      expect(bytes).toBe(`${hashes[0]}\ntwo\nthree\nkept\n${hashes[3]}\n`);
    });
  });

  it("the #182 shape resolves through a real read serve (row → bare token)", async () => {
    await withTempFile("bare-read.txt", "alpha\nbeta\n", async ({ cwd, path }) => {
      const { readTool, editTool } = setupIntegrationTest(cwd);
      const read = getText(await readTool.execute("r1", { path: "bare-read.txt" }));
      const row = read.split("\n").find((line) => line.endsWith("│beta"))!;
      const anchor = extractHash(row);
      const result = await editTool.execute("e1", {
        path: "bare-read.txt",
        edits: [[anchor, anchor, anchor]],
      });
      const text = getText(result);
      expect(text).toContain("[W_SERVED_BARE_TOKEN]");
      expect(await readFile(path, "utf-8")).toBe(`alpha\n${anchor}\n`);
    });
  });
});
