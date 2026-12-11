import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, _resetConfigCache, DEFAULT_CONFIG_YAML } from "../../src/store-config.js";
import {
  parseSelectionRange,
  SELECTION_RANGE_DEFAULT,
  SELECTION_RANGE_ENV_VAR,
} from "../../src/selection-range.js";

describe("selectionRange — the note setting", () => {
  let tmpHome: string;
  const cfgDir = () => join(tmpHome, ".dsh", "plugins", "dsh-better-edit");

  async function writeCfg(text: string): Promise<void> {
    await mkdir(cfgDir(), { recursive: true });
    await writeFile(join(cfgDir(), "config.yaml"), text, "utf-8");
    _resetConfigCache();
  }

  beforeEach(async () => {
    tmpHome = await mkdtemp(join(tmpdir(), "selection-range-"));
    vi.stubEnv("HOME", tmpHome);
    vi.stubEnv("DSH_HOME", join(tmpHome, ".dsh"));
    delete process.env[SELECTION_RANGE_ENV_VAR];
    _resetConfigCache();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    _resetConfigCache();
    await rm(tmpHome, { recursive: true, force: true });
  });

  it("defaults to on with no file and no env", () => {
    expect(SELECTION_RANGE_DEFAULT).toBe(true);
    expect(loadConfig().selectionRange).toBe(true);
  });

  it("leaf resolver trims, matches case-insensitively, and rejects the rest", () => {
    expect(parseSelectionRange(" true ")).toBe(true);
    expect(parseSelectionRange("FALSE")).toBe(false);
    expect(parseSelectionRange("")).toBeUndefined();
    expect(parseSelectionRange("on")).toBeUndefined();
    expect(parseSelectionRange(undefined)).toBeUndefined();
    expect(SELECTION_RANGE_ENV_VAR).toBe("DSH_BETTER_EDIT_SELECTION_RANGE");
  });

  it("reads selectionRange from yaml", async () => {
    await writeCfg("selectionRange: false\n");
    expect(loadConfig().selectionRange).toBe(false);
  });

  it("env overrides yaml and is trimmed", async () => {
    await writeCfg("selectionRange: false\n");
    process.env[SELECTION_RANGE_ENV_VAR] = " true ";
    expect(loadConfig().selectionRange).toBe(true);
  });

  it("invalid env warns once and falls through to yaml", async () => {
    await writeCfg("selectionRange: false\n");
    process.env[SELECTION_RANGE_ENV_VAR] = "maybe";
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(loadConfig().selectionRange).toBe(false);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("invalid env with no yaml falls back to on with one warn", () => {
    process.env[SELECTION_RANGE_ENV_VAR] = "nope";
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(loadConfig().selectionRange).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("invalid yaml falls back to on with one warn", async () => {
    await writeCfg("selectionRange: maybe\n");
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(loadConfig().selectionRange).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("env participates in the cache key", () => {
    expect(loadConfig().selectionRange).toBe(true);
    process.env[SELECTION_RANGE_ENV_VAR] = "false";
    expect(loadConfig().selectionRange).toBe(false);
    process.env[SELECTION_RANGE_ENV_VAR] = "true";
    expect(loadConfig().selectionRange).toBe(true);
  });

  it("default yaml template documents selectionRange", () => {
    expect(DEFAULT_CONFIG_YAML).toContain("selectionRange: true");
  });

  it("complement appends selectionRange when absent", async () => {
    await writeCfg("storeDir: central\n");
    loadConfig();
    const after = await readFile(join(cfgDir(), "config.yaml"), "utf-8");
    expect(after).toContain("selectionRange: true");
  });
});
