/**
 * StoreAdoption — copy-forward when this build's generation file is absent.
 *
 * The source is snapshotted with `VACUUM INTO` into a temp beside the destination, installed
 * no-clobber, then opened and migrated forward in place. The source is never renamed,
 * rewritten, migrated, or deleted, so a rollback still finds its pre-upgrade store. A failed
 * probe or snapshot skips to the next candidate; when every source fails the caller creates
 * an empty current-generation store. Ref: docs/adr/0062-versioned-store-files.md
 */
import {
  constants as fsConstants,
  copyFileSync,
  existsSync,
  linkSync,
  readdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HASH_STORE_BUSY_TIMEOUT, HASH_STORE_VERSION } from "./constants.js";
import { isStoreFileName, storeFileNameVersion } from "./store-tenancy.js";
import { errCode } from "./utils.js";

const TEMP_STALE_MS = 60_000;
const SNAPSHOT_ATTEMPTS = 2;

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

/** Remove temps a crashed attempt left behind; a young temp may belong to a live adopter. */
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
    if (!name.startsWith(prefix)) continue;
    const candidate = join(dir, name);
    try {
      if (Date.now() - statSync(candidate).mtimeMs < TEMP_STALE_MS) continue;
    } catch {
      continue;
    }
    unlinkQuietly(candidate);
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
    // HACK: a read-only VACUUM can be refused while another process holds the source's WAL
    unlinkQuietly(tempPath);
    const source = new DatabaseSync(sourcePath, { timeout: HASH_STORE_BUSY_TIMEOUT });
    try {
      vacuumInto(source, tempPath);
    } finally {
      source.close();
    }
  }
}

/**
 * Install the temp as the generation file without ever replacing an existing destination.
 * `link` is the fast path; the fallback is exclusive-create (`COPYFILE_EXCL`, an `O_EXCL`
 * open), so two concurrent adopters cannot clobber each other on a no-hardlink filesystem.
 * Returns true when this call created the destination.
 */
export function installSnapshotNoClobber(tempPath: string, destination: string): boolean {
  try {
    linkSync(tempPath, destination);
    return true;
  } catch (error) {
    if (errCode(error) === "EEXIST") {
      unlinkQuietly(tempPath);
      return false;
    }
  }
  try {
    copyFileSync(tempPath, destination, fsConstants.COPYFILE_EXCL);
    return true;
  } catch (error) {
    if (errCode(error) === "EEXIST") {
      unlinkQuietly(tempPath);
      return false;
    }
    throw error;
  }
}

/**
 * Create the destination generation file from the newest source this build understands.
 * `excludeSource` keeps a source that just produced a quarantined copy out of the retry.
 * Returns the adopted source path, or undefined when nothing was adopted.
 */
export function adoptIfNeeded(storePath: string, excludeSource?: string): string | undefined {
  if (existsSync(storePath)) return undefined;
  cleanupTemps(storePath);
  const tempPath = `${storePath}.tmp-${process.pid}`;
  const candidates = listStoreCandidates(dirname(storePath), storePath).filter(
    (candidate) => candidate.path !== excludeSource,
  );
  for (const source of selectAdoptionSources(candidates)) {
    let snapshotted = false;
    let lastError: unknown;
    for (let attempt = 0; attempt < SNAPSHOT_ATTEMPTS && !snapshotted; attempt += 1) {
      try {
        snapshotInto(source.path, tempPath);
        snapshotted = true;
      } catch (error) {
        lastError = error;
        unlinkQuietly(tempPath);
      }
    }
    if (!snapshotted) {
      console.warn(
        `dsh-better-edit: could not snapshot store ${source.path}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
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
    if (existsSync(storePath)) return source.path;
  }
  return undefined;
}
