/**
 * The version flap across two real processes and two real builds.
 *
 * The parent copies `src/`, rewrites only `HASH_STORE_VERSION` in the copy, and spawns the
 * production store through `node --import tsx`. This is not a module mock: each child is the
 * shipped code compiled from a distinct source tree, so generation naming, adoption, and
 * source immutability are pinned where they actually run.
 *
 * Ref: docs/adr/0062-versioned-store-files.md
 */
import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";

import { HASH_STORE_VERSION } from "../../src/constants.js";
import { sha256 } from "../support/store-seed.js";

const ROOT = join(import.meta.dirname, "..", "..");
const CHILD = join(ROOT, "test", "support", "flap-child.ts");
const SESSION = "flap-subprocess";

let home: string | undefined;
let copiedTree: string | undefined;

afterEach(() => {
  if (home !== undefined) rmSync(home, { recursive: true, force: true });
  if (copiedTree !== undefined) rmSync(copiedTree, { recursive: true, force: true });
  home = undefined;
  copiedTree = undefined;
});

function childSource(schema: number): string {
  if (schema === HASH_STORE_VERSION) return join(ROOT, "src");
  copiedTree = join(ROOT, ".tmp", `flap-${randomUUID().slice(0, 8)}`);
  const copiedSrc = join(copiedTree, "src");
  cpSync(join(ROOT, "src"), copiedSrc, { recursive: true });
  const constants = join(copiedSrc, "constants.ts");
  const source = readFileSync(constants, "utf-8");
  const rewritten = source.replace(
    `export const HASH_STORE_VERSION = ${HASH_STORE_VERSION};`,
    `export const HASH_STORE_VERSION = ${schema};`,
  );
  expect(rewritten).not.toBe(source);
  writeFileSync(constants, rewritten);
  return copiedSrc;
}

interface ChildResult {
  ok: boolean;
  action: string;
  dir: string;
  path: string;
  undo?: string | null;
  served?: (string | null)[];
}

function runChild(args: {
  schema: number;
  action: "seed" | "read";
  workspace: string;
  file: string;
}): ChildResult {
  const result = spawnSync(process.execPath, ["--import", "tsx", CHILD], {
    cwd: ROOT,
    encoding: "utf-8",
    timeout: 60_000,
    env: {
      ...process.env,
      FLAP_SRC: childSource(args.schema),
      FLAP_ACTION: args.action,
      FLAP_HOME: home!,
      FLAP_WORKSPACE: args.workspace,
      FLAP_FILE: args.file,
      FLAP_SESSION: SESSION,
    },
  });
  if (result.status !== 0) {
    throw new Error(
      `flap child ${args.schema}/${args.action} failed: ${result.stderr || result.stdout}`,
    );
  }
  const lines = result.stdout
    .trim()
    .split("\n")
    .filter((line) => line.length > 0);
  const parsed = JSON.parse(lines[lines.length - 1]!) as ChildResult;
  expect(parsed.ok).toBe(true);
  return parsed;
}

describe("subprocess version flap", () => {
  it("keeps each generation's file authoritative across a two-build flap", () => {
    const current = HASH_STORE_VERSION;
    const previous = current - 1;
    home = mkdtempSync(join(tmpdir(), "store-flap-subprocess-"));
    const workspace = join(home, "workspace");
    const file = join(workspace, "f.ts");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(file, "a\n");

    const seeded = runChild({ schema: previous, action: "seed", workspace, file });
    const dir = seeded.dir;
    const vPrevious = join(dir, `hash-store-v${previous}.sqlite`);
    const vCurrent = join(dir, `hash-store-v${current}.sqlite`);
    expect(existsSync(vPrevious)).toBe(true);
    expect(existsSync(vCurrent)).toBe(false);
    expect(readdirSync(dir).filter((name) => /^hash-store-v\d+\.sqlite$/.test(name))).toEqual([
      `hash-store-v${previous}.sqlite`,
    ]);
    const vPreviousBefore = sha256(vPrevious);

    const upgraded = runChild({ schema: current, action: "read", workspace, file });
    expect(upgraded.undo).toBe("a\n");
    expect(upgraded.served).toEqual(["a001"]);
    expect(upgraded.path).toBe(vCurrent);
    expect(existsSync(vCurrent)).toBe(true);
    expect(sha256(vPrevious)).toBe(vPreviousBefore);

    installMarker(vCurrent);
    const vCurrentBefore = sha256(vCurrent);

    const downgraded = runChild({ schema: previous, action: "read", workspace, file });
    expect(downgraded.undo).toBe("a\n");
    expect(sha256(vCurrent)).toBe(vCurrentBefore);

    const reupgraded = runChild({ schema: current, action: "read", workspace, file });
    expect(reupgraded.undo).toBe("a\n");
    expect(reupgraded.served).toEqual(["a001"]);
    expect(sha256(vPrevious)).toBe(vPreviousBefore);
    expect(markerSurvives(vCurrent)).toBe(true);
  }, 60_000);
});

function installMarker(v11: string): void {
  const db = new DatabaseSync(v11);
  try {
    db.prepare(
      "INSERT INTO file_undo (path, session_id, content, bom, ending, hashes, result_content, " +
        "effective_ending, pre_image_mixed, snapshot_hash, updated_at) " +
        "VALUES ('/re-copy-marker.ts', 'marker', 'x', '', '\\n', '[\"a001\"]', 'y', '\\n', 0, NULL, ?)",
    ).run(Date.now());
  } finally {
    db.close();
  }
}

function markerSurvives(v11: string): boolean {
  const db = new DatabaseSync(v11, { readOnly: true });
  try {
    const row = db
      .prepare("SELECT COUNT(*) AS n FROM file_undo WHERE path = '/re-copy-marker.ts'")
      .get() as { n?: number } | undefined;
    return (row?.n ?? 0) === 1;
  } finally {
    db.close();
  }
}
