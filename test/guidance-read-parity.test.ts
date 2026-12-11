import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { decideSeededFile, seedHash } from "../src/guidance/seed.js";
import { KNOWN_HISTORICAL_SEEDS } from "../src/guidance/seed-history.js";
import { READ_DESCRIPTION, READ_GUIDANCE } from "../src/prompts.js";

/**
 * The seeded `read.md` body is the model-facing read payload: the render modes
 * (including outline), both window kinds with their defaults, the anchor-miss
 * rule. The v1.6.0 body is a `refresh` seed, not a user customization.
 */

const bullets = (lines: readonly string[]): string => lines.map((line) => `- ${line}`).join("\n");
const BODY = [READ_GUIDANCE.intro, "", bullets(READ_GUIDANCE.lines)].join("\n");

const V190 = readFileSync(
  fileURLToPath(new URL("./fixtures/guidance-seeds/v1.9.0/read.md", import.meta.url)),
  "utf-8",
);
const RETIRED = readFileSync(
  fileURLToPath(new URL("./fixtures/guidance-seeds/v1.6.0/read.md", import.meta.url)),
  "utf-8",
);

describe("read prompt parity — the read payload", () => {
  it("states the modes, both window kinds, their defaults, and outline", () => {
    expect(BODY).toContain('`mode: "verbatim"`');
    expect(BODY).toContain('`mode: "outline"`');
    expect(BODY).toContain("`around_anchor`");
    expect(BODY).toContain("limit defaults 50");
    expect(BODY).toContain("radius defaults 10");
    expect(BODY).toContain("E_STALE_RANGE");
    expect(BODY).not.toContain("outline` is not supported");
    expect(READ_DESCRIPTION).toContain("around_anchor");
    expect(READ_DESCRIPTION).toContain("verbatim");
    expect(READ_DESCRIPTION).toContain("outline");
  });

  it("the live body matches the v1.9.0 fixture (drift fails CI)", () => {
    expect(seedHash(V190)).toBe(seedHash(BODY));
  });

  it("retires the previous default as a refresh seed", () => {
    const retiredHash = seedHash(RETIRED);
    expect(retiredHash).toBe("aad5701eda51f72d76309d3fcb8f551a86fd5e18bd10d5bd2a59f5b3d036f866");
    expect(KNOWN_HISTORICAL_SEEDS["standard/read.md"]).toContain(retiredHash);
    expect(
      decideSeededFile({
        content: RETIRED,
        recorded: undefined,
        currentDefault: BODY,
        historical: KNOWN_HISTORICAL_SEEDS["standard/read.md"],
      }),
    ).toBe("refresh");
  });

  it("treats the current default as current and a customization as preserve", () => {
    expect(
      decideSeededFile({
        content: BODY,
        recorded: undefined,
        currentDefault: BODY,
        historical: KNOWN_HISTORICAL_SEEDS["standard/read.md"],
      }),
    ).toBe("current");
    expect(
      decideSeededFile({
        content: `${BODY}\n\n- extra local rule`,
        recorded: undefined,
        currentDefault: BODY,
        historical: KNOWN_HISTORICAL_SEEDS["standard/read.md"],
      }),
    ).toBe("preserve");
  });
});
