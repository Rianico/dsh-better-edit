/**
 * StoreAdoption — copy-forward when this build's generation file is absent.
 *
 * The source is snapshotted with `VACUUM INTO` into a temp beside the destination, installed
 * no-clobber, then opened and migrated forward in place. The source is never renamed,
 * rewritten, migrated, or deleted, so a rollback still finds its pre-upgrade store. A failed
 * probe or snapshot skips to the next candidate; when every source fails the caller creates
 * an empty current-generation store. Ref: docs/adr/0062-versioned-store-files.md
 */
import { randomBytes } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HASH_STORE_BUSY_TIMEOUT, HASH_STORE_VERSION } from "./constants.js";
import { isStoreFileName, storeFileNameVersion, storeFileSiblings } from "./store-tenancy.js";
import { errCode } from "./utils.js";
import { emitPluginNotice } from "./notice-channel.js";

const TEMP_STALE_MS = 60_000;
const SNAPSHOT_ATTEMPTS = 2;
const LOCK_WAIT_MS = 2_000;
const LOCK_POLL_MS = 25;
const LOCK_STALE_MS = 5_000;
/** A young 0-byte generation file is an in-progress open, not crash residue. */
const ZERO_LENGTH_STALE_MS = 5_000;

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
      emitPluginNotice(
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

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function waitForDestination(destination: string, timeoutMs: number): boolean {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(destination)) return true;
    sleepSync(LOCK_POLL_MS);
  }
  return existsSync(destination);
}

function lockAgeMs(lockDir: string): number {
  try {
    return Date.now() - statSync(lockDir).mtimeMs;
  } catch {
    return 0;
  }
}

function reclaimLock(lockDir: string, token?: string): void {
  if (token !== undefined) {
    try {
      if (readFileSync(join(lockDir, "owner"), "utf-8").trim() !== token) return;
    } catch {
      return;
    }
  }
  try {
    rmSync(lockDir, { recursive: true, force: true });
  } catch (error) {
    emitPluginNotice(
      `dsh-better-edit: could not remove install lock ${lockDir}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

interface LockIdentity {
  dev: number;
  ino: number;
}

function lockIdentity(lockDir: string): LockIdentity | undefined {
  try {
    const info = statSync(lockDir);
    return { dev: info.dev, ino: info.ino };
  } catch {
    return undefined;
  }
}

function newLockToken(): string {
  return `${process.pid}:${randomBytes(8).toString("hex")}`;
}

/** The holder still owns this lock: same token and same directory identity. */
function ownsLock(lockDir: string, token: string, identity: LockIdentity): boolean {
  try {
    if (readFileSync(join(lockDir, "owner"), "utf-8").trim() !== token) return false;
  } catch {
    return false;
  }
  const current = lockIdentity(lockDir);
  return current !== undefined && current.dev === identity.dev && current.ino === identity.ino;
}

/**
 * Install the temp as the generation file without ever replacing an existing destination.
 * `link` is the fast path. Without hard links, an exclusive lock directory plus an atomic
 * `rename` of the complete snapshot installs it, so a crash can never leave a visible
 * half-open destination. The holder writes an owner token and re-checks token + directory
 * identity immediately before the rename; a waiter reclaims only an age-stale lock and
 * otherwise abandons the install after the bounded wait. Returns true when it installed.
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

  const lockDir = `${destination}.install-lock`;
  let token: string | undefined;
  let identity: LockIdentity | undefined;
  for (let attempt = 0; attempt < 2 && token === undefined; attempt += 1) {
    try {
      mkdirSync(lockDir);
      const candidate = newLockToken();
      try {
        writeFileSync(join(lockDir, "owner"), candidate, { flag: "wx" });
      } catch {
        reclaimLock(lockDir);
        unlinkQuietly(tempPath);
        return false;
      }
      const candidateIdentity = lockIdentity(lockDir);
      if (candidateIdentity === undefined) {
        reclaimLock(lockDir);
        unlinkQuietly(tempPath);
        return false;
      }
      token = candidate;
      identity = candidateIdentity;
    } catch (error) {
      if (errCode(error) !== "EEXIST") throw error;
      if (existsSync(destination)) {
        unlinkQuietly(tempPath);
        return false;
      }
      if (lockAgeMs(lockDir) >= LOCK_STALE_MS) {
        reclaimLock(lockDir);
        continue;
      }
      waitForDestination(destination, LOCK_WAIT_MS);
      unlinkQuietly(tempPath);
      return false;
    }
  }
  if (token === undefined || identity === undefined) {
    unlinkQuietly(tempPath);
    return false;
  }

  try {
    if (!ownsLock(lockDir, token, identity) || existsSync(destination)) {
      unlinkQuietly(tempPath);
      return false;
    }
    renameSync(tempPath, destination);
    return true;
  } finally {
    reclaimLock(lockDir, token);
  }
}

/**
 * Create the destination generation file from the newest source this build understands.
 * `excludeSource` keeps a source that just produced a quarantined copy out of the retry.
 * Returns the adopted source path, or undefined when nothing was adopted.
 */
export function adoptIfNeeded(storePath: string, excludeSource?: string): string | undefined {
  if (existsSync(storePath)) {
    let size = 0;
    let mtimeMs = 0;
    try {
      const info = statSync(storePath);
      size = info.size;
      mtimeMs = info.mtimeMs;
    } catch {
      return undefined;
    }
    if (size > 0) return undefined;
    // HACK: a young 0-byte file is a live concurrent first-open; only older mtimes are crash residue
    if (Date.now() - mtimeMs < ZERO_LENGTH_STALE_MS) return undefined;
    for (const sibling of storeFileSiblings(storePath)) unlinkQuietly(sibling);
  }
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
      emitPluginNotice(
        `dsh-better-edit: could not snapshot store ${source.path}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
      );
      continue;
    }
    let installed = false;
    try {
      installed = installSnapshotNoClobber(tempPath, storePath);
    } catch (error) {
      emitPluginNotice(
        `dsh-better-edit: could not install the adopted store at ${storePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    unlinkQuietly(tempPath);
    if (installed) return source.path;
    if (existsSync(storePath)) return undefined;
  }
  return undefined;
}
