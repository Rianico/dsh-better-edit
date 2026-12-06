/**
 * StoreAdoption — copy-forward when this build's generation file is absent.
 *
 * The source is snapshotted with `VACUUM INTO` into a temp beside the destination, installed
 * no-clobber, then opened and migrated forward in place. The source is never renamed,
 * rewritten, migrated, or deleted, so a rollback still finds its pre-upgrade store. A failed
 * probe or snapshot skips to the next candidate; when every source fails the caller creates
 * an empty current-generation store. Ref: docs/adr/0062-versioned-store-files.md
 */
import { existsSync, linkSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HASH_STORE_BUSY_TIMEOUT, HASH_STORE_VERSION } from "./constants.js";
import { isStoreFileName, storeFileNameVersion } from "./store-tenancy.js";
import { errCode } from "./utils.js";

/**
 * Read-only probe of the store's schema stamp. Safe on a store whose schema
 * we do not own: two SELECTs, no DDL, no PRAGMA, no run(). Returns undefined
 * when the meta table or the version row is absent, or when the value does
 * not parse as a base-10 integer. Probe errors propagate — a malformed meta
 * is genuine corruption and must keep flowing to the corruption path.
 */
export function storedVersion(db: DatabaseSync): number | undefined {
  const metaRow = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
    .get() as { name?: string } | undefined;
  if (metaRow === undefined) return undefined;
  const versionRow = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
    | { value?: string }
    | undefined;
  if (versionRow?.value === undefined) return undefined;
  const parsed = Number.parseInt(versionRow.value, 10);
  return Number.isInteger(parsed) ? parsed : undefined;
}

interface Candidate {
  path: string;
  version: number | "legacy";
  mtimeMs: number;
}

interface EligibleCandidate extends Candidate {
  stamp: number | undefined;
}

function listStoreCandidates(dir: string, destination: string): Candidate[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const candidates: Candidate[] = [];
  for (const name of names) {
    if (!isStoreFileName(name)) continue;
    const version = storeFileNameVersion(name);
    if (version === undefined) continue;
    const path = join(dir, name);
    if (path === destination) continue;
    try {
      candidates.push({ path, version, mtimeMs: statSync(path).mtimeMs });
    } catch {
      // HACK: a candidate that vanished between readdir and stat is simply not adoptable
    }
  }
  return candidates;
}

function probeStamp(path: string): number | undefined {
  const probe = new DatabaseSync(path, { readOnly: true, timeout: HASH_STORE_BUSY_TIMEOUT });
  try {
    return storedVersion(probe);
  } finally {
    probe.close();
  }
}

/**
 * Every manageable source, highest first. A source stamped newer than this build is not
 * adoption material (that is what the versioned path's refusal protects); a legacy file is
 * considered only when no versioned generation qualifies.
 */
function selectAdoptionSources(candidates: Candidate[]): EligibleCandidate[] {
  const eligible: EligibleCandidate[] = [];
  for (const candidate of candidates) {
    try {
      const stamp = probeStamp(candidate.path);
      if (stamp !== undefined && stamp > HASH_STORE_VERSION) continue;
      eligible.push({ ...candidate, stamp });
    } catch {
      // HACK: an unreadable or malformed candidate is skipped; adoption never fails the open
    }
  }
  const versioned = eligible.filter((candidate) => candidate.version !== "legacy");
  const pool = versioned.length > 0 ? versioned : eligible;
  return pool.sort((a, b) => {
    const stampA = a.stamp ?? -1;
    const stampB = b.stamp ?? -1;
    if (stampA !== stampB) return stampB - stampA;
    const versionA = a.version === "legacy" ? -1 : a.version;
    const versionB = b.version === "legacy" ? -1 : b.version;
    if (versionA !== versionB) return versionB - versionA;
    return b.mtimeMs - a.mtimeMs;
  });
}

function vacuumInto(source: DatabaseSync, destination: string): void {
  source.prepare("VACUUM INTO ?").run(destination);
}

function unlinkQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (errCode(error) !== "ENOENT") {
      console.warn(
        `dsh-better-edit: could not remove stale store temp ${path}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

function cleanupTemps(destination: string): void {
  const dir = dirname(destination);
  const prefix = `${basename(destination)}.tmp-`;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name.startsWith(prefix)) unlinkQuietly(join(dir, name));
  }
}

/** `VACUUM INTO` gives a consistent view including uncheckpointed WAL; a byte copy would not. */
function snapshotInto(sourcePath: string, tempPath: string): void {
  unlinkQuietly(tempPath);
  try {
    const source = new DatabaseSync(sourcePath, {
      readOnly: true,
      timeout: HASH_STORE_BUSY_TIMEOUT,
    });
    try {
      vacuumInto(source, tempPath);
      return;
    } finally {
      source.close();
    }
  } catch {
    // HACK: a read-only VACUUM can be refused while another process holds the source's WAL —
    unlinkQuietly(tempPath);
    const source = new DatabaseSync(sourcePath, { timeout: HASH_STORE_BUSY_TIMEOUT });
    try {
      vacuumInto(source, tempPath);
    } finally {
      source.close();
    }
  }
}

/** `link` is the no-clobber install; a rename is the fallback only after re-checking absence. */
function installSnapshotNoClobber(tempPath: string, destination: string): void {
  try {
    linkSync(tempPath, destination);
    return;
  } catch (error) {
    if (errCode(error) === "EEXIST") return;
  }
  if (existsSync(destination)) return;
  renameSync(tempPath, destination);
}

/**
 * Create the destination generation file from the newest source this build understands.
 * Returns without creating anything when the destination already exists or no source works;
 * the caller then opens (and creates) the empty current-generation store.
 */
export function adoptIfNeeded(storePath: string): void {
  if (existsSync(storePath)) return;
  cleanupTemps(storePath);
  const tempPath = `${storePath}.tmp-${process.pid}`;
  for (const source of selectAdoptionSources(listStoreCandidates(dirname(storePath), storePath))) {
    try {
      snapshotInto(source.path, tempPath);
    } catch (error) {
      unlinkQuietly(tempPath);
      console.warn(
        `dsh-better-edit: could not snapshot store ${source.path}: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    try {
      installSnapshotNoClobber(tempPath, storePath);
    } catch (error) {
      console.warn(
        `dsh-better-edit: could not install the adopted store at ${storePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    unlinkQuietly(tempPath);
    if (existsSync(storePath)) return;
  }
}
