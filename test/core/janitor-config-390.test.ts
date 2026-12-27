import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadConfig,
  _resetConfigCache,
  DEFAULT_CONFIG_YAML,
  JANITOR_BATCH_SIZE_DEFAULT,
  JANITOR_BATCH_SIZE_ENV_VAR,
  JANITOR_DEFAULT,
  JANITOR_ENV_VAR,
  JANITOR_INTERVAL_MS_DEFAULT,
  JANITOR_INTERVAL_MS_ENV_VAR,
  JANITOR_BATCH_SIZE_MAX,
  JANITOR_INTERVAL_MS_MAX,
  parsePositiveInteger,
} from "../../src/store-config.js";

const ENV_KEYS = [JANITOR_ENV_VAR, JANITOR_INTERVAL_MS_ENV_VAR, JANITOR_BATCH_SIZE_ENV_VAR];

describe("janitor config seam (#390)", () => {
  let tmpHome: string;
  const cfgDir = () => join(tmpHome, ".dsh", "plugins", "dsh-better-edit");

  async function writeCfg(text: string): Promise<void> {
    await mkdir(cfgDir(), { recursive: true });
    await writeFile(join(cfgDir(), "config.yaml"), text, "utf-8");
    _resetConfigCache();
  }

  beforeEach(async () => {
    tmpHome = await mkdtemp(join(tmpdir(), "janitor-config-"));
    vi.stubEnv("HOME", tmpHome);
    vi.stubEnv("DSH_HOME", join(tmpHome, ".dsh"));
    for (const key of ENV_KEYS) delete process.env[key];
    _resetConfigCache();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) delete process.env[key];
    _resetConfigCache();
    await rm(tmpHome, { recursive: true, force: true });
  });

  it("env var names are the documented DSH_BETTER_EDIT_STORE_JANITOR* keys", () => {
    expect(JANITOR_ENV_VAR).toBe("DSH_BETTER_EDIT_STORE_JANITOR");
    expect(JANITOR_INTERVAL_MS_ENV_VAR).toBe("DSH_BETTER_EDIT_STORE_JANITOR_INTERVAL_MS");
    expect(JANITOR_BATCH_SIZE_ENV_VAR).toBe("DSH_BETTER_EDIT_STORE_JANITOR_BATCH_SIZE");
  });

  it("defaults: janitor on, 24h interval, batch 64", () => {
    expect(JANITOR_DEFAULT).toBe("on");
    expect(JANITOR_INTERVAL_MS_DEFAULT).toBe(24 * 60 * 60 * 1000);
    expect(JANITOR_BATCH_SIZE_DEFAULT).toBe(64);
    const cfg = loadConfig();
    expect(cfg.janitor).toBe("on");
    expect(cfg.janitorIntervalMs).toBe(86_400_000);
    expect(cfg.janitorBatchSize).toBe(64);
  });

  it("yaml janitor values with ESC/bidi controls never reach the notice channel raw", async () => {
    const seen: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      seen.push(String(args[0]));
    });
    await writeCfg("janitor: on\u001b[31m\u202eevil\njanitorIntervalMs: 12\u2066x\n");
    loadConfig();
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const line of seen) {
      expect(line).not.toContain("\u001b");
      expect(line).not.toContain("\u202e");
      expect(line).not.toContain("\u2066");
    }
  });

  it("env janitor values with ESC/bidi controls never reach the notice channel raw", () => {
    const seen: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      seen.push(String(args[0]));
    });
    process.env[JANITOR_ENV_VAR] = "off\u001b[31m\u202eevil";
    process.env[JANITOR_BATCH_SIZE_ENV_VAR] = "7\u0085x";
    loadConfig();
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const line of seen) {
      expect(line).not.toContain("\u001b");
      expect(line).not.toContain("\u202e");
      expect(line).not.toContain("\u0085");
    }
  });

  it("reads all three keys from yaml", async () => {
    await writeCfg("janitor: off\njanitorIntervalMs: 1000\njanitorBatchSize: 7\n");
    const cfg = loadConfig();
    expect(cfg.janitor).toBe("off");
    expect(cfg.janitorIntervalMs).toBe(1000);
    expect(cfg.janitorBatchSize).toBe(7);
  });

  it("per-key env overrides yaml independently", async () => {
    await writeCfg("janitor: off\njanitorIntervalMs: 1000\njanitorBatchSize: 7\n");
    process.env[JANITOR_INTERVAL_MS_ENV_VAR] = "2000";
    const cfg = loadConfig();
    expect(cfg.janitor).toBe("off");
    expect(cfg.janitorIntervalMs).toBe(2000);
    expect(cfg.janitorBatchSize).toBe(7);
  });

  it("env overrides all three keys and janitor is case-insensitive trimmed", async () => {
    await writeCfg("janitor: off\njanitorIntervalMs: 1000\njanitorBatchSize: 7\n");
    process.env[JANITOR_ENV_VAR] = " ON ";
    process.env[JANITOR_INTERVAL_MS_ENV_VAR] = "3000";
    process.env[JANITOR_BATCH_SIZE_ENV_VAR] = "9";
    const cfg = loadConfig();
    expect(cfg.janitor).toBe("on");
    expect(cfg.janitorIntervalMs).toBe(3000);
    expect(cfg.janitorBatchSize).toBe(9);
  });

  it("invalid env falls back to the yaml value per key with one warn each", async () => {
    await writeCfg("janitor: off\njanitorIntervalMs: 1000\njanitorBatchSize: 7\n");
    process.env[JANITOR_ENV_VAR] = "maybe";
    process.env[JANITOR_INTERVAL_MS_ENV_VAR] = "0";
    process.env[JANITOR_BATCH_SIZE_ENV_VAR] = "-3";
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cfg = loadConfig();
    expect(cfg.janitor).toBe("off");
    expect(cfg.janitorIntervalMs).toBe(1000);
    expect(cfg.janitorBatchSize).toBe(7);
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it("invalid yaml falls back to defaults", async () => {
    await writeCfg("janitor: sideways\njanitorIntervalMs: nope\njanitorBatchSize: 1.5\n");
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cfg = loadConfig();
    expect(cfg.janitor).toBe("on");
    expect(cfg.janitorIntervalMs).toBe(86_400_000);
    expect(cfg.janitorBatchSize).toBe(64);
    expect(spy).toHaveBeenCalled();
  });

  it("env participates in the cache key per key", () => {
    expect(loadConfig().janitorBatchSize).toBe(64);
    process.env[JANITOR_BATCH_SIZE_ENV_VAR] = "5";
    expect(loadConfig().janitorBatchSize).toBe(5);
    process.env[JANITOR_ENV_VAR] = "off";
    expect(loadConfig().janitor).toBe("off");
    expect(loadConfig().janitorBatchSize).toBe(5);
  });

  it("generated default config comments include the janitor keys", () => {
    expect(DEFAULT_CONFIG_YAML).toContain("janitor: on");
    expect(DEFAULT_CONFIG_YAML).toContain("janitorIntervalMs: 86400000");
    expect(DEFAULT_CONFIG_YAML).toContain("janitorBatchSize: 64");
  });

  it("complement appends missing janitor keys to an existing yaml", async () => {
    await writeCfg("storeDir: central\n");
    loadConfig();
    const after = await readFile(join(cfgDir(), "config.yaml"), "utf-8");
    expect(after).toContain("janitor: on");
    expect(after).toContain("janitorIntervalMs: 86400000");
    expect(after).toContain("janitorBatchSize: 64");
  });

  it("parsePositiveInteger requires a safe integer within its bound", () => {
    expect(parsePositiveInteger("1000")).toBe(1000);
    expect(parsePositiveInteger("1e20")).toBeUndefined();
    expect(parsePositiveInteger("1e308")).toBeUndefined();
    expect(parsePositiveInteger("1.5")).toBeUndefined();
    expect(parsePositiveInteger("0")).toBeUndefined();
    expect(parsePositiveInteger("1000000000000000", JANITOR_BATCH_SIZE_MAX)).toBeUndefined();
    expect(parsePositiveInteger(String(JANITOR_BATCH_SIZE_MAX), JANITOR_BATCH_SIZE_MAX)).toBe(
      JANITOR_BATCH_SIZE_MAX,
    );
    expect(parsePositiveInteger("9007199254740993", JANITOR_INTERVAL_MS_MAX)).toBeUndefined();
  });

  it("unsafe/over-bound yaml and env spellings fall back with a warning, never defeating the batch bound", async () => {
    await writeCfg(
      "janitorIntervalMs: 100000000000000000000\njanitorBatchSize: 1000000000000000\n",
    );
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    let cfg = loadConfig();
    expect(cfg.janitorIntervalMs).toBe(JANITOR_INTERVAL_MS_DEFAULT);
    expect(cfg.janitorBatchSize).toBe(JANITOR_BATCH_SIZE_DEFAULT);
    expect(spy).toHaveBeenCalled();

    _resetConfigCache();
    process.env[JANITOR_BATCH_SIZE_ENV_VAR] = "1e20";
    process.env[JANITOR_INTERVAL_MS_ENV_VAR] = "1e308";
    cfg = loadConfig();
    expect(cfg.janitorBatchSize).toBe(JANITOR_BATCH_SIZE_DEFAULT);
    expect(cfg.janitorIntervalMs).toBe(JANITOR_INTERVAL_MS_DEFAULT);
  });

  it("README config docs include the janitor keys and env vars", async () => {
    const readme = await readFile(join(process.cwd(), "README.md"), "utf-8");
    expect(readme).toContain("janitor:");
    expect(readme).toContain("janitorIntervalMs:");
    expect(readme).toContain("janitorBatchSize:");
    expect(readme).toContain(JANITOR_ENV_VAR);
    expect(readme).toContain(JANITOR_INTERVAL_MS_ENV_VAR);
    expect(readme).toContain(JANITOR_BATCH_SIZE_ENV_VAR);
  });
});
