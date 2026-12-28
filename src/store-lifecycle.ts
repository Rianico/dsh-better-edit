/**
 * StoreLifecycle — deep module owning store lifecycle (central GC + row TTL + WAL).
 *
 * Previously scattered: handleGitPollution + served/undo prune + pruneMissing throttling
 * in hash-store.ts openStore, and runCentralJanitorIfDue throttling in hash-store.ts
 * but scheduled from index.ts apply/session-start. No locality: WAL, TTL, readdir and
 * throttling lived in different places and leaked stores/openings Maps.
 *
 * This module owns lastPruneMsByStore, lastJanitorMs, live-set computation, readdir/stat,
 * and exposes onStoreOpen / onAppStart / onSessionStart / onClose.
 * @module dsh-better-edit/store-lifecycle
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { loadConfig } from "./store-config.js";
import { errCode } from "./utils.js";
import { HASH_STORE_BUSY_TIMEOUT, HASH_STORE_VERSION } from "./constants.js";
import { activeLeaseCutoff } from "./lease-expiry.js";
import {
  isStoreFileName,
  storeFileNameFor,
  storeFileNameVersion,
  storeFileSiblings,
} from "./store-tenancy.js";
import { reportVacuum } from "./snapshot-store/index.js";
import type { VacuumResult } from "./snapshot-store/index.js";
import { emitPluginNotice } from "./notice-channel.js";

/**
 * The store face `onStoreOpen` calls, typed structurally: the handle is a leaf here, and
 * importing the store's own type re-closes the `hash-store ↔ store-lifecycle` cycle.
 */
interface OpenStoreFace {
  pruneUndoOlderThan(ts: number): void;
  pruneMissing(): Promise<void>;
  vacuumSnapshots(): VacuumResult;
}

let lastPruneMsByStore = new Map<string, number>();
let lastJanitorMs = 0;
const PRUNE_THROTTLE_MS = 24 * 60 * 60 * 1000;
const JANITOR_THROTTLE_MS = 24 * 60 * 60 * 1000;

let getStores: (() => Map<string, { path: string }>) | undefined;
let getOpenings: (() => Map<string, Promise<any>>) | undefined;

export function setStoresGetter(
  getS: () => Map<string, { path: string }>,
  getO: () => Map<string, Promise<any>>,
): void {
  getStores = getS;
  getOpenings = getO;
}

const warnedGitWarn = new Set<string>();

function gitignoreHasEntry(ws: string): boolean {
  try {
    const content = readFileSync(join(ws, ".gitignore"), "utf-8");
    return content.split("\n").some((l) => {
      const t = l.trim();
      return (
        t === ".dsh_better_edit" || t === ".dsh_better_edit/" || t.startsWith(".dsh_better_edit/")
      );
    });
  } catch {
    return false;
  }
}

function handleGitPollution(storePath: string): void {
  try {
    const cfg = loadConfig();
    if (cfg.storeDir !== "workspace") return;
    const ws = dirname(dirname(storePath));
    if (!existsSync(join(ws, ".git")) || gitignoreHasEntry(ws)) return;

    if (cfg.autoGitignore) {
      const gitignorePath = join(ws, ".gitignore");
      try {
        if (!existsSync(gitignorePath)) {
          appendFileSync(gitignorePath, ".dsh_better_edit/\n");
        } else {
          const content = readFileSync(gitignorePath, "utf-8");
          const prefix = content.length > 0 && !content.endsWith("\n") ? "\n" : "";
          appendFileSync(gitignorePath, `${prefix}.dsh_better_edit/\n`);
        }
      } catch (error) {
        emitPluginNotice(
          `dsh-better-edit: failed to update .gitignore for ${ws}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return;
    }

    if (warnedGitWarn.has(ws)) return;
    warnedGitWarn.add(ws);
    emitPluginNotice(
      `dsh-better-edit: workspace store at ${ws}/.dsh_better_edit/ not in .gitignore — add ".dsh_better_edit/" to .gitignore or set storeDir: central / autoGitignore: true`,
    );
  } catch (error) {
    emitPluginNotice(
      `dsh-better-edit: handleGitPollution failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

interface StoreDirInfo {
  name: string;
  dir: string;
  mtimeMs: number;
  totalBytes: number;
  live: boolean;
  files: string[];
}

async function readDirStoreFiles(dir: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const files = names
    .filter((name) => storeFileNameVersion(name) !== undefined)
    .map((name) => join(dir, name));
  if (names.includes(".wsPath")) files.push(join(dir, ".wsPath"));
  return files;
}

async function dirBytes(files: string[]): Promise<number> {
  let total = 0;
  for (const file of files) {
    try {
      total += (await stat(file)).size;
    } catch {
      // HACK: a missing WAL/SHM sibling is normal: the file contributes no bytes
    }
  }
  return total;
}

async function checkpointStoreFile(dbPath: string): Promise<void> {
  if (!existsSync(dbPath)) return;
  try {
    const db = new DatabaseSync(dbPath, { timeout: HASH_STORE_BUSY_TIMEOUT });
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch (error) {
      emitPluginNotice(
        `dsh-better-edit: wal_checkpoint failed for ${dbPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      try {
        db.close();
      } catch (error) {
        emitPluginNotice(
          `dsh-better-edit: close failed for ${dbPath}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  } catch (error) {
    emitPluginNotice(
      `dsh-better-edit: checkpoint open failed for ${dbPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function checkpointStores(files: string[]): Promise<void> {
  for (const file of files) {
    if (isStoreFileName(basename(file))) await checkpointStoreFile(file);
  }
}

async function pruneOlderGenerations(
  info: StoreDirInfo,
  overdue: boolean,
  pressure: boolean,
): Promise<void> {
  if (!overdue && !pressure) return;
  const currentName = storeFileNameFor(HASH_STORE_VERSION);
  const older = info.files
    .map((path) => basename(path))
    .filter((name) => isStoreFileName(name) && name !== currentName)
    .map((name) => ({ name, version: storeFileNameVersion(name) }))
    .filter(
      (entry): entry is { name: string; version: number } =>
        typeof entry.version === "number" && entry.version < HASH_STORE_VERSION,
    )
    .sort((a, b) => b.version - a.version);
  for (const { name } of older.slice(1)) {
    const path = join(info.dir, name);
    await checkpointStoreFile(path);
    for (const sibling of storeFileSiblings(path)) {
      try {
        await rm(sibling, { force: true });
      } catch (error) {
        emitPluginNotice(
          `dsh-better-edit: could not prune ${sibling}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}

export async function runCentralJanitorIfDue(): Promise<void> {
  const now = Date.now();
  if (now - lastJanitorMs < JANITOR_THROTTLE_MS) return;
  lastJanitorMs = now;

  let cfg: ReturnType<typeof loadConfig>;
  try {
    cfg = loadConfig();
  } catch (error) {
    emitPluginNotice(
      `dsh-better-edit: loadConfig failed in janitor: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }
  if (cfg.storeDir === "workspace") return;

  const runtimeDir = join(resolveDshHome(), "plugins", "dsh-better-edit", "runtime");
  let entries: string[];
  try {
    entries = await readdir(runtimeDir);
  } catch (error: unknown) {
    if (errCode(error) === "ENOENT") return;
    console.error("central janitor readdir failed:", error);
    return;
  }

  const liveDirs = new Set<string>();
  if (getStores) {
    for (const storePath of getStores().keys()) {
      if (storePath.startsWith(runtimeDir + "/")) {
        const base = storePath.slice(runtimeDir.length + 1).split("/")[0];
        if (base) liveDirs.add(base);
      }
    }
  }
  if (getOpenings) {
    for (const storePath of getOpenings().keys()) {
      if (storePath.startsWith(runtimeDir + "/")) {
        const base = storePath.slice(runtimeDir.length + 1).split("/")[0];
        if (base) liveDirs.add(base);
      }
    }
  }

  const infos: StoreDirInfo[] = [];
  for (const name of entries) {
    const dir = join(runtimeDir, name);
    try {
      const st = await stat(dir);
      if (!st.isDirectory()) continue;
      const files = await readDirStoreFiles(dir);
      infos.push({
        name,
        dir,
        mtimeMs: st.mtimeMs,
        totalBytes: await dirBytes(files),
        live: liveDirs.has(name),
        files,
      });
    } catch (error) {
      emitPluginNotice(
        `dsh-better-edit: stat failed for central dir ${dir}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  infos.sort((a, b) => a.mtimeMs - b.mtimeMs);

  const maxAgeMs = cfg.storeMaxAgeS * 1000;
  const evictable = infos.filter((info) => !info.live);
  const toDelete = evictable.filter((info) => now - info.mtimeMs > maxAgeMs);

  let remaining = evictable.filter((info) => !toDelete.includes(info));
  let currentCount = liveDirs.size + remaining.length + toDelete.length;
  let currentBytes = [...remaining, ...toDelete].reduce((sum, info) => sum + info.totalBytes, 0);

  for (const info of [...remaining].sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    if (currentCount < 100 && currentBytes < cfg.storeMaxTotalBytes) break;
    toDelete.push(info);
    currentCount--;
    currentBytes -= info.totalBytes;
    remaining = remaining.filter((x) => x !== info);
  }

  for (const info of toDelete) {
    try {
      await checkpointStores(info.files);
      await rm(info.dir, { recursive: true, force: true });
    } catch (error) {
      console.error("central janitor delete failed for", info.dir, error);
    }
  }

  const pressure =
    infos.reduce((sum, info) => sum + info.totalBytes, 0) >= cfg.storeMaxTotalBytes ||
    infos.length >= 100;
  for (const info of infos) {
    if (toDelete.includes(info)) continue;
    await pruneOlderGenerations(info, now - info.mtimeMs > maxAgeMs, pressure);
  }
}

export async function onStoreOpen(
  storePath: string,
  stmts: { servedMetaPruneOlderThan: (ts: number) => void },
  store: OpenStoreFace,
): Promise<void> {
  handleGitPollution(storePath);

  try {
    stmts.servedMetaPruneOlderThan(activeLeaseCutoff(Date.now()));
  } catch (error) {
    emitPluginNotice(
      `dsh-better-edit: served prune failed for ${storePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    const cfg = loadConfig();
    if (cfg.undo_ttl_s !== -1) {
      store.pruneUndoOlderThan(Date.now() - cfg.undo_ttl_s * 1000);
    }
  } catch (error) {
    emitPluginNotice(
      `dsh-better-edit: undo prune failed for ${storePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  try {
    const lastPrune = lastPruneMsByStore.get(storePath) ?? 0;
    if (Date.now() - lastPrune > PRUNE_THROTTLE_MS) {
      lastPruneMsByStore.set(storePath, Date.now());
      store.pruneMissing().catch((e) => console.error("pruneMissing failed:", e));
    }
  } catch (error) {
    emitPluginNotice(
      `dsh-better-edit: pruneMissing throttling check failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  try {
    reportVacuum(store.vacuumSnapshots(), `store open ${storePath}`);
  } catch (error) {
    emitPluginNotice(
      `dsh-better-edit: snapshot vacuum failed at store open for ${storePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function onAppStart(): Promise<void> {
  await runCentralJanitorIfDue();
}

export async function onSessionStart(): Promise<void> {
  await runCentralJanitorIfDue();
}

export function _resetLifecycleForTests(): void {
  lastPruneMsByStore = new Map<string, number>();
  lastJanitorMs = 0;
  warnedGitWarn.clear();
}
