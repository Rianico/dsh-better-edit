import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..");
const GATE = join(ROOT, "scripts", "changelog-gate.py");

const HEADER = [
  "# Changelog",
  "",
  "## [Unreleased]",
  "",
  "### Features",
  "",
  "* **edit:** already attributed work. (#41)",
  "* **edit:** plain work that this PR added.",
  "* **edit:** breaking work. (BREAKING CHANGE)",
  "",
  "### Bug Fixes",
  "",
  "* **read:** another plain entry.",
  "",
  "## [1.4.0] (2026-11-30)",
  "",
  "* **edit:** released work, never touched.",
  "",
].join("\n");

function runGate(args: readonly string[], cwd: string): { stdout: string; status: number } {
  try {
    const stdout = execFileSync("python3", [GATE, ...args], {
      cwd,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { stdout, status: 0 };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string };
    return { stdout: failure.stdout ?? "", status: failure.status ?? 1 };
  }
}

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "changelog-stamp-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("changelog stamp", () => {
  it("attributes plain entries, keeps an existing attribution, and leaves the annotation terminal", () => {
    withTempDir((dir) => {
      writeFileSync(join(dir, "CHANGELOG.md"), HEADER);

      const result = runGate(["ledger", "--pr", "77", "--stamp"], dir);

      expect(result.status).toBe(0);
      const stamped = readFileSync(join(dir, "CHANGELOG.md"), "utf-8");
      expect(stamped).toContain("* **edit:** already attributed work. (#41)\n");
      expect(stamped).toContain("* **edit:** plain work that this PR added. (#77)\n");
      expect(stamped).toContain("* **edit:** breaking work. (#77) (BREAKING CHANGE)\n");
      expect(stamped).toContain("* **read:** another plain entry. (#77)\n");
      expect(stamped).not.toContain("released work, never touched. (#77)");
      expect(result.stdout).toContain("stamped (#77):");
    });
  });

  it("leaves the base's own entries alone when --base scopes the diff", () => {
    withTempDir((dir) => {
      execFileSync("git", ["init", "--quiet"], { cwd: dir });
      execFileSync("git", ["config", "user.email", "lane@example.test"], { cwd: dir });
      execFileSync("git", ["config", "user.name", "lane"], { cwd: dir });
      writeFileSync(join(dir, "CHANGELOG.md"), HEADER);
      execFileSync("git", ["add", "CHANGELOG.md"], { cwd: dir });
      execFileSync("git", ["commit", "--quiet", "-m", "base"], { cwd: dir });

      const base = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: dir,
        encoding: "utf-8",
      }).trim();
      writeFileSync(
        join(dir, "CHANGELOG.md"),
        HEADER.replace(
          "### Bug Fixes\n\n",
          "### Bug Fixes\n\n* **edit:** added by this PR after the base.\n",
        ),
      );

      const result = runGate(["ledger", "--pr", "78", "--stamp", "--base", base], dir);

      expect(result.status).toBe(0);
      const stamped = readFileSync(join(dir, "CHANGELOG.md"), "utf-8");
      expect(stamped).toContain("* **edit:** added by this PR after the base. (#78)\n");
      expect(stamped).toContain("* **edit:** plain work that this PR added.\n");
      expect(stamped).toContain("* **read:** another plain entry.\n");
    });
  });

  it("refuses to stamp without a PR number", () => {
    withTempDir((dir) => {
      writeFileSync(join(dir, "CHANGELOG.md"), HEADER);
      const result = runGate(["ledger", "--stamp"], dir);
      expect(result.status).not.toBe(0);
    });
  });
});
