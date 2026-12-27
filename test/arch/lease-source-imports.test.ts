/**
 * The shared read-only lease source is the one place a read and an edit agree about which line an
 * anchor names. These guards keep it low-level and the import arrows one-way: it may reach store
 * types, the snapshot-epoch predicate and the lease-source type — nothing else — while the render
 * seam (`file-view`) must never reach the store/session or the lease source itself.
 *
 * Ref: docs/adr/0029-windowed-read-projection.md
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC_ROOT = join(import.meta.dirname, "..", "..", "src");

/** Every static `from "…"` specifier in the file (multi-line import clauses included). */
function importSpecifiersOf(file: string): string[] {
  const source = readFileSync(join(SRC_ROOT, file), "utf8");
  return [...source.matchAll(/\bfrom\s+"([^"]+)"/g)].map((match) => match[1]!);
}

const UPWARD_MODULES = [
  "./file-view.js",
  "./read-and-serve.js",
  "./session-view.js",
  "./mutation/engine.js",
];

describe("lease-source import arrows", () => {
  it("imports only store types, the epoch predicate and the lease-source type", () => {
    expect(new Set(importSpecifiersOf("lease-source.ts"))).toEqual(
      new Set([
        "./snapshot-store/epoch.js",
        "./hash-store.js",
        "./hashline/served-evidence.js",
        "./notice-channel.js",
        "./lease-expiry.js",
      ]),
    );
  });

  it("never imports the render, serve, session or mutation seams", () => {
    const specifiers = importSpecifiersOf("lease-source.ts");
    for (const upward of UPWARD_MODULES) {
      expect(specifiers).not.toContain(upward);
    }
  });

  it("the engine and the read path both import the shared source", () => {
    expect(importSpecifiersOf("mutation/engine.ts")).toContain("../lease-source.js");
    expect(importSpecifiersOf("read-and-serve.ts")).toContain("./lease-source.js");
  });

  it("the render seam never reaches the lease source or the serve/session seams", () => {
    const specifiers = importSpecifiersOf("file-view.ts");
    for (const forbidden of [
      "./lease-source.js",
      "./read-and-serve.js",
      "./session-view.js",
      "./mutation/engine.js",
    ]) {
      expect(specifiers).not.toContain(forbidden);
    }
    const source = readFileSync(join(SRC_ROOT, "file-view.ts"), "utf8");
    const storeImportLines = source
      .split("\n")
      .filter((line) => line.includes('from "./hash-store.js"'));
    expect(storeImportLines.length).toBeGreaterThan(0);
    for (const line of storeImportLines) {
      expect(line.trimStart().startsWith("import type "), line).toBe(true);
    }
  });
});
