/**
 * The visible-notice oracle (issue #354). The defect it guards: every plugin
 * notice used to go through a host `rootCtx.logger`, which a real 0.2.2 boot
 * never renders — the install announced its record to a channel nobody read,
 * so a broken install looked green. One sink now owns `console.warn`.
 *
 * The three logger patterns are a shrink-only baseline over `src/` source text
 * verbatim (comments included): a re-introduced logger call or a logger option in
 * `src/` fails here rather than at a silent boot.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { emitPluginNotice } from "../../src/notice-channel.js";
import { listSources, stripComments } from "../support/arch-scan.js";

const ROOT = join(import.meta.dirname, "..", "..");
const SRC = join(ROOT, "src");
const NOTICE_CHANNEL = "notice-channel.ts";

/** Every plugin source file, keyed by its `src/`-relative POSIX path. */
function sources(): Array<{ rel: string; text: string }> {
  return listSources(SRC).map((file) => ({
    rel: file.slice(SRC.length + 1),
    text: readFileSync(file, "utf8"),
  }));
}

/** Report `file:line` for each line matching, so a failure names the regression site. */
function hits(re: RegExp): string[] {
  const out: string[] = [];
  for (const { rel, text } of sources()) {
    text.split("\n").forEach((line, index) => {
      if (re.test(line)) out.push(`${rel}:${index + 1}: ${line.trim()}`);
    });
  }
  return out;
}

const LOGGER_SHAPES: ReadonlyArray<{ invariant: string; re: RegExp }> = [
  { invariant: "no call through a host logger", re: /logger\s*\??\.\s*warn\s*\(/ },
  { invariant: "no host-logger property access", re: /\.logger\b/ },
  { invariant: "no logger option plumbing", re: /logger\s*:/ },
];

describe("one visible notice channel (issue #354)", () => {
  it("finds the plugin sources it claims to scan", () => {
    const rels = sources().map(({ rel }) => rel);
    expect(rels).toContain(NOTICE_CHANNEL);
    expect(rels.length).toBeGreaterThan(100);
  });

  for (const { invariant, re } of LOGGER_SHAPES) {
    it(`keeps src/ free of a host logger — ${invariant}`, () => {
      expect(hits(re), `route the notice through src/${NOTICE_CHANNEL} instead`).toEqual([]);
    });
  }

  it("lets exactly one file own the process warning channel", () => {
    const owners = sources()
      .map(({ rel, text }) => ({
        rel,
        count:
          stripComments(text).match(/console\s*(?:\.\s*warn|\[\s*["']warn["']\s*\])/g)?.length ?? 0,
      }))
      .filter(({ count }) => count > 0);
    expect(owners).toEqual([{ rel: NOTICE_CHANNEL, count: 1 }]);
  });

  it("keeps the sink a leaf — no local import, so any module may reach it", () => {
    const text = readFileSync(join(SRC, NOTICE_CHANNEL), "utf8");
    expect(text).not.toMatch(/\bfrom\s+"\.\.?\//);
  });
});

describe("the sink never fails its caller", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("swallows a console whose warn throws", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {
      throw new Error("broken console");
    });

    expect(() => emitPluginNotice("dsh-better-edit: record")).not.toThrow();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith("dsh-better-edit: record");
  });

  it("swallows an absent console", () => {
    vi.stubGlobal("console", undefined);

    expect(() => emitPluginNotice("dsh-better-edit: record")).not.toThrow();
  });
});
