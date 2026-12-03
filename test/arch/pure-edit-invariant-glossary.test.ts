import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * #182 pin — `GLOSSARY.md` carries the `pure edit invariant` entry with its
 * substance, so the issue's close basis stays load-bearing.
 *
 * Follows the `encoding migration consent` precedent in
 * `test/arch/encoding-refusal-surface.test.ts`: read the glossary, slice the
 * entry, assert the substance survives.
 */

const ROOT = join(import.meta.dirname, "..", "..");

describe("pure edit invariant glossary entry (#182)", () => {
  it("GLOSSARY.md carries the `pure edit invariant` entry with its substance", async () => {
    const text = await readFile(join(ROOT, "GLOSSARY.md"), "utf8");
    const heading = /^\*\*pure edit invariant\*\*:/m.exec(text);
    expect(heading).not.toBeNull();
    const start = heading?.index ?? 0;
    const rest = text.slice(start);
    const end = rest.indexOf("\n\n**");
    const entry = end === -1 ? rest.slice(0, 2000) : rest.slice(0, Math.min(end, 2000));
    expect(entry).toContain("replaces exactly the resolved span");
    expect(entry).toContain("exact `text` payload");
    expect(entry).toContain("no boundary deduplication");
    expect(entry).toContain("caught by guidance, not refused");
  });
});
