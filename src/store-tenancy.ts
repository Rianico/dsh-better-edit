/**
 * StoreTenancy — deep module owning tenancy (where DB lives).
 * Owns config (yaml+env, validation, fallback, mtime cache), canonical path via
 * CanonicalPath seam, hash/sanitized basename, sidecar, and
 * tenancyFor() → {dir, mode, runtimeDir, canonical}. File-per-workspace
 * central keeps static prepare() and isolated WAL; no PID level.
 * @module dsh-better-edit/store-tenancy
 */
import { basename, dirname, join, parse, resolve as resolvePath } from "node:path";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { canonicalSync } from "./canonical-path.js";
import { configFilePath, loadConfig, type StoreConfig } from "./store-config.js";
import { HASH_STORE_VERSION, MAX_TENANCY_MEMO_ENTRIES, TENANCY_MEMO_TTL_MS } from "./constants.js";
import { emitPluginNotice } from "./notice-channel.js";
import { errCode } from "./utils.js";

export { loadConfig, _resetConfigCache, expand } from "./store-config.js";
export type { StoreConfig } from "./store-config.js";

export interface Tenancy {
  dir: string;
  mode: "workspace" | "central" | "custom";
  runtimeDir?: string;
  canonical: string;
}

function sanitizedBasename(canonical: string): string {
  const base = parse(canonical).base || "root";
  const sanitized = base.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 32);
  return sanitized.length > 0 ? sanitized : "root";
}

function hash8(canonical: string): string {
  return createHash("sha1").update(canonical).digest("hex").slice(0, 8);
}

function ensureWsPathSidecar(dir: string, canonicalWs: string): void {
  try {
    const wsPathFile = join(dir, ".wsPath");
    if (existsSync(wsPathFile)) {
      const existing = readFileSync(wsPathFile, "utf-8").trim();
      if (existing !== canonicalWs) {
        emitPluginNotice(
          `dsh-better-edit: central store collision for ${dir}: stored wsPath "${existing}" != current "${canonicalWs}" — keeping existing, hash collision risk`,
        );
      }
      return;
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(wsPathFile, `${canonicalWs}\n`, "utf-8");
  } catch {
    // HACK: best-effort, never throw at path resolution
  }
}

export interface TenancyStatRead {
  readonly dev: number;
  readonly ino: number;
}

export interface TenancyMemoOptions {
  canonical?: (path: string) => string;
  statSync?: (path: string) => TenancyStatRead;
  now?: () => number;
}

type TenancyIdentity = { kind: "missing" } | { kind: "stat"; dev: number; ino: number };

interface TenancyMemoEntry {
  tenancy: Tenancy;
  identity: TenancyIdentity;
  cfg: StoreConfig;
  dshHome: string;
  filledAt: number;
}

const tenancyMemo = new Map<string, TenancyMemoEntry>();
let testMemoOptions: TenancyMemoOptions | undefined;

/** Test-only seam: production never sets it, so the default adapters and clock stay untouched. */
export function setTenancyMemoOptionsForTests(options?: TenancyMemoOptions): void {
  testMemoOptions = options;
}

export function resetTenancyMemoForTests(): void {
  tenancyMemo.clear();
}

function canonicalFor(path: string): string {
  const injected = testMemoOptions?.canonical;
  return injected === undefined ? canonicalSync(path) : injected(path);
}

function statFor(path: string): TenancyStatRead {
  const injected = testMemoOptions?.statSync;
  return injected === undefined ? statSync(path) : injected(path);
}

function memoNow(): number {
  const injected = testMemoOptions?.now;
  return injected === undefined ? Date.now() : injected();
}

function readTenancyIdentity(path: string): TenancyIdentity | undefined {
  try {
    const stats = statFor(path);
    return { kind: "stat", dev: stats.dev, ino: stats.ino };
  } catch (error: unknown) {
    return errCode(error) === "ENOENT" ? { kind: "missing" } : undefined;
  }
}

function identitiesMatch(cached: TenancyIdentity, fresh: TenancyIdentity): boolean {
  if (cached.kind === "missing" || fresh.kind === "missing") {
    return cached.kind === fresh.kind;
  }
  return cached.dev === fresh.dev && cached.ino === fresh.ino;
}

function insertTenancyMemo(key: string, entry: TenancyMemoEntry): void {
  tenancyMemo.delete(key);
  tenancyMemo.set(key, entry);
  while (tenancyMemo.size > MAX_TENANCY_MEMO_ENTRIES) {
    const oldest = tenancyMemo.keys().next();
    if (oldest.done) break;
    tenancyMemo.delete(oldest.value);
  }
}

function buildTenancy(
  lexical: string,
  canonical: string,
  cfg: StoreConfig,
  dshHome: string,
): Tenancy {
  const sd = cfg.storeDir;
  if (sd === "workspace") {
    return {
      dir: join(lexical, ".dsh_better_edit"),
      mode: "workspace",
      canonical,
    };
  }
  const suffix = `${sanitizedBasename(canonical)}-${hash8(canonical)}`;
  if (sd === "central") {
    const runtimeDir = join(dshHome, "plugins", "dsh-better-edit", "runtime");
    return { dir: join(runtimeDir, suffix), mode: "central", runtimeDir, canonical };
  }
  return { dir: join(sd, suffix), mode: "custom", runtimeDir: sd, canonical };
}

function finalizeTenancy(tenancy: Tenancy): Tenancy {
  if (tenancy.mode !== "workspace") ensureWsPathSidecar(tenancy.dir, tenancy.canonical);
  return { ...tenancy };
}

export function tenancyFor(cwd?: string): Tenancy {
  if (cwd === undefined) {
    return {
      dir: join(resolveDshHome(), "plugins", "dsh-better-edit"),
      mode: "central",
      canonical: "",
    };
  }
  const cfg = loadConfig();
  const lexical = resolvePath(cwd);
  const dshHome = resolveDshHome();
  const currentTime = memoNow();
  const cached = tenancyMemo.get(lexical);
  if (cached !== undefined) {
    if (
      currentTime - cached.filledAt <= TENANCY_MEMO_TTL_MS &&
      cached.cfg === cfg &&
      cached.dshHome === dshHome
    ) {
      const freshIdentity = readTenancyIdentity(lexical);
      if (freshIdentity !== undefined && identitiesMatch(cached.identity, freshIdentity)) {
        return finalizeTenancy(cached.tenancy);
      }
    }
    tenancyMemo.delete(lexical);
  }
  const identity = readTenancyIdentity(lexical);
  const canonical = canonicalFor(lexical);
  const tenancy = buildTenancy(lexical, canonical, cfg, dshHome);
  if (identity !== undefined) {
    insertTenancyMemo(lexical, { tenancy, identity, cfg, dshHome, filledAt: currentTime });
  }
  return finalizeTenancy(tenancy);
}

export function configDir(cwd?: string): string {
  return tenancyFor(cwd).dir;
}

/**
 * The store's report identity: the tenancy directory's name, never an absolute path. Central and
 * custom stores are phrased `<name>-<hash8>`, so the token names the workspace; a workspace-mode
 * store's directory is the fixed `.dsh_better_edit`, so two such stores in one process share the
 * token. Pure and non-throwing for any path the store opener can produce.
 */
export function storeIdentityFor(storePath: string): string {
  return basename(dirname(storePath));
}

const STORE_FILE_NAME_RE = /^hash-store(?:-v(\d+))?\.sqlite(?:-(wal|shm|journal))?$/;

/** The generation file name one schema version owns (`hash-store-v<version>.sqlite`). */
export function storeFileNameFor(version: number): string {
  if (!Number.isInteger(version) || version < 1) {
    throw new Error(`invalid store schema version for a file name: ${String(version)}`);
  }
  return `hash-store-v${version}.sqlite`;
}

/** The pre-versioning file name; a still-running old build owns it. */
export function unversionedStoreFileName(): string {
  return "hash-store.sqlite";
}

/** Parse a store file (or sidecar) name: its generation version, `"legacy"`, or undefined. */
export function storeFileNameVersion(name: string): number | "legacy" | undefined {
  const match = STORE_FILE_NAME_RE.exec(name);
  if (match === null) return undefined;
  return match[1] === undefined ? "legacy" : Number(match[1]);
}

/** True only for a generation file itself, never for its `-wal`/`-shm`/`-journal` sidecars. */
export function isStoreFileName(name: string): boolean {
  const match = STORE_FILE_NAME_RE.exec(name);
  return match !== null && match[2] === undefined;
}

/** The file plus every sidecar SQLite may hold open beside it. */
export function storeFileSiblings(path: string): string[] {
  return [path, `${path}-wal`, `${path}-shm`, `${path}-journal`];
}

/** The plugin's config.yaml under the resolved harness home (the same file `loadConfig` reads). */
export function storeConfigFilePath(): string {
  return configFilePath();
}

export function hashStorePath(cwd?: string): string {
  return join(tenancyFor(cwd).dir, storeFileNameFor(HASH_STORE_VERSION));
}

export function unversionedStorePath(cwd?: string): string {
  return join(tenancyFor(cwd).dir, unversionedStoreFileName());
}

export function hashStoreDir(cwd?: string): string {
  return tenancyFor(cwd).dir;
}

export function legacyHashStorePath(cwd?: string): string {
  if (cwd === undefined)
    return join(resolveDshHome(), "plugins", "dsh-better-edit", "hash-store.json");
  return join(resolvePath(cwd), ".dsh_better_edit", "hash-store.json");
}
