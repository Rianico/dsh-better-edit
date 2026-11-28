import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execSessionKey, sessionKeyFor } from "../../src/workspace-context.js";
import { mkdtemp, writeFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import "node:fs";
import { canonicalSync, canonicalAsync } from "../../src/canonical-path.js";
import {
  _mergeServedRows,
  servedPositionsOf,
  currentPositionOfDrifted,
  computeDrift,
  driftEpisodeKey,
} from "../../src/session-view.js";
import {
  expand,
  _resetConfigCache,
  loadConfig,
  DEFAULT_CONFIG_YAML,
} from "../../src/store-config.js";
import "../../src/hashline/hash-assign.js";
import { lineHashes } from "../../src/hashline/hash.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import { HASH_RE } from "../../src/hashline/hash-assign.js";

describe("coverage-agent-d canonical-path", () => {
  it("canonicalSync resolves simple path", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "canon-"));
    const f = join(tmp, "a.txt");
    await writeFile(f, "hi");
    const resolved = canonicalSync(f);
    expect(resolved.endsWith("a.txt")).toBe(true);
    const link = join(tmp, "link.txt");
    await symlink("a.txt", link);
    const linkResolved = canonicalSync(link);
    expect(linkResolved.endsWith("a.txt")).toBe(true);
    expect(canonicalSync(join(tmp, "nope", "sub.txt"))).toContain("nope");
    await rm(tmp, { recursive: true, force: true });
  });
  it("canonicalSync ELOOP detection", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "canon-"));
    const a = join(tmp, "a");
    const b = join(tmp, "b");
    await symlink(b, a);
    await symlink(a, b);
    let err: any;
    try {
      canonicalSync(a);
    } catch (e) {
      err = e;
    }
    expect(err?.code).toBe("ELOOP");
    await rm(tmp, { recursive: true, force: true });
  });
  it("canonicalAsync mirrors sync", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "canon-"));
    const f = join(tmp, "a.txt");
    await writeFile(f, "hi");
    const aResolved = await canonicalAsync(f);
    expect(aResolved.endsWith("a.txt")).toBe(true);
    const link = join(tmp, "link.txt");
    await symlink("a.txt", link);
    const laResolved = await canonicalAsync(link);
    expect(laResolved.endsWith("a.txt")).toBe(true);
    expect(await canonicalAsync(join(tmp, "nope", "x"))).toContain("nope");
    await rm(tmp, { recursive: true, force: true });
  });
  it("canonicalAsync ELOOP", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "canon-"));
    const a = join(tmp, "a");
    const b = join(tmp, "b");
    await symlink(b, a);
    await symlink(a, b);
    let err2: any;
    try {
      await canonicalAsync(a);
    } catch (e) {
      err2 = e;
    }
    expect(err2?.code).toBe("ELOOP");
    await rm(tmp, { recursive: true, force: true });
  });
});

describe("coverage-agent-d session-view", () => {
  it("sessionKeyFor carries the session id and fails loud without one (#165)", () => {
    expect(sessionKeyFor("my-id")).toBe("my-id");
    expect(() => sessionKeyFor("")).toThrow(/carries no session/);
    expect(() => sessionKeyFor(undefined)).toThrow(/carries no session/);
    expect(() => sessionKeyFor(undefined)).toThrow(/carries no session/);
  });
  it("execSessionKey propagates the throw for an execution without a session", () => {
    const execNoSession = {
      signal: new AbortController().signal,
      agent: undefined,
      arguments: {},
    } as unknown as Parameters<typeof execSessionKey>[0];
    expect(() => execSessionKey(execNoSession)).toThrow(/carries no session/);
    const execEmptySession = {
      signal: new AbortController().signal,
      agent: { id: "x", session: { id: "", header: { cwd: "/tmp" } } },
      arguments: {},
    } as unknown as Parameters<typeof execSessionKey>[0];
    expect(() => execSessionKey(execEmptySession)).toThrow(/carries no session/);
  });
  it("_mergeServedRows branches", () => {
    const cur: (string | null)[] = ["aaaa", "bbbb", null];
    expect(_mergeServedRows(cur, [{ position: 0, hash: "cccc" }], { truncateTo: 2 })).toEqual([
      "cccc",
      "bbbb",
    ]);
    expect(_mergeServedRows(["aaaa", "bbbb", "cccc"], [], { clearFrom: 1 })).toEqual(["aaaa"]);
    const withDup = _mergeServedRows(["aaaa", "bbbb"], [{ position: 2, hash: "aaaa" }]);
    expect(withDup[0]).toBe("aaaa");
    expect(withDup[2]).toBe("aaaa");
    expect(() => _mergeServedRows([], [{ position: -1, hash: "aaaa" }])).toThrow();
    expect(() => _mergeServedRows([], [{ position: 0, hash: "ZZ" }])).toThrow();
    const r = _mergeServedRows(["aaaa", "bbbb"], [{ position: 0, hash: null }]);
    expect(r[0]).toBeNull();
    expect(_mergeServedRows(["aaaa", null], [{ position: 1, hash: null }])).toEqual(["aaaa"]);
  });
  it("servedPositionsOf", () => {
    expect(servedPositionsOf(["aaaa", "bbbb", "aaaa"], "aaaa")).toEqual([0, 2]);
    expect(servedPositionsOf([], "aaaa")).toEqual([]);
  });
  it("currentPositionOfDrifted", () => {
    const served = ["aaaa", "bbbb", "cccc"];
    const posMap = new Map([
      ["aaaa", 0],
      ["bbbb", 1],
      ["cccc", 2],
    ]);
    const surviving = new Set(["aaaa", "cccc"]);
    expect(currentPositionOfDrifted(served, posMap, surviving, 1, 0)).toBe(1);
    expect(
      currentPositionOfDrifted(
        ["bbbb", "aaaa", "cccc"],
        new Map([
          ["aaaa", 10],
          ["cccc", 11],
        ]),
        new Set(["aaaa", "cccc"]),
        0,
        0,
      ),
    ).toBe(9);
    expect(currentPositionOfDrifted(["aaaa"], new Map(), new Set(), 0, 5)).toBe(5);
  });
  it("computeDrift branches", () => {
    expect(
      computeDrift({
        served: ["aaaa"],
        resultHashes: ["aaaa"],
        resultLines: ["line"],
        range: { startHash: "aaaa", endHash: "aaaa", startLine: 1, endLine: 1, delta: 0 } as any,
        reported: new Set(),
      }),
    ).toBeUndefined();
    const r = computeDrift({
      served: ["aaaa", "bbbb"],
      resultHashes: ["aaaa"],
      resultLines: ["a"],
      range: { startHash: "aaaa", endHash: "aaaa", startLine: 1, endLine: 1, delta: 0 } as any,
      reported: new Set([driftEpisodeKey(1)]),
    });
    expect(r?.allAlreadyReported).toBe(true);
    expect(r?.text).toContain("already reported");
    const hashes = ["h0", "h1", "h2", "h3"];
    const lines = ["l0", "l1", "l2", "l3"];
    const r2 = computeDrift({
      served: ["hX", "h0", "h1"],
      resultHashes: hashes,
      resultLines: lines,
      range: { startHash: "h0", endHash: "h1", startLine: 2, endLine: 3, delta: 0 } as any,
      reported: new Set(),
      cap: 10,
    });
    expect(r2).toBeDefined();
    expect(r2!.total).toBe(1);
  });
});

describe("coverage-agent-d store-config", () => {
  beforeEach(() => _resetConfigCache());
  afterEach(() => {
    _resetConfigCache();
    vi.unstubAllEnvs();
  });
  it("expand", () => {
    const home = join(process.cwd(), "expand-home");
    vi.stubEnv("HOME", home);
    _resetConfigCache();
    expect(expand("~")).toBe(home);
    expect(expand(`${home}/foo`)).toBe(home + "/foo");
    expect(expand(`${home}\\bar`)).toBe(home + "\\bar");
    expect(expand("/abs")).toBe("/abs");
    expect(expand("relative")).toBe("relative");
  });
  it("loadConfig defaults", () => {
    vi.stubEnv("HOME", tmpdir());
    _resetConfigCache();
    const cfg = loadConfig();
    expect(cfg.storeDir).toBe("central");
    expect(cfg.autoGitignore).toBe(false);
  });
  it("loadConfig env overrides", () => {
    vi.stubEnv("DSH_BETTER_EDIT_STORE_DIR", "central");
    vi.stubEnv("DSH_BETTER_EDIT_AUTO_GITIGNORE", "true");
    vi.stubEnv("DSH_BETTER_EDIT_AUTO_GUESS_ENCODING", "true");
    vi.stubEnv("DSH_BETTER_EDIT_NORMALIZE_TO_UTF8", "false");
    vi.stubEnv("DSH_BETTER_EDIT_SUPPORTED_ENCODINGS", "[gbk, big5]");
    _resetConfigCache();
    const cfg = loadConfig();
    expect(cfg.autoGitignore).toBe(true);
    expect(cfg.autoGuessEncoding).toBe(true);
    const cfg2 = loadConfig();
    expect(cfg2).toBe(cfg);
    _resetConfigCache();
  });
  it("loadConfig env invalid warns and fallback", () => {
    vi.stubEnv("DSH_BETTER_EDIT_STORE_DIR", "relative/bogus");
    vi.stubEnv("DSH_BETTER_EDIT_AUTO_GITIGNORE", "notbool");
    _resetConfigCache();
    const cfg = loadConfig();
    expect(cfg.storeDir).toBe("central");
  });
  it("DEFAULT_CONFIG_YAML exists", () => {
    expect(DEFAULT_CONFIG_YAML).toContain("storeDir");
  });
});

describe("coverage-agent-d hash-assign", () => {
  beforeEach(async () => {
    await initHasher();
  });
  it("mkHashList and lineHashes basics", async () => {
    const hashes = await lineHashes("a\nb\nc", "/tmp/f.txt");
    expect(hashes.length).toBe(3);
    expect(hashes.every((h) => HASH_RE.test(h))).toBe(true);
    const empty = await lineHashes("", "/tmp/empty.txt");
    expect(empty.length).toBe(1);
  });
  it("lineHashes with store and noPersist", async () => {
    const h1 = await lineHashes("hello\nworld", "/tmp/f2.txt", undefined, undefined, false);
    const h2 = await lineHashes("hello\nworld", "/tmp/f2.txt", undefined, undefined, true);
    expect(h1).toEqual(h2);
  });
});
