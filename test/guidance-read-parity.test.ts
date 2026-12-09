import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { decideSeededFile, seedHash } from "../src/guidance/seed.js";
import { KNOWN_HISTORICAL_SEEDS } from "../src/guidance/seed-history.js";
import { READ_DESCRIPTION, READ_GUIDANCE } from "../src/prompts.js";

/**
 * The seeded `read.md` body is the model-facing read payload: the render mode,
 * both window kinds with their defaults, the anchor-miss rule, and the
 * unsupported `outline`. The v1.2.7 body is a `refresh` seed, not a user
 * customization.
 */

const bullets = (lines: readonly string[]): string => lines.map((line) => `- ${line}`).join("\n");
const BODY = [READ_GUIDANCE.intro, "", bullets(READ_GUIDANCE.lines)].join("\n");

const V160 = readFileSync(
  fileURLToPath(new URL("./fixtures/guidance-seeds/v1.6.0/read.md", import.meta.url)),
  "utf-8",
);
const RETIRED = readFileSync(
  fileURLToPath(new URL("./fixtures/guidance-seeds/v1.2.7/read.md", import.meta.url)),
  "utf-8",
);

describe("read prompt parity — the read payload", () => {
  it("states the mode, both window kinds, their defaults, and the unsupported outline", () => {
    expect(BODY).toContain('`mode: "verbatim"`');
    expect(BODY).toContain("`around_anchor`");
    expect(BODY).toContain("limit defaults 50");
    expect(BODY).toContain("radius defaults 10");
    expect(BODY).toContain("`outline` is not supported");
    expect(READ_DESCRIPTION).toContain("around_anchor");
    expect(READ_DESCRIPTION).toContain("verbatim");
  });

  it("the live body matches the v1.6.0 fixture (drift fails CI)", () => {
    expect(seedHash(V160)).toBe(seedHash(BODY));
  });

  it("retires the previous default as a refresh seed", () => {
    const retiredHash = seedHash(RETIRED);
    expect(retiredHash).toBe("6ef12232f2c060412eff4c0702d842efc8b79c610158dacc51eafc5cfac905bb");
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
