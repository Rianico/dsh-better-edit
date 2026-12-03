import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { decideSeededFile, seedHash } from "../src/guidance/seed.js";
import { KNOWN_HISTORICAL_SEEDS } from "../src/guidance/seed-history.js";
import { EDIT_GUIDANCE } from "../src/prompts.js";

/**
 * E3 (#263; spec #260): the seeded `edit.md` body states the admitted E3
 * contract — foreign-source `text_ref` copy/cut plus the ordered cut
 * transaction with per-file atomicity — on top of the E1/E2 bullets, and the
 * E2 body that shipped before it is a `refresh` seed (not a user customization).
 */

const bullets = (lines: readonly string[]): string => lines.map((line) => `- ${line}`).join("\n");
const BODY = [EDIT_GUIDANCE.intro, "", bullets(EDIT_GUIDANCE.lines)].join("\n");

const V160 = readFileSync(
  fileURLToPath(new URL("./fixtures/guidance-seeds/v1.6.0/edit.md", import.meta.url)),
  "utf-8",
);
const RETIRED = readFileSync(
  fileURLToPath(new URL("./fixtures/guidance-seeds/v1.5.0/edit.md", import.meta.url)),
  "utf-8",
);

describe("edit prompt parity — the flat contract", () => {
  it("states the item shape, payloads, placement, and serving producers", () => {
    expect(BODY).toContain("{ anchor_from, anchor_to, text | text_ref, at? }");
    expect(BODY).toContain("exactly one payload");
    expect(BODY).toContain("`text_ref` names a served span");
    expect(BODY).toContain('`mode` `"copy"` or `"cut"`');
    expect(BODY).toContain("name another served file for a foreign span");
    expect(BODY).toContain('A same-file `"cut"` refuses with `E_BAD_PAYLOAD`');
    expect(BODY).toContain("a foreign `cut` commits as one ordered transaction");
    expect(BODY).toContain("duplicates the span at both files instead of losing it");
    expect(BODY).toContain("No cross-file atomicity is claimed");
    expect(BODY).toContain("reverts every member of the pair or none");
    expect(BODY).toMatch(/"before"`\/`"after"` splice/);
    expect(BODY).toContain("`read`, `write`, or a diff");
    expect(BODY).toContain("`replace_with` item is refused");
    expect(BODY).toContain("do not repeat replaced lines you are not keeping");
    expect(BODY).not.toContain("text is the only payload");
    expect(BODY).not.toContain("bash view");
  });
  it("the live body matches the v1.6.0 fixture (drift fails CI)", () => {
    expect(seedHash(V160)).toBe(seedHash(BODY));
  });
});

describe("edit prompt parity — the seed ledger", () => {
  it("retires the previous default as a refresh seed", () => {
    const retiredHash = seedHash(RETIRED);
    expect(retiredHash).toBe("8937f9d4a06f7a59e1e87cd8570dd4a75324df49cfacfd5c179218f2f97b8c69");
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
