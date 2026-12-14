/**
 * StoreTenancy — deep module owning tenancy (where DB lives).
 * Owns config (yaml+env, validation, fallback, mtime cache), canonical path via
 * CanonicalPath seam, hash/sanitized basename, sidecar, and
 * tenancyFor() → {dir, mode, runtimeDir, canonical}. File-per-workspace
 * central keeps static prepare() and isolated WAL; no PID level.
 * @module dsh-better-edit/store-tenancy
 */
import { basename, dirname, join, parse, resolve as resolvePath } from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { canonicalSync } from "./canonical-path.js";
import { configFilePath, loadConfig } from "./store-config.js";
import { HASH_STORE_VERSION } from "./constants.js";
import { emitPluginNotice } from "./notice-channel.js";

export { loadConfig, _resetConfigCache, expand } from "./store-config.js";
export type { StoreConfig } from "./store-config.js";

export interface Tenancy {
  dir: string;
  mode: "workspace" | "central" | "custom";
  runtimeDir?: string;
  canonical: string;
}

function sanitizedBasename(ws: string): string {
  const base = parse(canonicalSync(ws)).base || "root";
  const sanitized = base.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 32);
  return sanitized.length > 0 ? sanitized : "root";
}

function hash8(ws: string): string {
  const canonical = canonicalSync(ws);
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

export function tenancyFor(cwd?: string): Tenancy {
  if (cwd === undefined) {
    return {
      dir: join(resolveDshHome(), "plugins", "dsh-better-edit"),
      mode: "central",
      canonical: "",
    };
  }
  const cfg = loadConfig();
  const sd = cfg.storeDir;
  if (sd === "workspace") {
    return {
      dir: join(resolvePath(cwd), ".dsh_better_edit"),
      mode: "workspace",
      canonical: canonicalSync(cwd),
    };
  }
  const canonical = canonicalSync(cwd);
  const h = hash8(cwd);
  if (sd === "central") {
    const dir = join(
      resolveDshHome(),
      "plugins",
      "dsh-better-edit",
      "runtime",
      `${sanitizedBasename(cwd)}-${h}`,
    );
    ensureWsPathSidecar(dir, canonical);
    return {
      dir,
      mode: "central",
      runtimeDir: join(resolveDshHome(), "plugins", "dsh-better-edit", "runtime"),
      canonical,
    };
  }
  const dir = join(sd, `${sanitizedBasename(cwd)}-${h}`);
  ensureWsPathSidecar(dir, canonical);
  return { dir, mode: "custom", runtimeDir: sd, canonical };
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
