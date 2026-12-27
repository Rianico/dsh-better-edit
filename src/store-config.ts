/**
 * StoreConfig — deep module owning store tenancy config.
 * Owns yaml parsing, Zod validation, fs + env adapters, merge and mtime cache.
 * Paths and hash-store remain thin adapters via loadConfig().
 * @module dsh-better-edit/store-config
 */
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { readFileSync, statSync, appendFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { z } from "zod";
import { errCode } from "./utils.js";
import { SUPPORTED_ENCODINGS } from "./encoding.js";
import { parseSpanMode, SPAN_MODE_DEFAULT, SPAN_MODE_ENV_VAR } from "./span-mode.js";
import {
  parseSelectionRange,
  SELECTION_RANGE_DEFAULT,
  SELECTION_RANGE_ENV_VAR,
} from "./selection-range.js";
import {
  ENCODING_MIGRATION_CONSENTS,
  ENCODING_MIGRATION_ENV_VAR,
  isEncodingMigrationConsent,
  parseEnvEncodingMigrationConsent,
} from "./encoding-consent.js";
import { emitPluginNotice } from "./notice-channel.js";

/** Environment override for the `eol` setting; must match the resolver's rung. */
export const EOL_ENV_VAR = "DSH_BETTER_EDIT_EOL";

/** Environment override for the per-store janitor `janitor` setting. */
export const JANITOR_ENV_VAR = "DSH_BETTER_EDIT_STORE_JANITOR";
/** Environment override for the per-store janitor `janitorIntervalMs` setting. */
export const JANITOR_INTERVAL_MS_ENV_VAR = "DSH_BETTER_EDIT_STORE_JANITOR_INTERVAL_MS";
/** Environment override for the per-store janitor `janitorBatchSize` setting. */
export const JANITOR_BATCH_SIZE_ENV_VAR = "DSH_BETTER_EDIT_STORE_JANITOR_BATCH_SIZE";

/** The `janitor` setting's enum: run the throttled store pass, or never run it. */
export const JANITOR_SETTINGS = ["on", "off"] as const;
export type JanitorSetting = (typeof JANITOR_SETTINGS)[number];
/** The janitor mode an unconfigured store gets: the pass runs when due. */
export const JANITOR_DEFAULT: JanitorSetting = "on";
/** The janitor cadence an unconfigured store gets: one pass per day. */
export const JANITOR_INTERVAL_MS_DEFAULT = 24 * 60 * 60 * 1000;
/** The janitor delete batch an unconfigured store gets: at most 64 rows per statement loop. */
export const JANITOR_BATCH_SIZE_DEFAULT = 64;
/** Sane upper bound for the janitor cadence: one year in ms; larger spellings fall back. */
export const JANITOR_INTERVAL_MS_MAX = 365 * 24 * 60 * 60 * 1000;
/** Sane upper bound for one delete statement's row count; larger spellings fall back. */
export const JANITOR_BATCH_SIZE_MAX = 10_000;

/** Runtime guard for values arriving from the config file and the environment. */
export function isJanitorSetting(value: unknown): value is JanitorSetting {
  return typeof value === "string" && JANITOR_SETTINGS.some((setting) => setting === value);
}

/** Env/yaml spellings are trimmed and case-insensitive (`OFF` -> `off`); anything else -> `undefined`. */
export function parseJanitorSetting(raw: string | undefined): JanitorSetting | undefined {
  if (raw === undefined) return undefined;
  const candidate = raw.trim().toLowerCase();
  return isJanitorSetting(candidate) ? candidate : undefined;
}

/**
 * A safe positive-integer millisecond/count spelling, optionally bounded
 * above; empty, fractional, non-positive, unsafe (`1e20`), or over-bound
 * -> `undefined` (the caller falls back to its default with a warning).
 */
export function parsePositiveInteger(
  raw: string | undefined,
  max: number = Number.MAX_SAFE_INTEGER,
): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) && n >= 1 && n <= max ? n : undefined;
}

/** The `eol` setting's enum: a forced terminator, or `AUTO` = keep the file's dominant one. */
export const EOL_SETTINGS = ["AUTO", "LF", "CRLF", "CR"] as const;
export type EolSetting = (typeof EOL_SETTINGS)[number];
/** The setting an unconfigured session gets: keep the file's own dominant terminator. */
export const EOL_DEFAULT: EolSetting = "AUTO";

/** Runtime guard for values arriving from the config file and the environment. */
export function isEolSetting(value: unknown): value is EolSetting {
  return typeof value === "string" && EOL_SETTINGS.some((setting) => setting === value);
}

/** Env spellings are case-insensitive (`crlf` -> `CRLF`); empty or out-of-enum -> `undefined`. */
export function parseEnvEolSetting(raw: string | undefined): EolSetting | undefined {
  if (raw === undefined) return undefined;
  const candidate = raw.trim().toUpperCase();
  return isEolSetting(candidate) ? candidate : undefined;
}

function homeBase(): string {
  const envHome = process.env.HOME;
  return envHome && envHome.length > 0 ? envHome : homedir();
}

export function expand(filePath: string): string {
  const home = homeBase();
  if (filePath === "~") return home;
  if (filePath.startsWith("~/")) return home + filePath.slice(1);
  return filePath;
}

function stripQuotes(value: string): string {
  const t = value.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1).trim();
  }
  return t;
}

function stripInlineComment(value: string): string {
  const idx = value.indexOf(" #");
  return idx === -1 ? value : value.slice(0, idx).trim();
}

function parseSimpleYaml(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim();
    let value = line.slice(colon + 1).trim();
    if (value.startsWith("[") && value.endsWith("]")) {
      value = value.slice(1, -1);
      out[key] = value;
      continue;
    }
    value = stripQuotes(value);
    value = stripInlineComment(value);
    out[key] = value;
  }
  return out;
}

function normalizeStoreDir(v: string): string | undefined {
  const val = stripQuotes(v.trim());
  if (val.length === 0) return undefined;
  if (val === "workspace" || val === "central") return val;
  const expanded = expand(val);
  return isAbsolute(expanded) ? expanded : undefined;
}

function parseAutoGitIgnoreRaw(v: string): boolean | undefined {
  const t = v.trim().toLowerCase();
  if (t === "true") return true;
  if (t === "false") return false;
  return undefined;
}

function parseSupportedEncodingsRaw(v: string): string[] | undefined {
  const inner = v.trim().replace(/^\[/, "").replace(/\]$/, "");
  const items = inner
    .split(/[ ,;]+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
  if (items.length === 0) return undefined;
  return items;
}

const StoreConfigSchema = z.object({
  storeDir: z
    .string()
    .default("central")
    .transform((v) => normalizeStoreDir(v) ?? "central"),
  autoGitignore: z.boolean().default(false),
  autoGuessEncoding: z.boolean().default(false),
  normalizeToUtf8: z.boolean().default(false),
  allowEncodingMigration: z.enum(ENCODING_MIGRATION_CONSENTS).optional(),
  supportedEncodings: z.array(z.string()).default([...SUPPORTED_ENCODINGS]),
  spanMode: z.enum(["hint", "strict"]).default("hint"),
  selectionRange: z.boolean().default(SELECTION_RANGE_DEFAULT),
  undo_ttl_s: z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER).default(604800),
  storeMaxAgeS: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).default(2592000),
  storeMaxTotalBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(524288000),
  eol: z.enum(EOL_SETTINGS).default(EOL_DEFAULT),
  janitor: z.enum(JANITOR_SETTINGS).default(JANITOR_DEFAULT),
  janitorIntervalMs: z
    .number()
    .int()
    .min(1)
    .max(JANITOR_INTERVAL_MS_MAX)
    .default(JANITOR_INTERVAL_MS_DEFAULT),
  janitorBatchSize: z
    .number()
    .int()
    .min(1)
    .max(JANITOR_BATCH_SIZE_MAX)
    .default(JANITOR_BATCH_SIZE_DEFAULT),
});

export type StoreConfig = z.infer<typeof StoreConfigSchema>;

const DEFAULT_CONFIG: StoreConfig = StoreConfigSchema.parse({});

let cachedConfig: StoreConfig | undefined;
let cachedMtimeMs: number | undefined;
let cachedYamlPath: string | undefined;
let cachedEnvStoreDir: string | undefined;
let cachedEnvAutoGitignore: string | undefined;
let cachedEnvAutoGuessEncoding: string | undefined;
let cachedEnvNormalizeToUtf8: string | undefined;
let cachedEnvSupportedEncodings: string | undefined;
let cachedEnvSpanMode: string | undefined;
let cachedEnvEol: string | undefined;
let cachedEnvSelectionRange: string | undefined;
let cachedEnvAllowEncodingMigration: string | undefined;
let cachedEnvJanitor: string | undefined;
let cachedEnvJanitorIntervalMs: string | undefined;
let cachedEnvJanitorBatchSize: string | undefined;

export function configFilePath(): string {
  return join(resolveDshHome(), "plugins", "dsh-better-edit", "config.yaml");
}

/** Default config.yaml content with comments — generated when the file does not exist. */
export const DEFAULT_CONFIG_YAML = `# dsh-better-edit config
# Location: $DSH_HOME/plugins/dsh-better-edit/config.yaml
# Docs: https://github.com/Rianico/dsh-better-edit#configuration
# Generated with defaults on first load — edit or delete freely.
# DB files are disposable caches — safe to delete, rebuilt on next \`read\`.

# where the store lives: "central" (default, in $DSH_HOME/.../runtime/<name>-<hash8>/) | "workspace" (legacy <ws>/.dsh_better_edit/) | "/abs/path" (custom root)
storeDir: central

# workspace only: when .git exists but .gitignore lacks .dsh_better_edit/, true = auto-append ".dsh_better_edit/", false = warn once
autoGitignore: false

# encoding: deterministic BOM→UTF-8 first, guessing only when autoGuessEncoding:true
# when true, FS_NOT_TEXT scores supportedEncodings and surfaces top-3 previews for model pick
autoGuessEncoding: false
# legacy spelling for the migration consent below: true = "utf8" (no BOM); kept for existing configs
normalizeToUtf8: false
# encoding migration consent (supported): refuse (default) | utf8 | utf8bom
# utf8 = convert a legacy file to UTF-8 without a BOM; utf8bom = convert and write one leading UTF-8 BOM (BOM-aware readers decode it as UTF-8)
# left commented out on purpose: an explicit value outranks the legacy normalizeToUtf8 spelling above
# allowEncodingMigration: refuse
# allowlist scored for top-3 previews when autoGuessEncoding:true
supportedEncodings: [${SUPPORTED_ENCODINGS.join(", ")}]

# served-span policy for edit payloads: "hint" (default; disclose a replaced unserved interior) |
# "strict" (refuse before any write — audit/CI)
spanMode: hint

# selection-range note: true (default) prints one leading ◤ line naming what encloses a windowed
# served read; false silences it without touching outline mode
selectionRange: true

# line ending a write uses: AUTO = the file's dominant terminator, else the system one | LF | CRLF | CR
# cross-platform repos relying on .gitattributes: prefer LF
eol: AUTO

# undo history TTL in seconds; -1 = keep forever (default 604800 = 7 days)
undo_ttl_s: 604800

# central janitor: max idle age in seconds before evicting runtime/<name>-<hash8>/ (default 2592000 = 30 days)
storeMaxAgeS: 2592000

# central janitor: max total bytes under runtime/ before LRU eviction (default 524288000 = 500 MB)
storeMaxTotalBytes: 524288000

# per-store janitor pass: on (default) sweeps expired/foreign/dangling rows in bounded batches when due | off never runs it
janitor: on

# per-store janitor cadence in milliseconds; a completed pass stamps the store meta map and the next pass is due this long after it (default 86400000 = 24h)
janitorIntervalMs: 86400000

# per-store janitor batch size: max rows deleted per statement loop, bounding write-lock hold time (default 64)
janitorBatchSize: 64
`;

/**
 * Ensure a default config.yaml exists in the plugin home.
 * Idempotent and concurrent-safe (wx) — never overwrites an existing file.
 * Best-effort: failures are logged but never throw to the caller.
 */
export async function ensureDefaultConfig(homeDir?: string): Promise<void> {
  const dir = homeDir ?? join(resolveDshHome(), "plugins", "dsh-better-edit");
  const yamlPath = join(dir, "config.yaml");
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(yamlPath, DEFAULT_CONFIG_YAML, { encoding: "utf-8", flag: "wx" });
  } catch (error: unknown) {
    if (errCode(error) === "EEXIST") return;
    emitPluginNotice(
      `dsh-better-edit: failed to materialize default config at ${yamlPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function fsAdapter(): Partial<StoreConfig> {
  const yamlPath = configFilePath();
  try {
    const raw = readFileSync(yamlPath, "utf-8");
    const parsed = parseSimpleYaml(raw);
    const out: Partial<StoreConfig> = {};

    if (parsed.storeDir !== undefined) {
      const norm = normalizeStoreDir(parsed.storeDir);
      if (norm === undefined) {
        emitPluginNotice(
          `dsh-better-edit: storeDir "${parsed.storeDir}" illegal/malformed — not absolute after expand, fallback to central`,
        );
      } else {
        const res = z.string().safeParse(norm);
        if (res.success) out.storeDir = norm;
      }
    }

    if (parsed.autoGitignore !== undefined) {
      const b = parseAutoGitIgnoreRaw(parsed.autoGitignore);
      if (b === undefined) {
        emitPluginNotice(
          `dsh-better-edit: autoGitignore "${parsed.autoGitignore}" invalid — expected true|false, fallback to false`,
        );
      } else {
        const res = z.boolean().safeParse(b);
        if (res.success) out.autoGitignore = b;
      }
    }

    if (parsed.undo_ttl_s !== undefined) {
      const n = Number(parsed.undo_ttl_s);
      const res = z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER).safeParse(n);
      if (res.success) {
        out.undo_ttl_s = n;
      } else {
        emitPluginNotice(
          `dsh-better-edit: undo_ttl_s "${parsed.undo_ttl_s}" invalid — expected int -1 or >=0, fallback to 604800`,
        );
      }
    }

    {
      let rawMaxAge: string | undefined;
      let rawSource: string | undefined;
      if (parsed.storeMaxAgeS !== undefined) {
        rawMaxAge = parsed.storeMaxAgeS;
        rawSource = "storeMaxAgeS";
      } else if (parsed.store_max_age_s !== undefined) {
        rawMaxAge = parsed.store_max_age_s;
        rawSource = "store_max_age_s";
      } else if (parsed.storeMaxAgeDays !== undefined) {
        rawMaxAge = parsed.storeMaxAgeDays;
        rawSource = "storeMaxAgeDays";
      } else if (parsed.store_max_age_days !== undefined) {
        rawMaxAge = parsed.store_max_age_days;
        rawSource = "store_max_age_days";
      }
      if (rawMaxAge !== undefined && rawSource !== undefined) {
        const n = Number(rawMaxAge);
        const isLegacyDays = rawSource === "storeMaxAgeDays" || rawSource === "store_max_age_days";
        if (isLegacyDays) {
          const res = z
            .number()
            .int()
            .min(1)
            .max(Math.floor(Number.MAX_SAFE_INTEGER / 86400))
            .safeParse(n);
          if (res.success) {
            out.storeMaxAgeS = n * 86400;
            emitPluginNotice(
              `dsh-better-edit: ${rawSource} is deprecated — use storeMaxAgeS (seconds) instead; converted ${n} days -> ${n * 86400} seconds`,
            );
          } else {
            emitPluginNotice(
              `dsh-better-edit: ${rawSource} "${rawMaxAge}" invalid — expected int >=1 (days)`,
            );
          }
        } else {
          const res = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).safeParse(n);
          if (res.success) {
            out.storeMaxAgeS = n;
            if (rawSource !== "storeMaxAgeS") {
              emitPluginNotice(
                `dsh-better-edit: ${rawSource} is deprecated — use storeMaxAgeS instead`,
              );
            }
          } else {
            emitPluginNotice(
              `dsh-better-edit: ${rawSource} "${rawMaxAge}" invalid — expected int >=1 (seconds)`,
            );
          }
        }
      }
    }

    if (parsed.autoGuessEncoding !== undefined) {
      const b = parseAutoGitIgnoreRaw(parsed.autoGuessEncoding);
      if (b === undefined)
        emitPluginNotice(
          `dsh-better-edit: autoGuessEncoding "${parsed.autoGuessEncoding}" invalid — expected true|false`,
        );
      else out.autoGuessEncoding = b;
    }
    if (parsed.normalizeToUtf8 !== undefined) {
      const b = parseAutoGitIgnoreRaw(parsed.normalizeToUtf8);
      if (b === undefined)
        emitPluginNotice(
          `dsh-better-edit: normalizeToUtf8 "${parsed.normalizeToUtf8}" invalid — expected true|false`,
        );
      else out.normalizeToUtf8 = b;
    }
    if (parsed.allowEncodingMigration !== undefined) {
      if (isEncodingMigrationConsent(parsed.allowEncodingMigration)) {
        out.allowEncodingMigration = parsed.allowEncodingMigration;
      } else {
        emitPluginNotice(
          `dsh-better-edit: allowEncodingMigration "${parsed.allowEncodingMigration}" invalid — expected refuse|utf8|utf8bom`,
        );
      }
    }
    if (parsed.spanMode !== undefined) {
      const mode = parseSpanMode(parsed.spanMode);
      if (mode === undefined) {
        emitPluginNotice(
          `dsh-better-edit: spanMode "${parsed.spanMode}" invalid — expected hint|strict, fallback to ${SPAN_MODE_DEFAULT}`,
        );
      } else {
        out.spanMode = mode;
      }
    }
    if (parsed.selectionRange !== undefined) {
      const enabled = parseSelectionRange(parsed.selectionRange);
      if (enabled === undefined) {
        emitPluginNotice(
          `dsh-better-edit: selectionRange "${parsed.selectionRange}" invalid — expected true|false, fallback to ${SELECTION_RANGE_DEFAULT}`,
        );
      } else {
        out.selectionRange = enabled;
      }
    }
    if (parsed.supportedEncodings !== undefined) {
      const arr = parseSupportedEncodingsRaw(parsed.supportedEncodings);
      if (arr === undefined)
        emitPluginNotice(
          `dsh-better-edit: supportedEncodings "${parsed.supportedEncodings}" invalid`,
        );
      else out.supportedEncodings = arr;
    }
    if (parsed.eol !== undefined) {
      if (isEolSetting(parsed.eol)) {
        out.eol = parsed.eol;
      } else {
        emitPluginNotice(
          `dsh-better-edit: eol "${parsed.eol}" invalid — expected AUTO|LF|CRLF|CR, fallback to AUTO`,
        );
      }
    }
    if (parsed.janitor !== undefined) {
      const mode = parseJanitorSetting(parsed.janitor);
      if (mode === undefined) {
        emitPluginNotice(
          `dsh-better-edit: janitor "${parsed.janitor}" invalid — expected on|off, fallback to ${JANITOR_DEFAULT}`,
        );
      } else {
        out.janitor = mode;
      }
    }
    if (parsed.janitorIntervalMs !== undefined) {
      const n = parsePositiveInteger(parsed.janitorIntervalMs, JANITOR_INTERVAL_MS_MAX);
      if (n === undefined) {
        emitPluginNotice(
          `dsh-better-edit: janitorIntervalMs "${parsed.janitorIntervalMs}" invalid — expected positive integer ms, fallback to ${JANITOR_INTERVAL_MS_DEFAULT}`,
        );
      } else {
        out.janitorIntervalMs = n;
      }
    }
    if (parsed.janitorBatchSize !== undefined) {
      const n = parsePositiveInteger(parsed.janitorBatchSize, JANITOR_BATCH_SIZE_MAX);
      if (n === undefined) {
        emitPluginNotice(
          `dsh-better-edit: janitorBatchSize "${parsed.janitorBatchSize}" invalid — expected positive integer, fallback to ${JANITOR_BATCH_SIZE_DEFAULT}`,
        );
      } else {
        out.janitorBatchSize = n;
      }
    }
    if (parsed.storeMaxTotalBytes !== undefined) {
      const n = Number(parsed.storeMaxTotalBytes);
      const res = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).safeParse(n);
      if (res.success) {
        out.storeMaxTotalBytes = n;
      } else {
        emitPluginNotice(
          `dsh-better-edit: storeMaxTotalBytes "${parsed.storeMaxTotalBytes}" invalid — expected int >=0`,
        );
      }
    }

    return out;
  } catch (error: unknown) {
    if (errCode(error) === "ENOENT") return {};
    emitPluginNotice(
      `dsh-better-edit: failed to read config yaml ${yamlPath}: ${error instanceof Error ? error.message : String(error)} — fallback to central`,
    );
    return {};
  }
}

function envAdapter(base: StoreConfig): Partial<StoreConfig> {
  const out: Partial<StoreConfig> = {};
  const envStoreDir = process.env.DSH_BETTER_EDIT_STORE_DIR;
  if (envStoreDir !== undefined) {
    const trimmed = envStoreDir.trim();
    if (trimmed.length === 0) {
      emitPluginNotice(
        `dsh-better-edit: DSH_BETTER_EDIT_STORE_DIR empty — fallback to ${base.storeDir}`,
      );
    } else {
      const norm = normalizeStoreDir(trimmed);
      if (norm === undefined) {
        emitPluginNotice(
          `dsh-better-edit: DSH_BETTER_EDIT_STORE_DIR "${envStoreDir}" illegal/malformed — not absolute after expand, fallback to central`,
        );
      } else {
        out.storeDir = norm;
      }
    }
  }

  const envGuess = process.env.DSH_BETTER_EDIT_AUTO_GUESS_ENCODING;
  if (envGuess !== undefined) {
    const b = parseAutoGitIgnoreRaw(envGuess);
    if (b === undefined)
      emitPluginNotice(
        `dsh-better-edit: DSH_BETTER_EDIT_AUTO_GUESS_ENCODING invalid — expected true|false`,
      );
    else out.autoGuessEncoding = b;
  }
  const envNorm = process.env.DSH_BETTER_EDIT_NORMALIZE_TO_UTF8;
  if (envNorm !== undefined) {
    const b = parseAutoGitIgnoreRaw(envNorm);
    if (b === undefined)
      emitPluginNotice(
        `dsh-better-edit: DSH_BETTER_EDIT_NORMALIZE_TO_UTF8 invalid — expected true|false`,
      );
    else out.normalizeToUtf8 = b;
  }
  const envSup = process.env.DSH_BETTER_EDIT_SUPPORTED_ENCODINGS;
  if (envSup !== undefined) {
    const arr = parseSupportedEncodingsRaw(envSup);
    if (arr === undefined)
      emitPluginNotice(`dsh-better-edit: DSH_BETTER_EDIT_SUPPORTED_ENCODINGS invalid`);
    else out.supportedEncodings = arr;
  }
  const envAuto = process.env.DSH_BETTER_EDIT_AUTO_GITIGNORE;
  if (envAuto !== undefined) {
    const b = parseAutoGitIgnoreRaw(envAuto);
    if (b === undefined) {
      emitPluginNotice(
        `dsh-better-edit: DSH_BETTER_EDIT_AUTO_GITIGNORE "${envAuto}" invalid — expected true|false, fallback to ${base.autoGitignore}`,
      );
    } else {
      out.autoGitignore = b;
    }
  }
  const envSpanMode = process.env[SPAN_MODE_ENV_VAR];
  if (envSpanMode !== undefined) {
    const mode = parseSpanMode(envSpanMode);
    if (mode === undefined) {
      emitPluginNotice(
        `dsh-better-edit: ${SPAN_MODE_ENV_VAR} "${envSpanMode}" invalid — expected hint|strict, fallback to ${base.spanMode}`,
      );
    } else {
      out.spanMode = mode;
    }
  }
  const envSelectionRange = process.env[SELECTION_RANGE_ENV_VAR];
  if (envSelectionRange !== undefined) {
    const enabled = parseSelectionRange(envSelectionRange);
    if (enabled === undefined) {
      emitPluginNotice(
        `dsh-better-edit: ${SELECTION_RANGE_ENV_VAR} "${envSelectionRange}" invalid — expected true|false, fallback to ${base.selectionRange}`,
      );
    } else {
      out.selectionRange = enabled;
    }
  }
  const envEol = process.env[EOL_ENV_VAR];
  if (envEol !== undefined) {
    const setting = parseEnvEolSetting(envEol);
    if (setting === undefined) {
      emitPluginNotice(
        `dsh-better-edit: ${EOL_ENV_VAR} "${envEol}" invalid — expected AUTO|LF|CRLF|CR, fallback to ${base.eol}`,
      );
    } else {
      out.eol = setting;
    }
  }
  const envJanitor = process.env[JANITOR_ENV_VAR];
  if (envJanitor !== undefined) {
    const mode = parseJanitorSetting(envJanitor);
    if (mode === undefined) {
      emitPluginNotice(
        `dsh-better-edit: ${JANITOR_ENV_VAR} "${envJanitor}" invalid — expected on|off, fallback to ${base.janitor}`,
      );
    } else {
      out.janitor = mode;
    }
  }
  const envJanitorIntervalMs = process.env[JANITOR_INTERVAL_MS_ENV_VAR];
  if (envJanitorIntervalMs !== undefined) {
    const n = parsePositiveInteger(envJanitorIntervalMs, JANITOR_INTERVAL_MS_MAX);
    if (n === undefined) {
      emitPluginNotice(
        `dsh-better-edit: ${JANITOR_INTERVAL_MS_ENV_VAR} "${envJanitorIntervalMs}" invalid — expected positive integer ms, fallback to ${base.janitorIntervalMs}`,
      );
    } else {
      out.janitorIntervalMs = n;
    }
  }
  const envJanitorBatchSize = process.env[JANITOR_BATCH_SIZE_ENV_VAR];
  if (envJanitorBatchSize !== undefined) {
    const n = parsePositiveInteger(envJanitorBatchSize, JANITOR_BATCH_SIZE_MAX);
    if (n === undefined) {
      emitPluginNotice(
        `dsh-better-edit: ${JANITOR_BATCH_SIZE_ENV_VAR} "${envJanitorBatchSize}" invalid — expected positive integer, fallback to ${base.janitorBatchSize}`,
      );
    } else {
      out.janitorBatchSize = n;
    }
  }
  const envConsent = process.env[ENCODING_MIGRATION_ENV_VAR];
  if (envConsent !== undefined) {
    const consent = parseEnvEncodingMigrationConsent(envConsent);
    if (consent === undefined) {
      emitPluginNotice(
        `dsh-better-edit: ${ENCODING_MIGRATION_ENV_VAR} "${envConsent}" invalid — expected refuse|utf8|utf8bom, fallback to normalizeToUtf8`,
      );
    } else {
      out.allowEncodingMigration = consent;
    }
  }
  return out;
}

function complementMissingFieldsSync(yamlPath: string, yamlPartial: Partial<StoreConfig>): void {
  const missingLines: string[] = [];
  if (yamlPartial.storeDir === undefined) missingLines.push("storeDir: central");
  if (yamlPartial.autoGitignore === undefined) missingLines.push("autoGitignore: false");
  if (yamlPartial.autoGuessEncoding === undefined) missingLines.push("autoGuessEncoding: false");
  if (yamlPartial.normalizeToUtf8 === undefined) missingLines.push("normalizeToUtf8: false");
  if (yamlPartial.supportedEncodings === undefined)
    missingLines.push(`supportedEncodings: [${SUPPORTED_ENCODINGS.join(", ")}]`);
  if (yamlPartial.spanMode === undefined) missingLines.push("spanMode: hint");
  if (yamlPartial.selectionRange === undefined)
    missingLines.push(`selectionRange: ${SELECTION_RANGE_DEFAULT}`);
  if (yamlPartial.undo_ttl_s === undefined) missingLines.push("undo_ttl_s: 604800");
  if (yamlPartial.storeMaxAgeS === undefined) missingLines.push("storeMaxAgeS: 2592000");
  if (yamlPartial.storeMaxTotalBytes === undefined)
    missingLines.push("storeMaxTotalBytes: 524288000");
  if (yamlPartial.eol === undefined) missingLines.push("eol: AUTO");
  if (yamlPartial.janitor === undefined) missingLines.push(`janitor: ${JANITOR_DEFAULT}`);
  if (yamlPartial.janitorIntervalMs === undefined)
    missingLines.push(`janitorIntervalMs: ${JANITOR_INTERVAL_MS_DEFAULT}`);
  if (yamlPartial.janitorBatchSize === undefined)
    missingLines.push(`janitorBatchSize: ${JANITOR_BATCH_SIZE_DEFAULT}`);
  if (missingLines.length === 0) return;
  try {
    const raw = readFileSync(yamlPath, "utf-8");
    const parsed = parseSimpleYaml(raw);
    const stillMissing = missingLines.filter((line) => {
      const key = line.split(":")[0]!.trim();
      return parsed[key] === undefined;
    });
    if (stillMissing.length === 0) return;
    const suffix =
      (raw.endsWith("\n") || raw.length === 0 ? "" : "\n") + stillMissing.join("\n") + "\n";
    appendFileSync(yamlPath, suffix, "utf-8");
  } catch {
    // HACK: ENOENT (file deleted between stat and read) or permission — ignore
  }
}
export function loadConfig(): StoreConfig {
  const yamlPath = configFilePath();
  let mtime: number | undefined;
  try {
    mtime = statSync(yamlPath).mtimeMs;
  } catch {
    // HACK: no yaml file — fall through to defaults/cache miss
  }
  const envStoreDir = process.env.DSH_BETTER_EDIT_STORE_DIR;
  const envGuess = process.env.DSH_BETTER_EDIT_AUTO_GUESS_ENCODING;
  const envNorm = process.env.DSH_BETTER_EDIT_NORMALIZE_TO_UTF8;
  const envSup = process.env.DSH_BETTER_EDIT_SUPPORTED_ENCODINGS;
  const envAuto = process.env.DSH_BETTER_EDIT_AUTO_GITIGNORE;
  const envSpanMode = process.env[SPAN_MODE_ENV_VAR];
  const envEol = process.env[EOL_ENV_VAR];
  const envConsent = process.env[ENCODING_MIGRATION_ENV_VAR];
  const envSelectionRange = process.env[SELECTION_RANGE_ENV_VAR];
  const envJanitor = process.env[JANITOR_ENV_VAR];
  const envJanitorIntervalMs = process.env[JANITOR_INTERVAL_MS_ENV_VAR];
  const envJanitorBatchSize = process.env[JANITOR_BATCH_SIZE_ENV_VAR];

  if (
    cachedConfig !== undefined &&
    cachedMtimeMs === mtime &&
    cachedYamlPath === yamlPath &&
    cachedEnvStoreDir === envStoreDir &&
    cachedEnvAutoGitignore === envAuto &&
    cachedEnvAutoGuessEncoding === envGuess &&
    cachedEnvNormalizeToUtf8 === envNorm &&
    cachedEnvSupportedEncodings === envSup &&
    cachedEnvSpanMode === envSpanMode &&
    cachedEnvEol === envEol &&
    cachedEnvAllowEncodingMigration === envConsent &&
    cachedEnvSelectionRange === envSelectionRange &&
    cachedEnvJanitor === envJanitor &&
    cachedEnvJanitorIntervalMs === envJanitorIntervalMs &&
    cachedEnvJanitorBatchSize === envJanitorBatchSize
  ) {
    return cachedConfig;
  }

  const yamlPartial = fsAdapter();
  if (mtime !== undefined) {
    complementMissingFieldsSync(yamlPath, yamlPartial);
    try {
      mtime = statSync(yamlPath).mtimeMs;
    } catch {
      // HACK: stat raced with a delete/rename; the cached mtime stands
    }
  }
  const envPartial = envAdapter({ ...DEFAULT_CONFIG, ...yamlPartial });
  const merged = { ...DEFAULT_CONFIG, ...yamlPartial, ...envPartial };

  const parsed = StoreConfigSchema.safeParse(merged);
  const cfg = parsed.success ? parsed.data : { ...DEFAULT_CONFIG, ...yamlPartial, ...envPartial };

  if (cfg.storeDir !== "workspace" && cfg.storeDir !== "central") {
    const expanded = expand(cfg.storeDir);
    if (isAbsolute(expanded)) cfg.storeDir = expanded;
    else {
      emitPluginNotice(
        `dsh-better-edit: storeDir "${cfg.storeDir}" illegal/malformed — fallback to central`,
      );
      cfg.storeDir = "central";
    }
  }

  cachedConfig = cfg;
  cachedMtimeMs = mtime;
  cachedYamlPath = yamlPath;
  cachedEnvStoreDir = envStoreDir;
  cachedEnvAutoGitignore = envAuto;
  cachedEnvAutoGuessEncoding = envGuess;
  cachedEnvNormalizeToUtf8 = envNorm;
  cachedEnvSupportedEncodings = envSup;
  cachedEnvSpanMode = envSpanMode;
  cachedEnvEol = envEol;
  cachedEnvAllowEncodingMigration = envConsent;
  cachedEnvSelectionRange = envSelectionRange;
  cachedEnvJanitor = envJanitor;
  cachedEnvJanitorIntervalMs = envJanitorIntervalMs;
  cachedEnvJanitorBatchSize = envJanitorBatchSize;
  return cfg;
}

export function _resetConfigCache(): void {
  cachedConfig = undefined;
  cachedMtimeMs = undefined;
  cachedYamlPath = undefined;
  cachedEnvStoreDir = undefined;
  cachedEnvAutoGitignore = undefined;
  cachedEnvAutoGuessEncoding = undefined;
  cachedEnvNormalizeToUtf8 = undefined;
  cachedEnvSupportedEncodings = undefined;
  cachedEnvSpanMode = undefined;
  cachedEnvEol = undefined;
  cachedEnvAllowEncodingMigration = undefined;
  cachedEnvSelectionRange = undefined;
  cachedEnvJanitor = undefined;
  cachedEnvJanitorIntervalMs = undefined;
  cachedEnvJanitorBatchSize = undefined;
}
