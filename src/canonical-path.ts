/**
 * Canonical path resolution — single seam for symlink-aware canonicalization.
 * Pure traversal owns the visited-set + ELOOP + ENOENT (lexical tail) invariant.
 * Two adapters justify the seam: sync (hash8, sanitizedBasename, central tenancy)
 * and async (resolveTarget). Byte-identical to the previous duplicated impl.
 * The async adapter memoizes by lexical path with a one-lstat identity check.
 * @module dsh-better-edit/canonical-path
 */

import { dirname, join, parse, sep } from "node:path";
import { resolve as resolvePath } from "node:path";
import { lstat as lstatAsync, readlink as readlinkAsync } from "node:fs/promises";
import { lstatSync, readlinkSync } from "node:fs";
import { CANONICAL_PATH_MEMO_TTL_MS, MAX_CANONICAL_PATH_MEMO_ENTRIES } from "./constants.js";
import { errCode } from "./utils.js";

export interface CanonicalStatRead {
  readonly dev: number;
  readonly ino: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface CanonicalAsyncFs {
  lstat(p: string): Promise<CanonicalStatRead>;
  readlink(p: string): Promise<string>;
}

export interface CanonicalSyncFs {
  lstatSync(p: string): CanonicalStatRead;
  readlinkSync(p: string): string;
}

export interface CanonicalAsyncOptions {
  fs?: CanonicalAsyncFs;
  now?: () => number;
}

export interface CanonicalSyncOptions {
  fs?: CanonicalSyncFs;
}

const defaultAsyncFs: CanonicalAsyncFs = { lstat: lstatAsync, readlink: readlinkAsync };
const defaultSyncFs: CanonicalSyncFs = { lstatSync, readlinkSync };

type CanonicalPathIdentity =
  | { kind: "missing" }
  | { kind: "stat"; dev: number; ino: number; type: "file" | "dir" | "link" | "other" };

interface CanonicalPathMemoEntry {
  canonical: string;
  identity: CanonicalPathIdentity;
  filledAt: number;
}

interface CanonicalResolution {
  canonical: string;
  identity: CanonicalPathIdentity;
}

const canonicalPathMemo = new Map<string, CanonicalPathMemoEntry>();

let testAsyncOptions: CanonicalAsyncOptions | undefined;

/** Test-only seam: production never sets it, so the default adapters and clock stay untouched. */
export function setCanonicalPathMemoOptionsForTests(options?: CanonicalAsyncOptions): void {
  testAsyncOptions = options;
}

function statIdentity(stats: CanonicalStatRead): CanonicalPathIdentity {
  const type = stats.isFile()
    ? "file"
    : stats.isDirectory()
      ? "dir"
      : stats.isSymbolicLink()
        ? "link"
        : "other";
  return { kind: "stat", dev: stats.dev, ino: stats.ino, type };
}

function identityMatches(cached: CanonicalPathIdentity, fresh: CanonicalPathIdentity): boolean {
  if (cached.kind !== "stat" || fresh.kind !== "stat") return false;
  return cached.dev === fresh.dev && cached.ino === fresh.ino && cached.type === fresh.type;
}

function splitAfterRoot(absolutePath: string): { root: string; parts: string[] } {
  const { root } = parse(absolutePath);
  return {
    root,
    parts: absolutePath
      .slice(root.length)
      .split(sep)
      .filter((p) => p.length > 0),
  };
}

function eLoopError(ws: string): NodeJS.ErrnoException {
  const e = new Error(`Too many symbolic links while resolving ${ws}`) as NodeJS.ErrnoException;
  e.code = "ELOOP";
  return e;
}

async function terminalIdentityAsync(
  canonical: string,
  fs: CanonicalAsyncFs,
): Promise<CanonicalPathIdentity> {
  try {
    return statIdentity(await fs.lstat(canonical));
  } catch (error: unknown) {
    if (errCode(error) === "ENOENT") return { kind: "missing" };
    throw error;
  }
}

async function traverseAsync(
  inputPath: string,
  fs: CanonicalAsyncFs,
): Promise<CanonicalResolution> {
  const absolutePath = resolvePath(inputPath);
  const { root, parts } = splitAfterRoot(absolutePath);
  const visited = new Set<string>();

  async function resParts(
    currentPath: string,
    remainingParts: string[],
  ): Promise<CanonicalResolution> {
    if (remainingParts.length === 0) {
      return {
        canonical: currentPath,
        identity: await terminalIdentityAsync(currentPath, fs),
      };
    }
    const [nextPart, ...tail] = remainingParts;
    const candidatePath = join(currentPath, nextPart);
    try {
      const candidateStats = await fs.lstat(candidatePath);
      if (!candidateStats.isSymbolicLink()) {
        if (tail.length === 0) {
          return { canonical: candidatePath, identity: statIdentity(candidateStats) };
        }
        return resParts(candidatePath, tail);
      }
      if (visited.has(candidatePath)) throw eLoopError(inputPath);
      visited.add(candidatePath);
      const linkTargetPath = resolvePath(dirname(candidatePath), await fs.readlink(candidatePath));
      const targetParts = splitAfterRoot(linkTargetPath);
      return resParts(targetParts.root, [...targetParts.parts, ...tail]);
    } catch (error: unknown) {
      if (errCode(error) === "ENOENT") {
        return { canonical: join(candidatePath, ...tail), identity: { kind: "missing" } };
      }
      throw error;
    }
  }

  return resParts(root, parts);
}

function insertCanonicalMemo(
  key: string,
  canonical: string,
  identity: CanonicalPathIdentity,
  filledAt: number,
): void {
  // Ref: docs/adr/0069-memoize-the-canonical-path-with-dev-ino-validation.md — insert only after traversal + validation.
  canonicalPathMemo.delete(key);
  canonicalPathMemo.set(key, { canonical, identity, filledAt });
  while (canonicalPathMemo.size > MAX_CANONICAL_PATH_MEMO_ENTRIES) {
    const oldest = canonicalPathMemo.keys().next();
    if (oldest.done) break;
    canonicalPathMemo.delete(oldest.value);
  }
}

export function resetCanonicalPathMemoForTests(): void {
  canonicalPathMemo.clear();
}

/** Sync adapter — lstatSync + readlinkSync. Never consults or fills the memo. */
export function canonicalSync(inputPath: string, options?: CanonicalSyncOptions): string {
  const fs = options?.fs ?? defaultSyncFs;
  const absolutePath = resolvePath(inputPath);
  const { root, parts } = splitAfterRoot(absolutePath);
  const visited = new Set<string>();
  let current = root;
  let remaining = parts.slice();
  while (remaining.length > 0) {
    const [next, ...tail] = remaining;
    const candidate = join(current, next!);
    try {
      const st = fs.lstatSync(candidate);
      if (!st.isSymbolicLink()) {
        current = candidate;
        remaining = tail;
        continue;
      }
      if (visited.has(candidate)) throw eLoopError(inputPath);
      visited.add(candidate);
      const linkTarget = resolvePath(dirname(candidate), fs.readlinkSync(candidate));
      const targetParts = splitAfterRoot(linkTarget);
      current = targetParts.root;
      remaining = [...targetParts.parts, ...tail];
    } catch (error: unknown) {
      if (errCode(error) === "ENOENT") return join(candidate, ...tail);
      throw error;
    }
  }
  return current;
}

/** Async adapter — lstat + readlink, memoized by lexical path with a one-lstat identity check. */
export async function canonicalAsync(
  inputPath: string,
  options?: CanonicalAsyncOptions,
): Promise<string> {
  const fs = options?.fs ?? testAsyncOptions?.fs ?? defaultAsyncFs;
  const now = options?.now ?? testAsyncOptions?.now ?? Date.now;
  const absolutePath = resolvePath(inputPath);
  const cached = canonicalPathMemo.get(absolutePath);
  if (cached !== undefined) {
    if (now() - cached.filledAt > CANONICAL_PATH_MEMO_TTL_MS) {
      canonicalPathMemo.delete(absolutePath);
    } else {
      try {
        const validationStats = await fs.lstat(cached.canonical);
        if (identityMatches(cached.identity, statIdentity(validationStats))) {
          return cached.canonical;
        }
        canonicalPathMemo.delete(absolutePath);
      } catch (error: unknown) {
        if (errCode(error) === "ENOENT") return cached.canonical;
        throw error;
      }
    }
  }
  const resolution = await traverseAsync(inputPath, fs);
  insertCanonicalMemo(absolutePath, resolution.canonical, resolution.identity, now());
  return resolution.canonical;
}
