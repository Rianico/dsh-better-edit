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
  type EncodingMigrationConsent,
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

function parseBooleanRaw(v: string): boolean | undefined {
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

/** Legacy `storeMaxAgeS` spellings, in precedence order after the primary key. */
interface LegacyStoreMaxAgeAlias {
  yamlKey: string;
  unit: "seconds" | "days";
}

/**
 * One key's complete declaration: schema, parsers, notices, and the
 * default-YAML/complement rendering. Adding a key is adding one entry here.
 */
interface StoreConfigKeyDecl<V> {
  schema: z.ZodType<V, any>;
  parseFs: (raw: string) => V | undefined;
  parseEnv?: (raw: string) => V | undefined;
  envVar?: string;
  fsInvalidNotice?: (raw: string) => string;
  envInvalidNotice?: (raw: string, base: Readonly<Record<string, unknown>>) => string;
  complement?: boolean;
  yamlComments: string;
  yamlLine?: string;
  yamlOrder: number;
  yamlBlankBefore?: boolean;
  aliases?: readonly LegacyStoreMaxAgeAlias[];
}

function parseBoundedIntRaw(raw: string, min: number, max: number): number | undefined {
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : undefined;
}

const STORE_CONFIG_DECLS = {
  storeDir: {
    schema: z
      .string()
      .default("central")
      .transform((v) => normalizeStoreDir(v) ?? "central"),
    parseFs: normalizeStoreDir,
    parseEnv: (raw: string): string | undefined => {
      const trimmed = raw.trim();
      return trimmed.length === 0 ? undefined : normalizeStoreDir(trimmed);
    },
    envVar: "DSH_BETTER_EDIT_STORE_DIR",
    fsInvalidNotice: (raw: string) =>
      `dsh-better-edit: storeDir "${raw}" illegal/malformed — not absolute after expand, fallback to central`,
    envInvalidNotice: (raw: string, base: Readonly<Record<string, unknown>>) =>
      raw.trim().length === 0
        ? `dsh-better-edit: DSH_BETTER_EDIT_STORE_DIR empty — fallback to ${base.storeDir}`
        : `dsh-better-edit: DSH_BETTER_EDIT_STORE_DIR "${raw}" illegal/malformed — not absolute after expand, fallback to central`,
    yamlComments:
      '# where the store lives: "central" (default, in $DSH_HOME/.../runtime/<name>-<hash8>/) | "workspace" (legacy <ws>/.dsh_better_edit/) | "/abs/path" (custom root)',
    yamlOrder: 1,
    yamlBlankBefore: true,
  },
  autoGitignore: {
    schema: z.boolean().default(false),
    parseFs: parseBooleanRaw,
    envVar: "DSH_BETTER_EDIT_AUTO_GITIGNORE",
    fsInvalidNotice: (raw: string) =>
      `dsh-better-edit: autoGitignore "${raw}" invalid — expected true|false, fallback to false`,
    envInvalidNotice: (raw: string, base: Readonly<Record<string, unknown>>) =>
      `dsh-better-edit: DSH_BETTER_EDIT_AUTO_GITIGNORE "${raw}" invalid — expected true|false, fallback to ${base.autoGitignore}`,
    yamlComments:
      '# workspace only: when .git exists but .gitignore lacks .dsh_better_edit/, true = auto-append ".dsh_better_edit/", false = warn once',
    yamlOrder: 2,
    yamlBlankBefore: true,
  },
  autoGuessEncoding: {
    schema: z.boolean().default(false),
    parseFs: parseBooleanRaw,
    envVar: "DSH_BETTER_EDIT_AUTO_GUESS_ENCODING",
    fsInvalidNotice: (raw: string) =>
      `dsh-better-edit: autoGuessEncoding "${raw}" invalid — expected true|false`,
    envInvalidNotice: () =>
      `dsh-better-edit: DSH_BETTER_EDIT_AUTO_GUESS_ENCODING invalid — expected true|false`,
    yamlComments: `# encoding: deterministic BOM→UTF-8 first, guessing only when autoGuessEncoding:true
# when true, FS_NOT_TEXT scores supportedEncodings and surfaces top-3 previews for model pick`,
    yamlOrder: 3,
    yamlBlankBefore: true,
  },
  normalizeToUtf8: {
    schema: z.boolean().default(false),
    parseFs: parseBooleanRaw,
    envVar: "DSH_BETTER_EDIT_NORMALIZE_TO_UTF8",
    fsInvalidNotice: (raw: string) =>
      `dsh-better-edit: normalizeToUtf8 "${raw}" invalid — expected true|false`,
    envInvalidNotice: () =>
      `dsh-better-edit: DSH_BETTER_EDIT_NORMALIZE_TO_UTF8 invalid — expected true|false`,
    yamlComments:
      '# legacy spelling for the migration consent below: true = "utf8" (no BOM); kept for existing configs',
    yamlOrder: 4,
  },
  allowEncodingMigration: {
    schema: z.enum(ENCODING_MIGRATION_CONSENTS).optional(),
    parseFs: (raw: string): EncodingMigrationConsent | undefined =>
      isEncodingMigrationConsent(raw) ? raw : undefined,
    parseEnv: parseEnvEncodingMigrationConsent,
    envVar: ENCODING_MIGRATION_ENV_VAR,
    fsInvalidNotice: (raw: string) =>
      `dsh-better-edit: allowEncodingMigration "${raw}" invalid — expected refuse|utf8|utf8bom`,
    envInvalidNotice: (raw: string) =>
      `dsh-better-edit: ${ENCODING_MIGRATION_ENV_VAR} "${raw}" invalid — expected refuse|utf8|utf8bom, fallback to normalizeToUtf8`,
    complement: false,
    yamlComments: `# encoding migration consent (supported): refuse (default) | utf8 | utf8bom
# utf8 = convert a legacy file to UTF-8 without a BOM; utf8bom = convert and write one leading UTF-8 BOM (BOM-aware readers decode it as UTF-8)
# left commented out on purpose: an explicit value outranks the legacy normalizeToUtf8 spelling above`,
    yamlLine: "# allowEncodingMigration: refuse",
    yamlOrder: 5,
  },
  supportedEncodings: {
    schema: z.array(z.string()).default([...SUPPORTED_ENCODINGS]),
    parseFs: parseSupportedEncodingsRaw,
    envVar: "DSH_BETTER_EDIT_SUPPORTED_ENCODINGS",
    fsInvalidNotice: (raw: string) => `dsh-better-edit: supportedEncodings "${raw}" invalid`,
    envInvalidNotice: () => `dsh-better-edit: DSH_BETTER_EDIT_SUPPORTED_ENCODINGS invalid`,
    yamlComments: "# allowlist scored for top-3 previews when autoGuessEncoding:true",
    yamlOrder: 6,
  },
  spanMode: {
    schema: z.enum(["hint", "strict"]).default(SPAN_MODE_DEFAULT),
    parseFs: parseSpanMode,
    envVar: SPAN_MODE_ENV_VAR,
    fsInvalidNotice: (raw: string) =>
      `dsh-better-edit: spanMode "${raw}" invalid — expected hint|strict, fallback to ${SPAN_MODE_DEFAULT}`,
    envInvalidNotice: (raw: string, base: Readonly<Record<string, unknown>>) =>
      `dsh-better-edit: ${SPAN_MODE_ENV_VAR} "${raw}" invalid — expected hint|strict, fallback to ${base.spanMode}`,
    yamlComments: `# served-span policy for edit payloads: "hint" (default; disclose a replaced unserved interior) |
# "strict" (refuse before any write — audit/CI)`,
    yamlOrder: 7,
    yamlBlankBefore: true,
  },
  selectionRange: {
    schema: z.boolean().default(SELECTION_RANGE_DEFAULT),
    parseFs: parseSelectionRange,
    envVar: SELECTION_RANGE_ENV_VAR,
    fsInvalidNotice: (raw: string) =>
      `dsh-better-edit: selectionRange "${raw}" invalid — expected true|false, fallback to ${SELECTION_RANGE_DEFAULT}`,
    envInvalidNotice: (raw: string, base: Readonly<Record<string, unknown>>) =>
      `dsh-better-edit: ${SELECTION_RANGE_ENV_VAR} "${raw}" invalid — expected true|false, fallback to ${base.selectionRange}`,
    yamlComments: `# selection-range note: true (default) prints one leading ◤ line naming what encloses a windowed
# served read; false silences it without touching outline mode`,
    yamlOrder: 8,
    yamlBlankBefore: true,
  },
  undo_ttl_s: {
    schema: z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER).default(604800),
    parseFs: (raw: string) => parseBoundedIntRaw(raw, -1, Number.MAX_SAFE_INTEGER),
    fsInvalidNotice: (raw: string) =>
      `dsh-better-edit: undo_ttl_s "${raw}" invalid — expected int -1 or >=0, fallback to 604800`,
    yamlComments: "# undo history TTL in seconds; -1 = keep forever (default 604800 = 7 days)",
    yamlOrder: 10,
    yamlBlankBefore: true,
  },
  storeMaxAgeS: {
    schema: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).default(2592000),
    parseFs: (raw: string) => parseBoundedIntRaw(raw, 1, Number.MAX_SAFE_INTEGER),
    fsInvalidNotice: (raw: string) =>
      `dsh-better-edit: storeMaxAgeS "${raw}" invalid — expected int >=1 (seconds)`,
    yamlComments:
      "# central janitor: max idle age in seconds before evicting runtime/<name>-<hash8>/ (default 2592000 = 30 days)",
    yamlOrder: 11,
    yamlBlankBefore: true,
    aliases: [
      { yamlKey: "store_max_age_s", unit: "seconds" },
      { yamlKey: "storeMaxAgeDays", unit: "days" },
      { yamlKey: "store_max_age_days", unit: "days" },
    ],
  },
  storeMaxTotalBytes: {
    schema: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(524288000),
    parseFs: (raw: string) => parseBoundedIntRaw(raw, 0, Number.MAX_SAFE_INTEGER),
    fsInvalidNotice: (raw: string) =>
      `dsh-better-edit: storeMaxTotalBytes "${raw}" invalid — expected int >=0`,
    yamlComments:
      "# central janitor: max total bytes under runtime/ before LRU eviction (default 524288000 = 500 MB)",
    yamlOrder: 12,
    yamlBlankBefore: true,
  },
  eol: {
    schema: z.enum(EOL_SETTINGS).default(EOL_DEFAULT),
    parseFs: (raw: string): EolSetting | undefined => (isEolSetting(raw) ? raw : undefined),
    parseEnv: parseEnvEolSetting,
    envVar: EOL_ENV_VAR,
    fsInvalidNotice: (raw: string) =>
      `dsh-better-edit: eol "${raw}" invalid — expected AUTO|LF|CRLF|CR, fallback to ${EOL_DEFAULT}`,
    envInvalidNotice: (raw: string, base: Readonly<Record<string, unknown>>) =>
      `dsh-better-edit: ${EOL_ENV_VAR} "${raw}" invalid — expected AUTO|LF|CRLF|CR, fallback to ${base.eol}`,
    yamlComments: `# line ending a write uses: AUTO = the file's dominant terminator, else the system one | LF | CRLF | CR
# cross-platform repos relying on .gitattributes: prefer LF`,
    yamlOrder: 9,
    yamlBlankBefore: true,
  },
  janitor: {
    schema: z.enum(JANITOR_SETTINGS).default(JANITOR_DEFAULT),
    parseFs: parseJanitorSetting,
    envVar: JANITOR_ENV_VAR,
    fsInvalidNotice: (raw: string) =>
      `dsh-better-edit: janitor "${raw}" invalid — expected on|off, fallback to ${JANITOR_DEFAULT}`,
    envInvalidNotice: (raw: string, base: Readonly<Record<string, unknown>>) =>
      `dsh-better-edit: ${JANITOR_ENV_VAR} "${raw}" invalid — expected on|off, fallback to ${base.janitor}`,
    yamlComments:
      "# per-store janitor pass: on (default) sweeps expired/foreign/dangling rows in bounded batches when due | off never runs it",
    yamlOrder: 13,
    yamlBlankBefore: true,
  },
  janitorIntervalMs: {
    schema: z
      .number()
      .int()
      .min(1)
      .max(JANITOR_INTERVAL_MS_MAX)
      .default(JANITOR_INTERVAL_MS_DEFAULT),
    parseFs: (raw: string) => parsePositiveInteger(raw, JANITOR_INTERVAL_MS_MAX),
    envVar: JANITOR_INTERVAL_MS_ENV_VAR,
    fsInvalidNotice: (raw: string) =>
      `dsh-better-edit: janitorIntervalMs "${raw}" invalid — expected positive integer ms, fallback to ${JANITOR_INTERVAL_MS_DEFAULT}`,
    envInvalidNotice: (raw: string, base: Readonly<Record<string, unknown>>) =>
      `dsh-better-edit: ${JANITOR_INTERVAL_MS_ENV_VAR} "${raw}" invalid — expected positive integer ms, fallback to ${base.janitorIntervalMs}`,
    yamlComments:
      "# per-store janitor cadence in milliseconds; a completed pass stamps the store meta map and the next pass is due this long after it (default 86400000 = 24h)",
    yamlOrder: 14,
    yamlBlankBefore: true,
  },
  janitorBatchSize: {
    schema: z.number().int().min(1).max(JANITOR_BATCH_SIZE_MAX).default(JANITOR_BATCH_SIZE_DEFAULT),
    parseFs: (raw: string) => parsePositiveInteger(raw, JANITOR_BATCH_SIZE_MAX),
    envVar: JANITOR_BATCH_SIZE_ENV_VAR,
    fsInvalidNotice: (raw: string) =>
      `dsh-better-edit: janitorBatchSize "${raw}" invalid — expected positive integer, fallback to ${JANITOR_BATCH_SIZE_DEFAULT}`,
    envInvalidNotice: (raw: string, base: Readonly<Record<string, unknown>>) =>
      `dsh-better-edit: ${JANITOR_BATCH_SIZE_ENV_VAR} "${raw}" invalid — expected positive integer, fallback to ${base.janitorBatchSize}`,
    yamlComments:
      "# per-store janitor batch size: max rows deleted per statement loop, bounding write-lock hold time (default 64)",
    yamlOrder: 15,
    yamlBlankBefore: true,
  },
};

type DeclValue<D> = D extends StoreConfigKeyDecl<infer V> ? V : never;

export type StoreConfig = {
  [K in keyof typeof STORE_CONFIG_DECLS]: DeclValue<(typeof STORE_CONFIG_DECLS)[K]>;
};

type StoreConfigKey = keyof StoreConfig;
type AnyStoreConfigDecl = StoreConfigKeyDecl<StoreConfig[StoreConfigKey]>;

const DECL_ENTRIES = Object.entries(STORE_CONFIG_DECLS) as Array<
  readonly [StoreConfigKey, AnyStoreConfigDecl]
>;

const StoreConfigSchema = z.object(
  Object.fromEntries(DECL_ENTRIES.map(([key, decl]) => [key, decl.schema])) as {
    [K in StoreConfigKey]: z.ZodType<StoreConfig[K], any>;
  },
);

const DEFAULT_CONFIG: StoreConfig = StoreConfigSchema.parse({}) as StoreConfig;

function formatConfigValue(value: unknown): string {
  return Array.isArray(value) ? `[${value.join(", ")}]` : String(value);
}

let cachedConfig: StoreConfig | undefined;
let cachedMtimeMs: number | undefined;
let cachedYamlPath: string | undefined;
let cachedEnvSnapshot: Record<string, string | undefined> | undefined;

function envSnapshot(): Record<string, string | undefined> {
  const snapshot: Record<string, string | undefined> = {};
  for (const [key, decl] of DECL_ENTRIES) {
    if (decl.envVar !== undefined) snapshot[key] = process.env[decl.envVar];
  }
  return snapshot;
}

function envSnapshotMatches(snapshot: Record<string, string | undefined>): boolean {
  return DECL_ENTRIES.every(
    ([key, decl]) => decl.envVar === undefined || cachedEnvSnapshot?.[key] === snapshot[key],
  );
}

export function configFilePath(): string {
  return join(resolveDshHome(), "plugins", "dsh-better-edit", "config.yaml");
}

/** Default config.yaml content with comments — generated when the file does not exist. */
export const DEFAULT_CONFIG_YAML =
  [
    "# dsh-better-edit config",
    "# Location: $DSH_HOME/plugins/dsh-better-edit/config.yaml",
    "# Docs: https://github.com/Rianico/dsh-better-edit#configuration",
    "# Generated with defaults on first load — edit or delete freely.",
    "# DB files are disposable caches — safe to delete, rebuilt on next `read`.",
  ].join("\n") +
  "\n" +
  [...DECL_ENTRIES]
    .sort((a, b) => a[1].yamlOrder - b[1].yamlOrder)
    .map(
      ([key, decl]) =>
        `${decl.yamlBlankBefore ? "\n" : ""}${decl.yamlComments}\n${decl.yamlLine ?? `${key}: ${formatConfigValue(DEFAULT_CONFIG[key])}`}`,
    )
    .join("\n") +
  "\n";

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

/**
 * The one legacy-alias exception: `storeMaxAgeS` still honours its seconds
 * and days spellings, in the precedence declared on its table entry.
 */
function applyStoreMaxAgeAliases(
  parsed: Record<string, string>,
  key: StoreConfigKey,
  decl: AnyStoreConfigDecl,
  out: Record<string, unknown>,
): void {
  const sources = [
    { yamlKey: key, unit: "seconds" as const, primary: true },
    ...(decl.aliases ?? []).map((alias) => ({ ...alias, primary: false })),
  ];
  const source = sources.find((candidate) => parsed[candidate.yamlKey] !== undefined);
  if (source === undefined) return;
  const rawValue = parsed[source.yamlKey]!;
  if (source.primary) {
    const value = decl.parseFs(rawValue);
    if (value === undefined) {
      if (decl.fsInvalidNotice !== undefined) emitPluginNotice(decl.fsInvalidNotice(rawValue));
    } else {
      out[key] = value;
    }
    return;
  }
  const n = Number(rawValue);
  const max =
    source.unit === "days" ? Math.floor(Number.MAX_SAFE_INTEGER / 86400) : Number.MAX_SAFE_INTEGER;
  if (!Number.isInteger(n) || n < 1 || n > max) {
    emitPluginNotice(
      `dsh-better-edit: ${source.yamlKey} "${rawValue}" invalid — expected int >=1 (${source.unit})`,
    );
    return;
  }
  if (source.unit === "days") {
    out[key] = n * 86400;
    emitPluginNotice(
      `dsh-better-edit: ${source.yamlKey} is deprecated — use storeMaxAgeS (seconds) instead; converted ${n} days -> ${n * 86400} seconds`,
    );
  } else {
    out[key] = n;
    emitPluginNotice(`dsh-better-edit: ${source.yamlKey} is deprecated — use storeMaxAgeS instead`);
  }
}

function fsAdapter(): Partial<StoreConfig> {
  const yamlPath = configFilePath();
  try {
    const raw = readFileSync(yamlPath, "utf-8");
    const parsed = parseSimpleYaml(raw);
    const out: Partial<StoreConfig> = {};
    const record = out as Record<string, unknown>;
    for (const [key, decl] of DECL_ENTRIES) {
      if (decl.aliases !== undefined) {
        applyStoreMaxAgeAliases(parsed, key, decl, record);
        continue;
      }
      const rawValue = parsed[key];
      if (rawValue === undefined) continue;
      const value = decl.parseFs(rawValue);
      if (value === undefined) {
        if (decl.fsInvalidNotice !== undefined) emitPluginNotice(decl.fsInvalidNotice(rawValue));
      } else {
        record[key] = value;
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
  const record = out as Record<string, unknown>;
  for (const [key, decl] of DECL_ENTRIES) {
    if (decl.envVar === undefined) continue;
    const rawValue = process.env[decl.envVar];
    if (rawValue === undefined) continue;
    const value = (decl.parseEnv ?? decl.parseFs)(rawValue);
    if (value === undefined) {
      if (decl.envInvalidNotice !== undefined)
        emitPluginNotice(decl.envInvalidNotice(rawValue, base));
    } else {
      record[key] = value;
    }
  }
  return out;
}

function complementMissingFieldsSync(yamlPath: string, yamlPartial: Partial<StoreConfig>): void {
  const missingLines = DECL_ENTRIES.filter(
    ([key, decl]) => decl.complement !== false && yamlPartial[key] === undefined,
  ).map(([key]) => `${key}: ${formatConfigValue(DEFAULT_CONFIG[key])}`);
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
  const snapshot = envSnapshot();

  if (
    cachedConfig !== undefined &&
    cachedMtimeMs === mtime &&
    cachedYamlPath === yamlPath &&
    envSnapshotMatches(snapshot)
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
  cachedEnvSnapshot = snapshot;
  return cfg;
}

export function _resetConfigCache(): void {
  cachedConfig = undefined;
  cachedMtimeMs = undefined;
  cachedYamlPath = undefined;
  cachedEnvSnapshot = undefined;
}
