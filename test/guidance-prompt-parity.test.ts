import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { decideSeededFile, seedHash } from "../src/guidance/seed.js";
import { KNOWN_HISTORICAL_SEEDS } from "../src/guidance/seed-history.js";
import { EDIT_GUIDANCE } from "../src/prompts.js";

/**
 * E2 (#262): the seeded `edit.md` body states the flat contract plus the same-file
 * `text_ref` copy and its refused arm, on top of the E1 bullets, and the body
 * that shipped before it is a `refresh` seed (not a user customization).
 */

const bullets = (lines: readonly string[]): string => lines.map((line) => `- ${line}`).join("\n");
const BODY = [EDIT_GUIDANCE.intro, "", bullets(EDIT_GUIDANCE.lines)].join("\n");

const V150 = readFileSync(
  fileURLToPath(new URL("./fixtures/guidance-seeds/v1.5.0/edit.md", import.meta.url)),
  "utf-8",
);
const RETIRED = readFileSync(
  fileURLToPath(new URL("./fixtures/guidance-seeds/v1.4.0/edit.md", import.meta.url)),
  "utf-8",
);

describe("edit prompt parity — the flat contract", () => {
  it("states the item shape, payloads, placement, and serving producers", () => {
    expect(BODY).toContain("{ anchor_from, anchor_to, text | text_ref, at? }");
    expect(BODY).toContain("exactly one payload");
    expect(BODY).toContain("`text_ref` copies a span served for this file");
    expect(BODY).toContain('`mode` is required and only `"copy"` runs');
    expect(BODY).toContain("refuses with `E_BAD_PAYLOAD`");
    expect(BODY).toMatch(/"before"`\/`"after"` splice/);
    expect(BODY).toContain("`read`, `write`, or a diff");
    expect(BODY).toContain("`replace_with` item is refused");
    expect(BODY).toContain("do not repeat replaced lines you are not keeping");
    expect(BODY).not.toContain("text is the only payload");
    expect(BODY).not.toContain("bash view");
  });
  it("the live body matches the v1.5.0 fixture (drift fails CI)", () => {
    expect(seedHash(V150)).toBe(seedHash(BODY));
  });
});

describe("edit prompt parity — the seed ledger", () => {
  it("retires the previous default as a refresh seed", () => {
    const retiredHash = seedHash(RETIRED);
    expect(retiredHash).toBe("79df738b3424e7ebd5b9bbe596a7bbffbf3b4827cdb611abd33b9b22a842eefa");
    expect(KNOWN_HISTORICAL_SEEDS["standard/edit.md"]).toContain(retiredHash);
    expect(
      decideSeededFile({
        content: RETIRED,
        recorded: undefined,
        currentDefault: BODY,
        historical: KNOWN_HISTORICAL_SEEDS["standard/edit.md"],
      }),
    ).toBe("refresh");
  });

  it("treats the current default as current and a customization as preserve", () => {
    expect(
      decideSeededFile({
        content: BODY,
        recorded: undefined,
        currentDefault: BODY,
        historical: KNOWN_HISTORICAL_SEEDS["standard/edit.md"],
      }),
    ).toBe("current");
    expect(
      decideSeededFile({
        content: `${BODY}\n\n- extra local rule`,
        recorded: undefined,
        currentDefault: BODY,
        historical: KNOWN_HISTORICAL_SEEDS["standard/edit.md"],
      }),
    ).toBe("preserve");
  });
});
