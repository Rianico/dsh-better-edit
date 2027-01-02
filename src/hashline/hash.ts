/**
 * Hash persistence — deep persistence wrapper for HashAssign.
 * Private to HashAssign seam; use `from "./hash-assign.js"` for pure APIs
 * and `from "./hash.js"` only for persistence-aware lineHashes.
 * Now imports pure APIs from hash-assign (no circular).
 * Hash line purity seam: lineHashes takes HashSnapshotIO injection so hash.ts
 * is the only place that touches the DB — hash-assign stays pure.
 * @module dsh-better-edit/hashline/hash
 */
import { attachValidatedLines, sliceVisLinesAt, splitLines, visLineStarts } from "../utils.js";
import { loadHashStore, type HashStore } from "../hash-store.js";
import { snapshotEpochPrefix } from "../snapshot-store/epoch.js";
import { anchorSeedForPath, contentChecksum, initHasher, HASH_RE } from "./hash-assign.js";
import {
  canonDigest,
  lineDigestsU32,
  lineHashesAligned,
  lineHashesPure,
  mapStableHashes,
  rawDigest,
} from "./hash-assign.js";
import { canonicalAsync } from "../canonical-path.js";
import { pairLineage, type LineageLine } from "../snapshot-store/pairing.js";
import type {
  LineageRow,
  SnapshotRange,
  WindowAnchorRange,
} from "../snapshot-store/lineage-store.js";
import {
  SNAPSHOT_LINEAGE_BYTES_PER_LINE,
  decodeSnapshotLineageRange,
  type DecodedSnapshotLineageLine,
  type LoadedSnapshotView,
} from "../snapshot-lineage.js";

export { RAW_RETAIN_MAX_BYTES } from "../text-decode.js";

export interface HashSnapshotIO {
  get(path: string, content: string, deleteCorrupt: boolean): Promise<string[] | undefined>;
  upsert(
    path: string,
    checksum: string,
    lineCount: number,
    hashes: string[],
    content?: string,
    statKey?: string,
    lineIds?: readonly (number | null)[],
  ): Promise<void>;
  /**
   * The newest current-epoch snapshot stamped with this observed file version, or a miss. A
   * rejection is a miss: stat identity never fails an authoritative read.
   */
  statSnapshot?(path: string, statKey: string): Promise<LoadedSnapshotView | undefined>;
  /** Packed lineage bytes for one stat-matched snapshot's inclusive line range; only overlapping chunks are fetched. */
  statSnapshotRange?(
    path: string,
    statKey: string,
    startLine: number,
    endLine: number,
  ): Promise<SnapshotRange | undefined>;
  /**
   * The newest committed lineage for `path`, or `undefined` when the path has no usable prior
   * lineage — the evidence the checksum-miss alignment pairs against. Optional: an IO without it
   * (a test double, or a store with no lineage family) simply cannot align, and the read falls
   * back to fresh allocation. A rejection is treated the same way, never surfaced to the model.
   */
  latestLineage?(path: string): Promise<LineageRow[] | undefined>;
}

let defaultHashSnapshotIO: HashSnapshotIO | undefined;

export function setDefaultHashSnapshotIO(io: HashSnapshotIO | undefined): void {
  defaultHashSnapshotIO = io;
}

export function snapshotIOFor(store?: HashStore): HashSnapshotIO | undefined {
  if (store) {
    return {
      get: (path, content, deleteCorrupt) =>
        Promise.resolve(store.getSnapshot(path, content, deleteCorrupt)),
      upsert: (path, checksum, lineCount, hashes, content?, statKey?, lineIds?) => {
        store.upsertSnapshot(path, checksum, lineCount, hashes, content, statKey, lineIds);
        return Promise.resolve();
      },
      statSnapshot: async (path, statKey) => store.statSnapshotFor(path, statKey),
      statSnapshotRange: async (path, statKey, startLine, endLine) =>
        store.statSnapshotRangeFor(path, statKey, startLine, endLine),
      latestLineage: async (path) => store.latestLineageFor(path),
    };
  }
  return (
    defaultHashSnapshotIO ?? {
      get: async (path, content, deleteCorrupt) => {
        const s = await loadHashStore();
        return s.getSnapshot(path, content, deleteCorrupt);
      },
      upsert: async (path, checksum, lineCount, hashes, content?, statKey?, lineIds?) => {
        const s = await loadHashStore();
        s.upsertSnapshot(path, checksum, lineCount, hashes, content, statKey, lineIds);
      },
      statSnapshot: async (path, statKey) => {
        const s = await loadHashStore();
        return s.statSnapshotFor(path, statKey);
      },
      statSnapshotRange: async (path, statKey, startLine, endLine) => {
        const s = await loadHashStore();
        return s.statSnapshotRangeFor(path, statKey, startLine, endLine);
      },
      latestLineage: async (path) => {
        const s = await loadHashStore();
        return s.latestLineageFor(path);
      },
    }
  );
}

export function isValidHashList(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  for (const hash of value) {
    if (typeof hash !== "string" || !HASH_RE.test(hash)) return false;
  }
  return true;
}

/**
 * The seed for one file: the `xxh32` of its canonical (symlink-resolved) absolute path. This is
 * the only entry that binds anchors to a file, so it goes through the path seam and never through
 * a caller-supplied string.
 */
export async function fileAnchorSeed(absolutePath: string): Promise<number> {
  return anchorSeedForPath(await canonicalAsync(absolutePath));
}
export interface LineageAlignment {
  hashes: string[];
  /** Inherited identities the same pairing yielded, parallel to `hashes`; `null` for fresh lines. */
  lineIds: (number | null)[];
  /** Prior anchors the alignment retired: the line they named paired with nothing in `content`. */
  retired: Set<string>;
}

/**
 * Align `content` against the latest committed lineage — the checksum-miss half of a read.
 *
 * `pairLineage` decides what both sides can prove: a paired line keeps the exact anchor it was
 * served under, and every unpaired line allocates fresh (fail-closed — an ambiguous interval
 * retires rather than guessing a coordinate). A prior anchor whose CANON occurs more than once in
 * the lineage stays blocked from fresh allocation even when its own line retired, so a fresh
 * duplicate can never reclaim a retired twin's spelling; a canon seen once stays free, so a pure
 * reorder never rotates unchanged bytes.
 */
export function alignToLatestLineage(
  content: string,
  latest: readonly LineageRow[],
  reservedHashes: ReadonlySet<string> = new Set(),
  reservedCount?: number,
  servedCount?: number,
  seed?: number,
): LineageAlignment {
  const lines = splitLines(content);
  const contiguous = latest.every((row, index) => row.lineNumber === index + 1);
  const prev: readonly LineageLine[] = latest;
  const curr: LineageLine[] = lines.map((line, index) => ({
    lineNumber: index + 1,
    canonHash: canonDigest(line),
    rawHash: rawDigest(line),
  }));
  const pairing = pairLineage(prev, curr);

  const completePairing = contiguous && pairing.size === latest.length;
  const byLineNumber = contiguous ? undefined : new Map(latest.map((row) => [row.lineNumber, row]));
  const pairedFlags =
    !completePairing && contiguous ? new Uint8Array(latest.length + 1) : undefined;
  const pairedSet = !completePairing && !contiguous ? new Set<number>() : undefined;
  const markPaired = (lineNumber: number): void => {
    if (pairedFlags !== undefined) pairedFlags[lineNumber] = 1;
    else pairedSet!.add(lineNumber);
  };
  const isPaired = (lineNumber: number): boolean =>
    pairedFlags !== undefined ? pairedFlags[lineNumber] === 1 : pairedSet!.has(lineNumber);
  const carried = new Map<number, string>();
  const lineIds: (number | null)[] = Array.from({ length: lines.length }, () => null);
  const blocked = new Set<string>(reservedHashes);
  for (const [prevLine, currLine] of pairing) {
    const row = contiguous ? latest[prevLine - 1] : byLineNumber!.get(prevLine);
    if (row === undefined) continue;
    lineIds[currLine - 1] = row.lineId;
    if (!HASH_RE.test(row.anchor)) continue;
    carried.set(currLine, row.anchor);
    if (completePairing) blocked.add(row.anchor);
    else markPaired(prevLine);
  }

  if (completePairing) {
    return {
      hashes: lineHashesAligned(content, carried, blocked, reservedCount, servedCount, seed),
      lineIds,
      retired: new Set<string>(),
    };
  }

  const seenCanons = new Set<string>();
  const twinCanons = new Set<string>();
  for (const row of latest) {
    if (seenCanons.has(row.canonHash)) twinCanons.add(row.canonHash);
    else seenCanons.add(row.canonHash);
  }
  for (const row of latest) {
    if (!HASH_RE.test(row.anchor)) continue;
    if (isPaired(row.lineNumber) || twinCanons.has(row.canonHash)) blocked.add(row.anchor);
  }

  const liveAnchors = new Set(carried.values());
  const retired = new Set<string>();
  for (const row of latest) {
    if (isPaired(row.lineNumber)) continue;
    if (!HASH_RE.test(row.anchor) || liveAnchors.has(row.anchor)) continue;
    retired.add(row.anchor);
  }

  return {
    hashes: lineHashesAligned(content, carried, blocked, reservedCount, servedCount, seed),
    lineIds,
    retired,
  };
}

/** Best-effort prior-lineage read: a missing capability, an absent family, or a store fault loses the alignment, never the read. */
async function readLatestLineage(
  io: HashSnapshotIO | undefined,
  path: string,
): Promise<LineageRow[] | undefined> {
  if (io?.latestLineage === undefined) return undefined;
  try {
    const latest = await io.latestLineage(path);
    return latest !== undefined && latest.length > 0 ? latest : undefined;
  } catch (error) {
    console.error("Failed to read the latest lineage for alignment:", error);
    return undefined;
  }
}

export interface WarmWindowOutput {
  ranges?: WindowAnchorRange[];
  snapshotHash?: string;
}

export interface HashAlignmentOptions {
  /**
   * Opt in to the checksum-miss lineage alignment. The READ path sets it (`readView` through
   * `normFromText`); every other caller — the edit pipeline's working-buffer re-derivation in
   * particular — keeps the fresh allocation it has always had, so the write path's anchor identity
   * does not move until the identity union owns it.
   */
  enabled: boolean;
  /** OUT: prior anchors the alignment retired — the session layer persists them as retirement markers. */
  retired?: Set<string>;
  /** OUT: alignment-derived line identities, `null` for an unpaired line; present only when alignment ran. */
  lineIds?: (number | null)[];
  /** Observed file version of an authoritative read; absent on edit and undo re-derivations. */
  statKey?: string;
  /** Split-compatible line count from the decode pass; warm windows compare it to the snapshot row. */
  lineCount?: number;
  /** One 1-based inclusive visible line range a stat-hit page read must validate (#463a). */
  warmWindow?: { startLine: number; endLine: number };
  /** Multiple 1-based inclusive visible line ranges for a windowed stat-hit read. */
  warmWindows?: readonly { startLine: number; endLine: number }[];
  /** False gates off the warm window (BOM/CR/over-budget content falls back to full validation). */
  canWarmStatWindow?: boolean;
  /** OUT: window-scoped anchors when every warm range validated from chunk range bytes. */
  windowOutput?: WarmWindowOutput;
}

interface StatWarmWindow {
  ranges: readonly { startLine: number; endLine: number }[];
  lineCount: number;
}

function warmIndexLimit(
  ranges: readonly { startLine: number; endLine: number }[],
  lineCount: number,
): number {
  let max = 0;
  for (const range of ranges) {
    if (!Number.isSafeInteger(range.startLine) || !Number.isSafeInteger(range.endLine)) continue;
    const bounded = Math.min(range.endLine, lineCount);
    if (bounded > max) max = bounded;
  }
  return max;
}

function validateWarmStatWindow(
  view: LoadedSnapshotView,
  content: string,
  warm: StatWarmWindow,
  retiredHashes: ReadonlySet<string>,
): string[] | undefined {
  if (view.lineCount !== warm.lineCount) return undefined;
  // Ref: docs/absorption-plan.md — content-bound snapshot key: any byte change falls closed.
  if (view.snapshotHash !== `${snapshotEpochPrefix()}${contentChecksum(content)}`) return undefined;
  if (content.length === 0) return undefined;
  const visibleCount = view.lineCount;
  const seen = new Set<string>();
  try {
    const starts = visLineStarts(content, warmIndexLimit(warm.ranges, visibleCount) + 1);
    for (const range of warm.ranges) {
      const startLine = range.startLine;
      const endLine = Math.min(range.endLine, visibleCount);
      if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine)) return undefined;
      if (startLine < 1 || endLine < startLine || endLine > visibleCount) return undefined;
      const lines = sliceVisLinesAt(content, starts, startLine - 1, endLine);
      if (lines.length !== endLine - startLine + 1) return undefined;
      for (let offset = 0; offset < lines.length; offset++) {
        const index = startLine - 1 + offset;
        if (lineDigestsU32(lines[offset]!).canonHash !== view.canonHashAt(index)) return undefined;
        const anchor = view.anchorAt(index);
        if (!HASH_RE.test(anchor) || retiredHashes.has(anchor) || seen.has(anchor)) {
          return undefined;
        }
        seen.add(anchor);
      }
    }
    const anchors = view.anchors();
    return anchors.length === view.lineCount ? anchors : undefined;
  } catch {
    return undefined;
  }
}

interface ValidatedWarmRange {
  records: DecodedSnapshotLineageLine[];
  lines: string[];
}

function validateWarmStatRange(
  range: SnapshotRange,
  content: string,
  starts: readonly number[],
  expectedSnapshotHash: string,
  lineCount: number,
  startLine: number,
  endLine: number,
  retiredHashes: ReadonlySet<string>,
  seen: Set<string>,
): ValidatedWarmRange | undefined {
  if (range.lineCount !== lineCount) return undefined;
  if (range.snapshotHash !== expectedSnapshotHash) return undefined;
  if (content.length === 0) return undefined;
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine)) return undefined;
  if (startLine < 1 || endLine < startLine || endLine > lineCount) return undefined;
  if (range.startLine !== startLine) return undefined;
  const lines = sliceVisLinesAt(content, starts, startLine - 1, endLine);
  if (lines.length !== endLine - startLine + 1) return undefined;
  if (range.bytes.byteLength !== lines.length * SNAPSHOT_LINEAGE_BYTES_PER_LINE) return undefined;
  try {
    const records = decodeSnapshotLineageRange(range.bytes, 1, lines.length);
    if (records.length !== lines.length) return undefined;
    for (let offset = 0; offset < lines.length; offset++) {
      const record = records[offset]!;
      if (lineDigestsU32(lines[offset]!).canonHash !== record.canonHash) return undefined;
      const anchor = record.anchor;
      if (!HASH_RE.test(anchor) || retiredHashes.has(anchor) || seen.has(anchor)) return undefined;
      seen.add(anchor);
    }
    return { records, lines };
  } catch {
    return undefined;
  }
}

async function readStatSnapshot(
  io: HashSnapshotIO | undefined,
  path: string,
  content: string,
  statKey: string,
  retiredHashes: ReadonlySet<string>,
  warm?: StatWarmWindow,
  windowOutput?: WarmWindowOutput,
): Promise<string[] | undefined> {
  if (warm !== undefined && io?.statSnapshotRange !== undefined) {
    const ranges: WindowAnchorRange[] = [];
    const seen = new Set<string>();
    let snapshotHash: string | undefined;
    const expectedSnapshotHash = `${snapshotEpochPrefix()}${contentChecksum(content)}`;
    const starts = visLineStarts(content, warmIndexLimit(warm.ranges, warm.lineCount) + 1);
    for (const requested of warm.ranges) {
      const startLine = requested.startLine;
      const endLine = Math.min(requested.endLine, warm.lineCount);
      if (startLine < 1 || endLine < startLine) return undefined;
      let range: SnapshotRange | undefined;
      try {
        range = await io.statSnapshotRange(path, statKey, startLine, endLine);
      } catch (error) {
        console.error("Failed to read the stat-identity snapshot range:", error);
        return undefined;
      }
      if (range === undefined) return undefined;
      if (snapshotHash === undefined) snapshotHash = range.snapshotHash;
      else if (range.snapshotHash !== snapshotHash) return undefined;
      const validated = validateWarmStatRange(
        range,
        content,
        starts,
        expectedSnapshotHash,
        warm.lineCount,
        startLine,
        endLine,
        retiredHashes,
        seen,
      );
      if (validated === undefined) return undefined;
      ranges.push(
        attachValidatedLines(
          { startLine, endLine, hashes: validated.records.map((record) => record.anchor) },
          validated.lines,
        ),
      );
    }
    if (snapshotHash === undefined) return undefined;
    if (windowOutput !== undefined) {
      windowOutput.ranges = ranges;
      windowOutput.snapshotHash = snapshotHash;
    }
    return ranges.flatMap((range) => [...range.hashes]);
  }
  if (io?.statSnapshot === undefined) return undefined;
  let view: LoadedSnapshotView | undefined;
  try {
    view = await io.statSnapshot(path, statKey);
  } catch (error) {
    console.error("Failed to read the stat-identity snapshot:", error);
    return undefined;
  }
  if (view === undefined) return undefined;
  if (warm !== undefined) {
    return validateWarmStatWindow(view, content, warm, retiredHashes);
  }
  const lines = splitLines(content);
  if (view.lineCount !== lines.length) return undefined;
  try {
    const anchors = view.anchors();
    if (anchors.length !== lines.length) return undefined;
    const seen = new Set<string>();
    for (let index = 0; index < lines.length; index++) {
      if (lineDigestsU32(lines[index]!).canonHash !== view.canonHashAt(index)) return undefined;
      const anchor = anchors[index]!;
      if (!HASH_RE.test(anchor) || retiredHashes.has(anchor) || seen.has(anchor)) {
        return undefined;
      }
      seen.add(anchor);
    }
    return anchors;
  } catch {
    return undefined;
  }
}

/**
 * True when a loaded snapshot row is the exact content-bound record for this read: same snapshot
 * hash (epoch + content checksum), same line count, and anchors position-for-position.
 */
function snapshotViewMatchesAnchors(
  view: LoadedSnapshotView | undefined,
  snapshotHash: string,
  hashes: readonly string[],
): boolean {
  if (view === undefined) return false;
  if (view.snapshotHash !== snapshotHash || view.lineCount !== hashes.length) return false;
  try {
    for (let index = 0; index < hashes.length; index++) {
      if (view.anchorAt(index) !== hashes[index]) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function lineHashes(
  content: string,
  path?: string,
  previous?: { content: string; hashes: string[]; removedHashes?: Set<string> },
  ioOrStore?: HashStore | HashSnapshotIO,
  persist?: boolean,
  reservedHashes: ReadonlySet<string> = new Set(),
  retiredHashes: ReadonlySet<string> = new Set(),
  /** Opt in to (and collect from) the checksum-miss lineage alignment; absent means fresh allocation. */
  alignment?: HashAlignmentOptions,
): Promise<string[]> {
  if (alignment !== undefined) alignment.lineIds = undefined;
  await initHasher();
  if (!path) return lineHashesPure(content, reservedHashes);
  const seed = await fileAnchorSeed(path);

  const io: HashSnapshotIO | undefined =
    ioOrStore && "getSnapshot" in ioOrStore
      ? snapshotIOFor(ioOrStore as HashStore)
      : ((ioOrStore as HashSnapshotIO | undefined) ?? snapshotIOFor(undefined));

  const warmRanges =
    alignment?.warmWindows ??
    (alignment?.warmWindow === undefined ? undefined : [alignment.warmWindow]);
  const warm =
    warmRanges !== undefined &&
    warmRanges.length > 0 &&
    alignment?.lineCount !== undefined &&
    alignment.canWarmStatWindow !== false
      ? { ranges: warmRanges, lineCount: alignment.lineCount }
      : undefined;
  if (alignment?.enabled === true && alignment.statKey !== undefined && warm !== undefined) {
    const adopted = await readStatSnapshot(
      io,
      path,
      content,
      alignment.statKey,
      retiredHashes,
      warm,
      alignment.windowOutput,
    );
    if (adopted !== undefined) return adopted;
  }
  if (previous) {
    const lines = splitLines(content);
    const expectedSnapshotHash = `${snapshotEpochPrefix()}${contentChecksum(content)}`;
    let storedView: LoadedSnapshotView | undefined;
    let storedViewLoaded = false;
    const storedStatView = async (): Promise<LoadedSnapshotView | undefined> => {
      if (storedViewLoaded) return storedView;
      storedViewLoaded = true;
      if (alignment?.statKey === undefined || io?.statSnapshot === undefined) return undefined;
      try {
        storedView = await io.statSnapshot(path, alignment.statKey);
      } catch (e) {
        console.error("Failed to read the stat-identity snapshot:", e);
        storedView = undefined;
      }
      return storedView;
    };
    const noRemoved = previous.removedHashes === undefined || previous.removedHashes.size === 0;
    if (noRemoved && lines.length === previous.hashes.length) {
      const view = await storedStatView();
      if (snapshotViewMatchesAnchors(view, expectedSnapshotHash, previous.hashes)) {
        return [...previous.hashes];
      }
    }
    const newHashes = mapStableHashes(
      previous.content,
      previous.hashes,
      content,
      previous.removedHashes,
      reservedHashes,
      retiredHashes.size,
      previous.hashes.length,
      seed,
    );
    if (persist !== false && io) {
      const view = await storedStatView();
      if (!snapshotViewMatchesAnchors(view, expectedSnapshotHash, newHashes)) {
        try {
          await io.upsert(
            path,
            contentChecksum(content),
            lines.length,
            newHashes,
            content,
            alignment?.statKey,
          );
        } catch (e) {
          console.error("Failed to persist hash snapshot:", e);
        }
      }
    }
    return newHashes;
  }
  if (warm === undefined && alignment?.enabled === true && alignment.statKey !== undefined) {
    const adopted = await readStatSnapshot(io, path, content, alignment.statKey, retiredHashes);
    if (adopted !== undefined) return adopted;
  }
  let cached: string[] | undefined;
  if (io) {
    try {
      cached = await io.get(path, content, persist !== false);
    } catch (e) {
      console.error("Failed to read hash store snapshot:", e);
    }
  }
  if (cached && !cached.some((hash) => retiredHashes.has(hash))) {
    if (alignment?.statKey !== undefined && persist !== false && io) {
      try {
        await io.upsert(
          path,
          contentChecksum(content),
          splitLines(content).length,
          cached,
          content,
          alignment.statKey,
        );
      } catch (e) {
        console.error("Failed to persist hash snapshot:", e);
      }
    }
    return cached;
  }
  const latest = alignment?.enabled === true ? await readLatestLineage(io, path) : undefined;
  const aligned =
    latest === undefined
      ? undefined
      : alignToLatestLineage(content, latest, reservedHashes, retiredHashes.size, 0, seed);
  if (aligned !== undefined && alignment?.retired !== undefined) {
    for (const hash of aligned.retired) alignment.retired.add(hash);
  }
  if (aligned !== undefined && alignment !== undefined) {
    alignment.lineIds = aligned.lineIds;
  }
  const newHashes =
    aligned?.hashes ?? lineHashesPure(content, reservedHashes, retiredHashes.size, 0, seed);
  if (persist !== false && io) {
    try {
      await io.upsert(
        path,
        contentChecksum(content),
        splitLines(content).length,
        newHashes,
        content,
        alignment?.statKey,
        aligned?.lineIds,
      );
    } catch (e) {
      console.error("Failed to persist hash snapshot:", e);
    }
  }
  return newHashes;
}
