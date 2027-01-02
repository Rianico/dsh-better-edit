/**
 * Packed snapshot lineage — one fixed-width 16-byte record per line: `line_id` u32 LE,
 * `canon` u32 LE, `raw` u32 LE (high bit of the anchor byte 0 marks absent raw evidence), and
 * the 4 ASCII anchor bytes. Records live in `file_snapshots.lineage` and are immutable once
 * committed. Port of upstream `55e3c1c` (#441) + `fc8b55f` (#458b/c) + `5db176a` (#460) + the
 * word helpers of `c00d9c0` (#464c), adapted to the downstream schema (#405; ADR-0070).
 */
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { ALPH, HASH_LEN, SERVED_MAX_LINES } from "./hashline/geometry.js";
import { emitPluginNotice } from "./notice-channel.js";

export const SNAPSHOT_LINEAGE_BYTES_PER_LINE = 16;
const ANCHOR_OFFSET = 12;
const NO_RAW_HASH_BIT = 0x80;
const ANCHOR_MASK = 0x7f;

const ANCHOR_CODE_OK = new Uint8Array(128);
for (const char of ALPH) ANCHOR_CODE_OK[char.charCodeAt(0)] = 1;

export function isAnchorCode(code: number): boolean {
  return code >= 0 && code < 128 && ANCHOR_CODE_OK[code] === 1;
}

export function isAnchorSpelling(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length === HASH_LEN &&
    isAnchorCode(value.charCodeAt(0)) &&
    isAnchorCode(value.charCodeAt(1)) &&
    isAnchorCode(value.charCodeAt(2)) &&
    isAnchorCode(value.charCodeAt(3))
  );
}

export interface SnapshotLineageLine {
  lineId: number;
  canonHash: number;
  rawHash: number | null;
  anchor: string;
}

export interface DecodedSnapshotLineageLine extends SnapshotLineageLine {
  lineNumber: number;
}

const VALIDATED_SNAPSHOT_LINEAGE_BRAND: unique symbol = Symbol("validated-snapshot-lineage");

/** A validated packed lineage bound to the snapshot row it was read from. */
export interface ValidatedSnapshotLineage {
  readonly bytes: Uint8Array;
  readonly lineCount: number;
  readonly snapshotId: number;
  readonly snapshotHash: string;
  readonly [VALIDATED_SNAPSHOT_LINEAGE_BRAND]: true;
}

interface BoundSnapshotLineage {
  readonly bytes: Uint8Array;
  readonly lineCount: number;
  readonly snapshotId: number;
  readonly snapshotHash: string;
}

const boundSnapshotLineages = new WeakMap<object, BoundSnapshotLineage>();

function boundLineageOf(value: unknown): BoundSnapshotLineage | null {
  if (typeof value !== "object" || value === null) return null;
  const record = boundSnapshotLineages.get(value);
  if (record === undefined) return null;
  if (!Object.isFrozen(value)) return null;
  const view = value as Record<PropertyKey, unknown>;
  if (view[VALIDATED_SNAPSHOT_LINEAGE_BRAND] !== true) return null;
  if (
    view.snapshotId !== record.snapshotId ||
    view.snapshotHash !== record.snapshotHash ||
    view.lineCount !== record.lineCount
  ) {
    return null;
  }
  return record;
}

export interface DecodedSnapshotLineageId {
  lineNumber: number;
  lineId: number;
}

function asBytes(blob: Uint8Array | ArrayBuffer | null | undefined): Uint8Array {
  if (blob === null || blob === undefined) return new Uint8Array(0);
  if (blob instanceof Uint8Array) return blob;
  return new Uint8Array(blob);
}

function requireUint32(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new Error(`${name} must be a uint32, got ${String(value)}`);
  }
  return value >>> 0;
}

function isDetachedBytes(bytes: Uint8Array): boolean {
  try {
    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return false;
  } catch {
    return true;
  }
}

function validatedLineageBytes(
  blob: Uint8Array | ArrayBuffer | null | undefined,
  lineCount: number,
): Uint8Array | null {
  if (blob === null || blob === undefined) return null;
  if (!Number.isSafeInteger(lineCount) || lineCount < 0) return null;
  const expectedBytes = lineCount * SNAPSHOT_LINEAGE_BYTES_PER_LINE;
  if (!Number.isSafeInteger(expectedBytes)) return null;
  const bytes = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  return bytes.byteLength === expectedBytes && !isDetachedBytes(bytes) ? bytes : null;
}

/**
 * Validate one persisted packed lineage BLOB against the snapshot row's `line_count`: exact
 * `line_count * 16` bytes and every record's anchor bytes are production anchor spellings.
 * Returns the bytes view only when valid; `null` fails closed before any decoder allocation.
 */
export function validateSnapshotLineageBlob(
  blob: Uint8Array | ArrayBuffer | null | undefined,
  lineCount: number,
): Uint8Array | null {
  const bytes = validatedLineageBytes(blob, lineCount);
  if (bytes === null) return null;
  for (
    let offset = ANCHOR_OFFSET;
    offset < bytes.byteLength;
    offset += SNAPSHOT_LINEAGE_BYTES_PER_LINE
  ) {
    const first = bytes[offset]!;
    if (
      !isAnchorCode(first & ANCHOR_MASK) ||
      !isAnchorCode(bytes[offset + 1]!) ||
      !isAnchorCode(bytes[offset + 2]!) ||
      !isAnchorCode(bytes[offset + 3]!)
    ) {
      return null;
    }
  }
  return bytes;
}

const checkedSnapshotLineageBytes = new WeakSet<Uint8Array>();

function encodeLineageColumns(
  anchors: readonly string[],
  lineIds: ArrayLike<number>,
  canonHashes: ArrayLike<number>,
  rawHashes: ArrayLike<number | null> | null,
  checked: boolean,
): Uint8Array {
  const lineCount = anchors.length;
  if (lineIds.length !== lineCount || canonHashes.length !== lineCount) {
    throw new Error("snapshot lineage columns must carry one lineId and canonHash per anchor");
  }
  if (rawHashes !== null && rawHashes.length !== lineCount) {
    throw new Error("snapshot lineage raw hashes must carry one entry per anchor");
  }
  const bytes = new Uint8Array(lineCount * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let index = 0; index < lineCount; index++) {
    const offset = index * SNAPSHOT_LINEAGE_BYTES_PER_LINE;
    const lineId = requireUint32(lineIds[index]!, "lineId");
    const canonHash = requireUint32(canonHashes[index]!, "canonHash");
    const rawValue = rawHashes === null ? null : rawHashes[index]!;
    const rawHash = rawValue === null ? null : requireUint32(rawValue, "rawHash");
    const anchor = anchors[index]!;
    if (anchor.length !== HASH_LEN) {
      throw new Error(`anchor must be 4 ASCII characters, got ${JSON.stringify(anchor)}`);
    }
    const c0 = anchor.charCodeAt(0);
    const c1 = anchor.charCodeAt(1);
    const c2 = anchor.charCodeAt(2);
    const c3 = anchor.charCodeAt(3);
    if (checked) {
      if (!isAnchorCode(c0) || !isAnchorCode(c1) || !isAnchorCode(c2) || !isAnchorCode(c3)) {
        throw new Error(
          `anchor must be a production anchor spelling, got ${JSON.stringify(anchor)}`,
        );
      }
    } else if (c0 > 0x7f || c1 > 0x7f || c2 > 0x7f || c3 > 0x7f) {
      throw new Error(`anchor must be ASCII, got ${JSON.stringify(anchor)}`);
    }
    let anchorWord = (c0 | (c1 << 8) | (c2 << 16) | (c3 << 24)) >>> 0;
    if (rawHash === null) anchorWord |= NO_RAW_HASH_BIT;
    view.setUint32(offset, lineId, true);
    view.setUint32(offset + 4, canonHash, true);
    view.setUint32(offset + 8, rawHash ?? 0, true);
    view.setUint32(offset + ANCHOR_OFFSET, anchorWord, true);
  }
  return bytes;
}

export function encodeSnapshotLineageColumns(
  anchors: readonly string[],
  lineIds: ArrayLike<number>,
  canonHashes: ArrayLike<number>,
  rawHashes: ArrayLike<number | null> | null,
): Uint8Array {
  return encodeLineageColumns(anchors, lineIds, canonHashes, rawHashes, false);
}

/** Checked encode: validates production anchor codes and stamps bytes for one-shot binding. */
export function encodeCheckedSnapshotLineageColumns(
  anchors: readonly string[],
  lineIds: ArrayLike<number>,
  canonHashes: ArrayLike<number>,
  rawHashes: ArrayLike<number | null> | null,
): Uint8Array {
  const bytes = encodeLineageColumns(anchors, lineIds, canonHashes, rawHashes, true);
  checkedSnapshotLineageBytes.add(bytes);
  return bytes;
}

function makeBoundLineage(
  internalBytes: Uint8Array,
  lineCount: number,
  snapshotId: number,
  snapshotHash: string,
): ValidatedSnapshotLineage {
  const view = {
    lineCount,
    snapshotId,
    snapshotHash,
    [VALIDATED_SNAPSHOT_LINEAGE_BRAND]: true as const,
    get bytes(): Uint8Array {
      return internalBytes.slice();
    },
  };
  Object.freeze(view);
  const lineage = view as ValidatedSnapshotLineage;
  boundSnapshotLineages.set(lineage, { bytes: internalBytes, lineCount, snapshotId, snapshotHash });
  return lineage;
}

function requireSnapshotIdentity(identity: { snapshotId: number; snapshotHash: string }): {
  snapshotId: number;
  snapshotHash: string;
} {
  if (typeof identity !== "object" || identity === null) {
    throw new Error("snapshot lineage requires a snapshot identity");
  }
  const { snapshotId, snapshotHash } = identity;
  if (!Number.isSafeInteger(snapshotId) || snapshotId < 0) {
    throw new Error(`snapshotId must be a non-negative safe integer, got ${String(snapshotId)}`);
  }
  if (typeof snapshotHash !== "string" || snapshotHash.length === 0) {
    throw new Error("snapshot lineage requires a non-empty snapshotHash");
  }
  return { snapshotId, snapshotHash };
}

function bindCheckedBytes(
  bytes: Uint8Array,
  lineCount: number,
  identity: { snapshotId: number; snapshotHash: string },
): ValidatedSnapshotLineage {
  const { snapshotId, snapshotHash } = requireSnapshotIdentity(identity);
  if (
    !Number.isSafeInteger(lineCount) ||
    lineCount < 0 ||
    bytes.byteLength !== lineCount * SNAPSHOT_LINEAGE_BYTES_PER_LINE
  ) {
    throw new Error(
      `bindCheckedSnapshotLineage lineCount ${String(lineCount)} does not match ${bytes.byteLength} checked bytes`,
    );
  }
  if (isDetachedBytes(bytes)) {
    throw new Error("bindCheckedSnapshotLineage requires non-detached checked bytes");
  }
  checkedSnapshotLineageBytes.delete(bytes);
  return makeBoundLineage(bytes, lineCount, snapshotId, snapshotHash);
}

/** One-shot zero-copy bind for bytes minted by `encodeCheckedSnapshotLineageColumns`. */
export function bindCheckedSnapshotLineage(
  bytes: Uint8Array,
  lineCount: number,
  identity: { snapshotId: number; snapshotHash: string },
): ValidatedSnapshotLineage {
  if (!(bytes instanceof Uint8Array) || !checkedSnapshotLineageBytes.has(bytes)) {
    throw new Error(
      "bindCheckedSnapshotLineage requires bytes produced by encodeCheckedSnapshotLineageColumns",
    );
  }
  return bindCheckedBytes(bytes, lineCount, identity);
}

/** Checked encode + persist + zero-copy bind: no mutable reference escapes to the caller. */
export function encodeAndBindCheckedSnapshotLineageColumns(
  anchors: readonly string[],
  lineIds: ArrayLike<number>,
  canonHashes: ArrayLike<number>,
  rawHashes: ArrayLike<number | null> | null,
  persist: (bytes: Uint8Array) => { snapshotId: number; snapshotHash: string } | null,
): ValidatedSnapshotLineage | null {
  const bytes = encodeCheckedSnapshotLineageColumns(anchors, lineIds, canonHashes, rawHashes);
  let identity: { snapshotId: number; snapshotHash: string } | null;
  try {
    identity = persist(bytes);
  } finally {
    checkedSnapshotLineageBytes.delete(bytes);
  }
  if (identity === null) return null;
  const { snapshotId, snapshotHash } = requireSnapshotIdentity(identity);
  if (isDetachedBytes(bytes)) {
    throw new Error("encodeAndBindCheckedSnapshotLineageColumns requires non-detached bytes");
  }
  return makeBoundLineage(bytes, anchors.length, snapshotId, snapshotHash);
}

export function prepareSnapshotLineage(
  blob: Uint8Array | ArrayBuffer | null | undefined,
  lineCount: number,
  identity: { snapshotId: number; snapshotHash: string },
): ValidatedSnapshotLineage | null {
  if (typeof identity !== "object" || identity === null) return null;
  const { snapshotId, snapshotHash } = identity;
  if (!Number.isSafeInteger(snapshotId) || snapshotId < 0) return null;
  if (typeof snapshotHash !== "string" || snapshotHash.length === 0) return null;
  const validated = validateSnapshotLineageBlob(blob, lineCount);
  if (validated === null) return null;
  const internalBytes = new Uint8Array(validated.byteLength);
  internalBytes.set(validated);
  return makeBoundLineage(internalBytes, lineCount, snapshotId, snapshotHash);
}

export function validatedSnapshotLineageMatches(
  lineage: ValidatedSnapshotLineage,
  snapshotId: number,
  snapshotHash: string,
): boolean {
  const record = boundLineageOf(lineage);
  return (
    record !== null && record.snapshotId === snapshotId && record.snapshotHash === snapshotHash
  );
}

/** Immutable byte-backed view of one committed snapshot's packed lineage. */
export interface LoadedSnapshotView {
  readonly snapshotId: number;
  readonly snapshotHash: string;
  readonly lineCount: number;
  readonly bytes: Uint8Array;
  anchorAt(index: number): string;
  lineIdAt(index: number): number;
  canonHashAt(index: number): number;
  rawHashAt(index: number): number | null;
  anchors(): string[];
  lineIds(): Uint32Array;
  digests(): { canonHashes: Uint32Array; rawHashes: Uint32Array | undefined };
  entries(): DecodedSnapshotLineageLine[];
}

export interface RowBoundLoadedViewMeta {
  readonly path: string;
  readonly snapshotId: number;
  readonly snapshotHash: string;
}

const rowBoundLoadedViewMetas = new WeakMap<object, RowBoundLoadedViewMeta>();

export function rowBoundLoadedViewMeta(
  view: LoadedSnapshotView | undefined | null,
): RowBoundLoadedViewMeta | null {
  if (typeof view !== "object" || view === null) return null;
  return rowBoundLoadedViewMetas.get(view) ?? null;
}

function makeLoadedSnapshotView(
  record: BoundSnapshotLineage,
  rowMeta?: RowBoundLoadedViewMeta,
): LoadedSnapshotView {
  const { bytes, lineCount, snapshotId, snapshotHash } = record;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let idsCache: Uint32Array | undefined;
  let digestsCache: { canonHashes: Uint32Array; rawHashes: Uint32Array | undefined } | undefined;
  let anchorsCache: string[] | undefined;
  const at = (index: number): number => {
    if (!Number.isInteger(index) || index < 0 || index >= lineCount) {
      throw new Error(`snapshot lineage index ${index} out of range for ${lineCount} lines`);
    }
    return index * SNAPSHOT_LINEAGE_BYTES_PER_LINE;
  };
  const loaded: LoadedSnapshotView = {
    snapshotId,
    snapshotHash,
    lineCount,
    get bytes(): Uint8Array {
      return bytes.slice();
    },
    anchorAt: (index) => {
      const offset = at(index) + ANCHOR_OFFSET;
      return String.fromCharCode(
        bytes[offset]! & ANCHOR_MASK,
        bytes[offset + 1]!,
        bytes[offset + 2]!,
        bytes[offset + 3]!,
      );
    },
    lineIdAt: (index) => view.getUint32(at(index), true),
    canonHashAt: (index) => view.getUint32(at(index) + 4, true),
    rawHashAt: (index) => {
      const offset = at(index);
      return (bytes[offset + ANCHOR_OFFSET]! & NO_RAW_HASH_BIT) !== 0
        ? null
        : view.getUint32(offset + 8, true);
    },
    anchors: () => {
      if (anchorsCache === undefined) {
        const decoded: string[] = [];
        for (let index = 0; index < lineCount; index++) {
          const offset = index * SNAPSHOT_LINEAGE_BYTES_PER_LINE + ANCHOR_OFFSET;
          decoded.push(
            String.fromCharCode(
              bytes[offset]! & ANCHOR_MASK,
              bytes[offset + 1]!,
              bytes[offset + 2]!,
              bytes[offset + 3]!,
            ),
          );
        }
        anchorsCache = decoded;
      }
      return anchorsCache.slice();
    },
    lineIds: () => {
      if (idsCache === undefined) {
        const ids = new Uint32Array(lineCount);
        for (let index = 0; index < lineCount; index++) {
          ids[index] = view.getUint32(index * SNAPSHOT_LINEAGE_BYTES_PER_LINE, true);
        }
        idsCache = ids;
      }
      return idsCache.slice();
    },
    digests: () => {
      if (digestsCache === undefined) {
        const canonHashes = new Uint32Array(lineCount);
        const rawHashes = new Uint32Array(lineCount);
        let rawMissing = false;
        for (let index = 0; index < lineCount; index++) {
          const offset = index * SNAPSHOT_LINEAGE_BYTES_PER_LINE;
          canonHashes[index] = view.getUint32(offset + 4, true);
          if ((bytes[offset + ANCHOR_OFFSET]! & NO_RAW_HASH_BIT) !== 0) rawMissing = true;
          else rawHashes[index] = view.getUint32(offset + 8, true);
        }
        digestsCache = { canonHashes, rawHashes: rawMissing ? undefined : rawHashes };
      }
      return {
        canonHashes: Uint32Array.from(digestsCache.canonHashes),
        rawHashes:
          digestsCache.rawHashes === undefined
            ? undefined
            : Uint32Array.from(digestsCache.rawHashes),
      };
    },
    entries: () => decodeAllLinesInBytes(bytes, lineCount),
  };
  Object.freeze(loaded);
  if (rowMeta !== undefined) rowBoundLoadedViewMetas.set(loaded, Object.freeze({ ...rowMeta }));
  return loaded;
}

export function loadedSnapshotViewFromBlob(
  blob: Uint8Array | ArrayBuffer | null | undefined,
  lineCount: number,
  identity: { snapshotId: number; snapshotHash: string },
): LoadedSnapshotView | null {
  if (typeof identity !== "object" || identity === null) return null;
  const { snapshotId, snapshotHash } = identity;
  if (!Number.isSafeInteger(snapshotId) || snapshotId < 0) return null;
  if (typeof snapshotHash !== "string" || snapshotHash.length === 0) return null;
  const validated = validateSnapshotLineageBlob(blob, lineCount);
  if (validated === null) return null;
  const internalBytes = validated.slice();
  return makeLoadedSnapshotView({ bytes: internalBytes, lineCount, snapshotId, snapshotHash });
}

export function makeLoadedSnapshotViewFromRow(row: {
  path: string;
  snapshotId: number;
  snapshotHash: string;
  lineCount: number;
  lineage: Uint8Array | ArrayBuffer | null | undefined;
}): LoadedSnapshotView | null {
  const { path, snapshotId, snapshotHash, lineCount } = row;
  if (typeof path !== "string" || path.length === 0) return null;
  if (!Number.isSafeInteger(snapshotId) || snapshotId < 0) return null;
  if (typeof snapshotHash !== "string" || snapshotHash.length === 0) return null;
  const validated = validateSnapshotLineageBlob(row.lineage, lineCount);
  if (validated === null) return null;
  const internalBytes = validated.slice();
  return makeLoadedSnapshotView(
    { bytes: internalBytes, lineCount, snapshotId, snapshotHash },
    { path, snapshotId, snapshotHash },
  );
}

function lineIdsPresentInBytes(
  bytes: Uint8Array,
  lineCount: number,
  ids: ReadonlySet<number>,
): Set<number> {
  const found = new Set<number>();
  if (ids.size === 0) return found;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let remaining = ids.size;
  let offset = 0;
  for (let index = 0; index < lineCount; index++, offset += SNAPSHOT_LINEAGE_BYTES_PER_LINE) {
    const id = view.getUint32(offset, true);
    if (!ids.has(id) || found.has(id)) continue;
    found.add(id);
    remaining -= 1;
    if (remaining === 0) return found;
  }
  return found;
}

export function snapshotLineageLineIdsPresentIn(
  lineage: ValidatedSnapshotLineage,
  ids: ReadonlySet<number>,
): Set<number> {
  const record = boundLineageOf(lineage);
  if (record === null) return new Set<number>();
  return lineIdsPresentInBytes(record.bytes, record.lineCount, ids);
}

export function snapshotLineageLineIdsPresent(
  blob: Uint8Array | ArrayBuffer | null | undefined,
  lineCount: number,
  ids: ReadonlySet<number>,
): Set<number> {
  if (ids.size === 0) return new Set<number>();
  const bytes = validateSnapshotLineageBlob(blob, lineCount);
  if (bytes === null) return new Set<number>();
  return lineIdsPresentInBytes(bytes, lineCount, ids);
}

function decodeLine(
  bytes: Uint8Array,
  view: DataView,
  lineNumber: number,
  offset: number,
): DecodedSnapshotLineageLine {
  const firstAnchorByte = bytes[offset + ANCHOR_OFFSET]!;
  const rawMissing = (firstAnchorByte & NO_RAW_HASH_BIT) !== 0;
  return {
    lineNumber,
    lineId: view.getUint32(offset, true),
    canonHash: view.getUint32(offset + 4, true),
    rawHash: rawMissing ? null : view.getUint32(offset + 8, true),
    anchor: String.fromCharCode(
      firstAnchorByte & ANCHOR_MASK,
      bytes[offset + ANCHOR_OFFSET + 1]!,
      bytes[offset + ANCHOR_OFFSET + 2]!,
      bytes[offset + ANCHOR_OFFSET + 3]!,
    ),
  };
}

function recordCountOf(bytes: Uint8Array): number {
  if (bytes.byteLength % SNAPSHOT_LINEAGE_BYTES_PER_LINE !== 0) {
    throw new Error(
      `snapshot lineage blob length ${bytes.byteLength} is not a multiple of ${SNAPSHOT_LINEAGE_BYTES_PER_LINE}`,
    );
  }
  return bytes.byteLength / SNAPSHOT_LINEAGE_BYTES_PER_LINE;
}

function decodeAllLinesInBytes(bytes: Uint8Array, count: number): DecodedSnapshotLineageLine[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const lines: DecodedSnapshotLineageLine[] = Array.from({ length: count });
  for (let index = 0; index < count; index++) {
    lines[index] = decodeLine(bytes, view, index + 1, index * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
  }
  return lines;
}

export function decodeSnapshotLineage(
  blob: Uint8Array | ArrayBuffer | null | undefined,
): DecodedSnapshotLineageLine[] {
  const bytes = asBytes(blob);
  return decodeAllLinesInBytes(bytes, recordCountOf(bytes));
}

export function decodeSnapshotLineageValidated(
  lineage: ValidatedSnapshotLineage,
): DecodedSnapshotLineageLine[] {
  const record = boundLineageOf(lineage);
  if (record === null) return [];
  return decodeAllLinesInBytes(record.bytes, record.lineCount);
}

function decodeLinesInBytes(
  bytes: Uint8Array,
  lineCount: number,
  lineNumbers: readonly number[],
): DecodedSnapshotLineageLine[] {
  const unique = [...new Set(lineNumbers)]
    .filter(
      (lineNumber) => Number.isInteger(lineNumber) && lineNumber >= 1 && lineNumber <= lineCount,
    )
    .sort((left, right) => left - right);
  if (unique.length === 0) return [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const lines = Array.from<DecodedSnapshotLineageLine>({ length: unique.length });
  for (let index = 0; index < unique.length; index++) {
    const lineNumber = unique[index]!;
    lines[index] = decodeLine(
      bytes,
      view,
      lineNumber,
      (lineNumber - 1) * SNAPSHOT_LINEAGE_BYTES_PER_LINE,
    );
  }
  return lines;
}

export function decodeSnapshotLineageLinesIn(
  lineage: ValidatedSnapshotLineage,
  lineNumbers: readonly number[],
): DecodedSnapshotLineageLine[] {
  const record = boundLineageOf(lineage);
  if (record === null) return [];
  return decodeLinesInBytes(record.bytes, record.lineCount, lineNumbers);
}

export function decodeSnapshotLineageLines(
  blob: Uint8Array | ArrayBuffer | null | undefined,
  lineNumbers: readonly number[],
): DecodedSnapshotLineageLine[] {
  const bytes = asBytes(blob);
  const count = recordCountOf(bytes);
  return decodeLinesInBytes(bytes, count, lineNumbers);
}

export function decodeSnapshotLineageRange(
  blob: Uint8Array | ArrayBuffer | null | undefined,
  fromLine: number,
  toLine: number,
): DecodedSnapshotLineageLine[] {
  const bytes = asBytes(blob);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = recordCountOf(bytes);
  const start = Math.max(1, fromLine);
  const end = Math.min(count, toLine);
  if (start > end) return [];
  const lines: DecodedSnapshotLineageLine[] = Array.from({ length: end - start + 1 });
  for (let lineNumber = start; lineNumber <= end; lineNumber++) {
    lines[lineNumber - start] = decodeLine(
      bytes,
      view,
      lineNumber,
      (lineNumber - 1) * SNAPSHOT_LINEAGE_BYTES_PER_LINE,
    );
  }
  return lines;
}

export function decodeSnapshotLineageAnchors(
  blob: Uint8Array | ArrayBuffer | null | undefined,
): string[] {
  const bytes = asBytes(blob);
  const count = recordCountOf(bytes);
  const anchors: string[] = Array.from({ length: count });
  for (let index = 0; index < count; index++) {
    const offset = index * SNAPSHOT_LINEAGE_BYTES_PER_LINE + ANCHOR_OFFSET;
    anchors[index] = String.fromCharCode(
      bytes[offset]! & ANCHOR_MASK,
      bytes[offset + 1]!,
      bytes[offset + 2]!,
      bytes[offset + 3]!,
    );
  }
  return anchors;
}

export function decodeSnapshotLineageIds(
  blob: Uint8Array | ArrayBuffer | null | undefined,
): DecodedSnapshotLineageId[] {
  const bytes = asBytes(blob);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = recordCountOf(bytes);
  const ids: DecodedSnapshotLineageId[] = Array.from({ length: count });
  for (let index = 0; index < count; index++) {
    ids[index] = {
      lineNumber: index + 1,
      lineId: view.getUint32(index * SNAPSHOT_LINEAGE_BYTES_PER_LINE, true),
    };
  }
  return ids;
}

/** True when `blob`'s packed anchors equal `anchors` byte-wise record-for-record. */
export function snapshotLineageAnchorsMatch(
  blob: Uint8Array | ArrayBuffer | null | undefined,
  anchors: readonly string[],
): boolean {
  const bytes = asBytes(blob);
  if (bytes.byteLength !== anchors.length * SNAPSHOT_LINEAGE_BYTES_PER_LINE) return false;
  for (let index = 0; index < anchors.length; index++) {
    const anchor = anchors[index]!;
    if (anchor.length !== 4) return false;
    const offset = index * SNAPSHOT_LINEAGE_BYTES_PER_LINE + ANCHOR_OFFSET;
    if (
      (bytes[offset]! & ANCHOR_MASK) !== anchor.charCodeAt(0) ||
      bytes[offset + 1]! !== anchor.charCodeAt(1) ||
      bytes[offset + 2]! !== anchor.charCodeAt(2) ||
      bytes[offset + 3]! !== anchor.charCodeAt(3)
    ) {
      return false;
    }
  }
  return true;
}

export function snapshotLineageDedupedMirrorEquals(
  blob: Uint8Array | ArrayBuffer | null | undefined,
  values: readonly (string | null)[],
): boolean {
  const bytes = asBytes(blob);
  if (bytes.byteLength !== values.length * SNAPSHOT_LINEAGE_BYTES_PER_LINE) return false;
  const count = values.length;
  if (count === 0) return true;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const wordAt = (index: number): number =>
    view.getUint32(index * SNAPSHOT_LINEAGE_BYTES_PER_LINE + ANCHOR_OFFSET, true) &
    ~NO_RAW_HASH_BIT;
  const lastIndexByWord = new Map<number, number>();
  for (let index = 0; index < count; index++) lastIndexByWord.set(wordAt(index), index);
  for (let index = 0; index < count; index++) {
    const value = values[index];
    const isLast = lastIndexByWord.get(wordAt(index)) === index;
    if (value === null || value === undefined) {
      if (isLast) return false;
      continue;
    }
    if (!isLast || value.length !== 4) return false;
    const word =
      (value.charCodeAt(0) |
        (value.charCodeAt(1) << 8) |
        (value.charCodeAt(2) << 16) |
        (value.charCodeAt(3) << 24)) >>>
      0;
    if (word !== wordAt(index)) return false;
  }
  return true;
}

export function snapshotLineageDisplacedAnchors(
  blob: Uint8Array | ArrayBuffer | null | undefined,
  keep: ReadonlySet<string>,
): string[] {
  const bytes = asBytes(blob);
  if (bytes.byteLength % SNAPSHOT_LINEAGE_BYTES_PER_LINE !== 0) return [];
  const count = bytes.byteLength / SNAPSHOT_LINEAGE_BYTES_PER_LINE;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const wordAt = (index: number): number =>
    view.getUint32(index * SNAPSHOT_LINEAGE_BYTES_PER_LINE + ANCHOR_OFFSET, true) &
    ~NO_RAW_HASH_BIT;
  const lastIndexByWord = new Map<number, number>();
  for (let index = 0; index < count; index++) lastIndexByWord.set(wordAt(index), index);
  const displaced: string[] = [];
  for (let index = 0; index < count; index++) {
    if (lastIndexByWord.get(wordAt(index)) !== index) continue;
    const offset = index * SNAPSHOT_LINEAGE_BYTES_PER_LINE + ANCHOR_OFFSET;
    const anchor = String.fromCharCode(
      bytes[offset]! & ANCHOR_MASK,
      bytes[offset + 1]!,
      bytes[offset + 2]!,
      bytes[offset + 3]!,
    );
    if (!keep.has(anchor)) displaced.push(anchor);
  }
  return displaced;
}

/** The packed anchor word of one spelling (first byte masked), or `null` for a malformed one. */
export function anchorWordOf(anchor: string): number | null {
  if (anchor.length !== 4) return null;
  return (
    ((anchor.charCodeAt(0) & ANCHOR_MASK) |
      (anchor.charCodeAt(1) << 8) |
      (anchor.charCodeAt(2) << 16) |
      (anchor.charCodeAt(3) << 24)) >>>
    0
  );
}

/** The packed anchor words of a validated blob, or `null` when the blob is not well-formed. */
export function snapshotLineageAnchorWords(
  blob: Uint8Array | ArrayBuffer | null | undefined,
): Set<number> | null {
  const bytes = asBytes(blob);
  if (bytes.byteLength % SNAPSHOT_LINEAGE_BYTES_PER_LINE !== 0) return null;
  const count = bytes.byteLength / SNAPSHOT_LINEAGE_BYTES_PER_LINE;
  if (validateSnapshotLineageBlob(bytes, count) === null) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const words = new Set<number>();
  for (let index = 0; index < count; index++) {
    words.add(
      view.getUint32(index * SNAPSHOT_LINEAGE_BYTES_PER_LINE + ANCHOR_OFFSET, true) &
        ~NO_RAW_HASH_BIT,
    );
  }
  return words;
}

/** Stream a validated lineage record-by-record without allocating row objects. */
export function visitValidatedSnapshotLineage(
  lineage: ValidatedSnapshotLineage,
  visit: (
    index: number,
    lineId: number,
    canonHash: number,
    rawHash: number | null,
    anchor: string,
  ) => void,
): void {
  const record = boundLineageOf(lineage);
  if (record === null) return;
  const { bytes, lineCount } = record;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let index = 0; index < lineCount; index++) {
    const offset = index * SNAPSHOT_LINEAGE_BYTES_PER_LINE;
    const firstAnchorByte = bytes[offset + ANCHOR_OFFSET]!;
    const rawMissing = (firstAnchorByte & NO_RAW_HASH_BIT) !== 0;
    const anchor = String.fromCharCode(
      firstAnchorByte & ANCHOR_MASK,
      bytes[offset + ANCHOR_OFFSET + 1]!,
      bytes[offset + ANCHOR_OFFSET + 2]!,
      bytes[offset + ANCHOR_OFFSET + 3]!,
    );
    visit(
      index,
      view.getUint32(offset, true),
      view.getUint32(offset + 4, true),
      rawMissing ? null : view.getUint32(offset + 8, true),
      anchor,
    );
  }
}

/** Splice a validated range's replacements into packed columns (used by packed-lineage tests). */
export function spliceSnapshotLineageValues(
  blob: Uint8Array | ArrayBuffer | null | undefined,
  fromLine: number,
  deleteCount: number,
  inserted: readonly SnapshotLineageLine[],
): Uint8Array {
  const lines = decodeSnapshotLineage(blob);
  const start = Math.max(0, fromLine - 1);
  const removed = Math.max(0, deleteCount);
  lines.splice(
    start,
    removed,
    ...inserted.map((line, index) => ({
      lineNumber: start + index + 1,
      ...line,
    })),
  );
  return encodeSnapshotLineageColumns(
    lines.map((line) => line.anchor),
    lines.map((line) => line.lineId),
    lines.map((line) => line.canonHash),
    lines.map((line) => line.rawHash),
  );
}

function parseLegacyDigest(value: unknown): number | null {
  if (typeof value !== "string" || !/^(?:0|[1-9]\d{0,9})$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 0xffffffff) return null;
  return parsed >>> 0;
}

function parseLegacyLineId(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    return null;
  }
  return value >>> 0;
}

function isTransaction(db: DatabaseSync): boolean {
  // SAFETY: node:sqlite exposes isTransaction at runtime although its public type omits it.
  return (db as unknown as { isTransaction?: boolean }).isTransaction === true;
}

function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { name?: string } | undefined;
  return row?.name === table;
}

function columnExists(db: DatabaseSync, table: string, column: string): boolean {
  const rows = db.prepare("SELECT name FROM pragma_table_info(?)").all(table) as {
    name: string;
  }[];
  return rows.some((row) => row.name === column);
}

interface LegacyRow {
  line_number: unknown;
  line_id: unknown;
  canon_hash: unknown;
  raw_hash: unknown;
  anchor: unknown;
}

interface PendingSnapshot {
  snapshot_id: number;
  path: string;
  snapshot_hash: string;
  line_count: number;
}

/**
 * Transactional, fail-closed migration from row-oriented `line_lineage` into
 * `file_snapshots.lineage`. Any malformed digest/id/anchor/count aborts the whole migration and
 * rolls back; values are never coerced, truncated, or dropped. Ref: ADR-0070 decision 2.
 */
export function migrateLineageToPackedColumns(db: DatabaseSync): void {
  if (!tableExists(db, "file_snapshots")) return;
  const legacyExists = tableExists(db, "line_lineage");
  const ownedTransaction = !isTransaction(db);
  if (ownedTransaction) db.exec("BEGIN IMMEDIATE");
  try {
    if (!columnExists(db, "file_snapshots", "lineage")) {
      db.exec("ALTER TABLE file_snapshots ADD COLUMN lineage BLOB");
    }
    if (!columnExists(db, "file_snapshots", "stat_key")) {
      db.exec("ALTER TABLE file_snapshots ADD COLUMN stat_key TEXT");
    }
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_snapshots_path_stat ON file_snapshots (path, stat_key)",
    );
    if (legacyExists) {
      const rawPendingRows = db
        .prepare(
          "SELECT snapshot_id, path, snapshot_hash, line_count FROM file_snapshots WHERE lineage IS NULL",
        )
        .all();
      // SAFETY: the SELECT list names these four columns; node:sqlite rows are untyped.
      const pendingRows = rawPendingRows as unknown as PendingSnapshot[];
      const hasRawColumn = columnExists(db, "line_lineage", "raw_hash");
      const selectRows = hasRawColumn
        ? db.prepare(
            "SELECT line_number, line_id, canon_hash, raw_hash, anchor FROM line_lineage " +
              "WHERE snapshot_id = ? ORDER BY line_number ASC",
          )
        : db.prepare(
            "SELECT line_number, line_id, canon_hash, NULL AS raw_hash, anchor FROM line_lineage " +
              "WHERE snapshot_id = ? ORDER BY line_number ASC",
          );
      const update = db.prepare("UPDATE file_snapshots SET lineage = ? WHERE snapshot_id = ?");
      for (const snapshot of pendingRows) {
        // SAFETY: the SELECT list names these five columns; node:sqlite rows are untyped.
        const rows = selectRows.all(snapshot.snapshot_id) as unknown as LegacyRow[];
        if (!Number.isInteger(snapshot.line_count) || snapshot.line_count < 0) {
          throw new Error(
            `corrupt legacy snapshot lineage (${snapshot.path}): invalid line_count ${String(snapshot.line_count)}`,
          );
        }
        if (rows.length !== snapshot.line_count) {
          throw new Error(
            `corrupt legacy snapshot lineage (${snapshot.path}): ${rows.length} rows for line_count ${snapshot.line_count}`,
          );
        }
        const anchors: string[] = [];
        anchors.length = rows.length;
        const lineIds: number[] = [];
        lineIds.length = rows.length;
        const canonHashes: number[] = [];
        canonHashes.length = rows.length;
        const rawHashes: (number | null)[] = [];
        rawHashes.length = rows.length;
        for (let index = 0; index < rows.length; index++) {
          const row = rows[index]!;
          if (row.line_number !== index + 1) {
            throw new Error(
              `corrupt legacy snapshot lineage (${snapshot.path}): line_number ${String(row.line_number)} at expected ${index + 1}`,
            );
          }
          const lineId = parseLegacyLineId(row.line_id);
          if (lineId === null) {
            throw new Error(
              `corrupt legacy snapshot lineage (${snapshot.path}): invalid line_id ${String(row.line_id)} at line ${index + 1}`,
            );
          }
          const canonHash = parseLegacyDigest(row.canon_hash);
          if (canonHash === null) {
            throw new Error(
              `corrupt legacy snapshot lineage (${snapshot.path}): invalid canon_hash ${String(row.canon_hash)} at line ${index + 1}`,
            );
          }
          const rawHash = row.raw_hash === null ? null : parseLegacyDigest(row.raw_hash);
          if (row.raw_hash !== null && rawHash === null) {
            throw new Error(
              `corrupt legacy snapshot lineage (${snapshot.path}): invalid raw_hash ${String(row.raw_hash)} at line ${index + 1}`,
            );
          }
          if (!isAnchorSpelling(row.anchor)) {
            throw new Error(
              `corrupt legacy snapshot lineage (${snapshot.path}): invalid anchor ${String(row.anchor)} at line ${index + 1}`,
            );
          }
          anchors[index] = row.anchor;
          lineIds[index] = lineId;
          canonHashes[index] = canonHash;
          rawHashes[index] = rawHash;
        }
        update.run(
          encodeCheckedSnapshotLineageColumns(anchors, lineIds, canonHashes, rawHashes),
          snapshot.snapshot_id,
        );
      }
      if (legacyExists) db.exec("DROP TABLE line_lineage");
    }
    if (ownedTransaction) db.exec("COMMIT");
  } catch (error) {
    if (ownedTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch (rollbackError) {
        emitPluginNotice(`snapshot lineage migration rollback failed: ${String(rollbackError)}`);
      }
    }
    throw error;
  }
}

/**
 * The packed anchor word of an anchor spelling, or `null` for any other string: a malformed
 * string can pack to a live anchor's word, so membership gates on the spelling before the word.
 * Ref: docs/absorption-plan.md 2026-12-30 Phase 2
 */
export function anchorWordOrNull(anchor: string): number | null {
  return isAnchorSpelling(anchor) ? anchorWordOf(anchor) : null;
}

/** The packed anchor words of the anchors in `anchors`; a malformed spelling contributes none. */
export function anchorWordSetOf(anchors: readonly string[]): Set<number> {
  const words = new Set<number>();
  for (const anchor of anchors) {
    const word = anchorWordOrNull(anchor);
    if (word !== null) words.add(word);
  }
  return words;
}

export const SNAPSHOT_LINEAGE_CHUNK_LINES = 1024;
export const SNAPSHOT_LINEAGE_CHUNK_BYTES =
  SNAPSHOT_LINEAGE_CHUNK_LINES * SNAPSHOT_LINEAGE_BYTES_PER_LINE;
const SNAPSHOT_LINEAGE_CHUNK_HASH_BYTES = 8;
export const SNAPSHOT_LINEAGE_CHUNKED_MODE = "chunked";

const XXH32_P1 = 2654435761;
const XXH32_P2 = 2246822519;
const XXH32_P3 = 3266489917;
const XXH32_P4 = 668265263;
const XXH32_P5 = 374761393;

function rotl32(x: number, r: number): number {
  return (x << r) | (x >>> (32 - r)) | 0;
}

/** Pure-JS XXH32 over raw bytes; chunk keys only need internal consistency across write, read and migration. */
export function xxh32Bytes(input: Uint8Array, seed = 0): number {
  const len = input.byteLength;
  const view = new DataView(input.buffer, input.byteOffset, len);
  const s = seed >>> 0;
  let p = 0;
  let h: number;
  if (len >= 16) {
    let v1 = (s + XXH32_P1 + XXH32_P2) | 0;
    let v2 = (s + XXH32_P2) | 0;
    let v3 = s | 0;
    let v4 = (s - XXH32_P1) | 0;
    const limit = len - 16;
    do {
      v1 = Math.imul(rotl32((v1 + Math.imul(view.getUint32(p, true), XXH32_P2)) | 0, 13), XXH32_P1);
      p += 4;
      v2 = Math.imul(rotl32((v2 + Math.imul(view.getUint32(p, true), XXH32_P2)) | 0, 13), XXH32_P1);
      p += 4;
      v3 = Math.imul(rotl32((v3 + Math.imul(view.getUint32(p, true), XXH32_P2)) | 0, 13), XXH32_P1);
      p += 4;
      v4 = Math.imul(rotl32((v4 + Math.imul(view.getUint32(p, true), XXH32_P2)) | 0, 13), XXH32_P1);
      p += 4;
    } while (p <= limit);
    h = (rotl32(v1, 1) + rotl32(v2, 7) + rotl32(v3, 12) + rotl32(v4, 18)) | 0;
  } else {
    h = (s + XXH32_P5) | 0;
  }
  h = (h + len) | 0;
  while (p + 4 <= len) {
    h = Math.imul(rotl32((h + Math.imul(view.getUint32(p, true), XXH32_P3)) | 0, 17), XXH32_P4);
    p += 4;
  }
  while (p < len) {
    h = Math.imul(rotl32((h + Math.imul(input[p]!, XXH32_P5)) | 0, 11), XXH32_P1);
    p++;
  }
  h ^= h >>> 15;
  h = Math.imul(h, XXH32_P2);
  h ^= h >>> 13;
  h = Math.imul(h, XXH32_P3);
  h ^= h >>> 16;
  return h >>> 0;
}

/** The 8-byte little-endian chunk key: XXH32 seed 0 then seed 0x9e3779b1 concatenated. */
export function lineageChunkHash(data: Uint8Array): Uint8Array {
  const hash = new Uint8Array(SNAPSHOT_LINEAGE_CHUNK_HASH_BYTES);
  const view = new DataView(hash.buffer, hash.byteOffset, hash.byteLength);
  view.setUint32(0, xxh32Bytes(data, 0), true);
  view.setUint32(4, xxh32Bytes(data, 0x9e3779b1), true);
  return hash;
}

export function chunkHashHex(hash: Uint8Array): string {
  let hex = "";
  for (const byte of hash) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

function lineageBytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function lineageChunkBytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  if (left.byteLength === 0) return true;
  return Buffer.compare(left, right) === 0;
}

const VALIDATED_LINEAGE_CHUNK_CACHE_MAX_BYTES = 16 * 1024 * 1024;

interface ValidatedLineageChunkEntry {
  data: Uint8Array;
  generation: number | null;
}

interface ValidatedLineageChunkCache {
  byHash: Map<string, ValidatedLineageChunkEntry>;
  totalBytes: number;
  highestGenerationSeen: number | null;
}

const validatedLineageChunkCaches = new WeakMap<DatabaseSync, ValidatedLineageChunkCache>();

function validatedLineageChunkCacheOf(db: DatabaseSync): ValidatedLineageChunkCache {
  let cache = validatedLineageChunkCaches.get(db);
  if (cache === undefined) {
    cache = { byHash: new Map(), totalBytes: 0, highestGenerationSeen: null };
    validatedLineageChunkCaches.set(db, cache);
  }
  return cache;
}

/** Process-local validation observability for tests and diagnostics. */
export function validatedLineageChunkCacheStats(db: DatabaseSync): {
  entries: number;
  bytes: number;
  highestGenerationSeen: number | null;
} {
  const cache = validatedLineageChunkCacheOf(db);
  return {
    entries: cache.byHash.size,
    bytes: cache.totalBytes,
    highestGenerationSeen: cache.highestGenerationSeen,
  };
}

export function validatedLineageChunkCacheStamp(db: DatabaseSync, hashHex: string): number | null {
  return validatedLineageChunkCacheOf(db).byHash.get(hashHex)?.generation ?? null;
}

function clearValidatedLineageChunkStamps(db: DatabaseSync): void {
  const cache = validatedLineageChunkCacheOf(db);
  for (const entry of cache.byHash.values()) entry.generation = null;
  const assembled = assembledLineageCaches.get(db);
  if (assembled !== undefined) {
    assembled.byKey.clear();
    assembled.totalBytes = 0;
  }
}

/** Clear the validated-chunk cache, stamps and assembled cache after a rollback or generation decrease. */
export function clearValidatedLineageChunkCache(db: DatabaseSync): void {
  const cache = validatedLineageChunkCacheOf(db);
  cache.byHash.clear();
  cache.totalBytes = 0;
  cache.highestGenerationSeen = null;
  clearValidatedLineageChunkStamps(db);
}

/** TEST-ONLY seam: forge a validated-cache entry to stage collision and ABA test states. */
export function seedValidatedLineageChunk_TEST_ONLY(
  db: DatabaseSync,
  hashHex: string,
  data: Uint8Array,
  generation: number | null,
): void {
  rememberValidatedLineageChunk(db, hashHex, data, generation);
}

function observeChunkGeneration(db: DatabaseSync, generation: number | null): void {
  if (generation === null) return;
  const cache = validatedLineageChunkCacheOf(db);
  if (cache.highestGenerationSeen !== null && generation < cache.highestGenerationSeen) {
    clearValidatedLineageChunkStamps(db);
    cache.highestGenerationSeen = generation;
  }
  if (cache.highestGenerationSeen === null || generation > cache.highestGenerationSeen) {
    cache.highestGenerationSeen = generation;
  }
}

function rememberValidatedLineageChunk(
  db: DatabaseSync,
  hashHex: string,
  data: Uint8Array,
  generation: number | null = null,
): void {
  const cache = validatedLineageChunkCacheOf(db);
  const existing = cache.byHash.get(hashHex);
  if (existing !== undefined && lineageChunkBytesEqual(existing.data, data)) {
    existing.generation = generation;
    return;
  }
  if (existing !== undefined) {
    cache.totalBytes -= existing.data.byteLength;
    cache.byHash.delete(hashHex);
  }
  const copy = data.slice();
  cache.byHash.set(hashHex, { data: copy, generation });
  cache.totalBytes += copy.byteLength;
  while (cache.totalBytes > VALIDATED_LINEAGE_CHUNK_CACHE_MAX_BYTES && cache.byHash.size > 1) {
    const oldestHex = cache.byHash.keys().next().value as string;
    cache.totalBytes -= cache.byHash.get(oldestHex)!.data.byteLength;
    cache.byHash.delete(oldestHex);
  }
}

function validatedLineageChunkGeneration(db: DatabaseSync, hashHex: string): number | null {
  return validatedLineageChunkCacheOf(db).byHash.get(hashHex)?.generation ?? null;
}

function validatedLineageChunkData(db: DatabaseSync, hashHex: string): Uint8Array | null {
  return validatedLineageChunkCacheOf(db).byHash.get(hashHex)?.data ?? null;
}

function stampValidatedLineageChunks(
  db: DatabaseSync,
  hashHexes: Iterable<string>,
  generation: number | null,
): void {
  if (generation === null) return;
  const cache = validatedLineageChunkCacheOf(db);
  for (const hashHex of hashHexes) {
    const entry = cache.byHash.get(hashHex);
    if (entry !== undefined) entry.generation = generation;
  }
}

function forgetValidatedLineageChunk(db: DatabaseSync, hashHex: string): void {
  const cache = validatedLineageChunkCacheOf(db);
  const existing = cache.byHash.get(hashHex);
  if (existing !== undefined) {
    cache.totalBytes -= existing.data.byteLength;
    cache.byHash.delete(hashHex);
  }
}

const ASSEMBLED_LINEAGE_CACHE_MAX_BYTES = 16 * 1024 * 1024;

interface AssembledLineageCache {
  byKey: Map<string, Uint8Array>;
  totalBytes: number;
}

const assembledLineageCaches = new WeakMap<DatabaseSync, AssembledLineageCache>();

function assembledLineageCacheOf(db: DatabaseSync): AssembledLineageCache {
  let cache = assembledLineageCaches.get(db);
  if (cache === undefined) {
    cache = { byKey: new Map(), totalBytes: 0 };
    assembledLineageCaches.set(db, cache);
  }
  return cache;
}

function assembledLineageCacheKey(
  db: DatabaseSync,
  hashes: readonly Uint8Array[],
  lineCount: number,
): string | null {
  let generation: number | null;
  try {
    generation = lineageChunkStmts(db).chunkGeneration();
  } catch {
    return null;
  }
  if (generation === null) return null;
  let manifestHex = "";
  for (const hash of hashes) manifestHex += chunkHashHex(hash);
  return `${generation}:${lineCount}:${manifestHex}`;
}

function rememberAssembledLineage(db: DatabaseSync, cacheKey: string, bytes: Uint8Array): void {
  const cache = assembledLineageCacheOf(db);
  const existing = cache.byKey.get(cacheKey);
  if (existing !== undefined && lineageChunkBytesEqual(existing, bytes)) return;
  if (existing !== undefined) {
    cache.totalBytes -= existing.byteLength;
    cache.byKey.delete(cacheKey);
  }
  const copy = bytes.slice();
  cache.byKey.set(cacheKey, copy);
  cache.totalBytes += copy.byteLength;
  while (cache.totalBytes > ASSEMBLED_LINEAGE_CACHE_MAX_BYTES && cache.byKey.size > 1) {
    const oldestKey = cache.byKey.keys().next().value as string;
    cache.totalBytes -= cache.byKey.get(oldestKey)!.byteLength;
    cache.byKey.delete(oldestKey);
  }
}

function snapshotLineageChunkCount(lineCount: number): number {
  return lineCount <= 0 ? 0 : Math.ceil(lineCount / SNAPSHOT_LINEAGE_CHUNK_LINES);
}

function chunkLinesAt(lineCount: number, chunkIndex: number): number {
  return Math.min(
    SNAPSHOT_LINEAGE_CHUNK_LINES,
    lineCount - chunkIndex * SNAPSHOT_LINEAGE_CHUNK_LINES,
  );
}

/** Parse a manifest into ordered 8-byte chunk hashes; exact length for `lineCount` and bounded by `SERVED_MAX_LINES`. */
export function parseChunkManifest(
  manifest: Uint8Array | ArrayBuffer | null | undefined,
  lineCount: number,
): Uint8Array[] | null {
  if (manifest === null || manifest === undefined) return null;
  if (!Number.isSafeInteger(lineCount) || lineCount < 0) return null;
  if (lineCount > SERVED_MAX_LINES) return null;
  const bytes = asBytes(manifest);
  if (
    bytes.byteLength !==
    snapshotLineageChunkCount(lineCount) * SNAPSHOT_LINEAGE_CHUNK_HASH_BYTES
  ) {
    return null;
  }
  const hashes: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += SNAPSHOT_LINEAGE_CHUNK_HASH_BYTES) {
    hashes.push(bytes.slice(offset, offset + SNAPSHOT_LINEAGE_CHUNK_HASH_BYTES));
  }
  return hashes;
}

/** Hex keys of every chunk a manifest references, or `null` when the manifest is invalid. */
export function chunkHashKeysOfManifest(
  manifest: Uint8Array | ArrayBuffer | null | undefined,
  lineCount: number,
): Set<string> | null {
  const hashes = parseChunkManifest(manifest, lineCount);
  if (hashes === null) return null;
  return new Set(hashes.map(chunkHashHex));
}

interface LineageChunkStmts {
  getChunk: (hash: Uint8Array) => { data: Uint8Array } | undefined;
  getChunks: (hashes: readonly Uint8Array[]) => Map<string, Uint8Array>;
  getChunkHashes: (hashes: readonly Uint8Array[]) => Set<string>;
  chunkGeneration: () => number | null;
  insertChunk: (hash: Uint8Array, data: Uint8Array) => void;
  replaceChunk: (hash: Uint8Array, data: Uint8Array) => void;
}

const lineageChunkStmtsCache = new WeakMap<DatabaseSync, LineageChunkStmts>();

function lineageChunkStmts(db: DatabaseSync): LineageChunkStmts {
  let cached = lineageChunkStmtsCache.get(db);
  if (cached === undefined) {
    const getStmt = db.prepare(`SELECT data FROM lineage_chunks WHERE chunk_hash = ?`);
    const insertStmt = db.prepare(
      `INSERT OR IGNORE INTO lineage_chunks (chunk_hash, data) VALUES (?, ?)`,
    );
    const deleteStmt = db.prepare(`DELETE FROM lineage_chunks WHERE chunk_hash = ?`);
    const getManyStmts = new Map<number, StatementSync>();
    const getHashStmts = new Map<number, StatementSync>();
    const getHashStmtFor = (count: number): StatementSync => {
      let stmt = getHashStmts.get(count);
      if (stmt === undefined) {
        const placeholders = Array.from({ length: count }, () => "?").join(", ");
        stmt = db.prepare(
          "SELECT chunk_hash FROM lineage_chunks WHERE chunk_hash IN (" + placeholders + ")",
        );
        getHashStmts.set(count, stmt);
      }
      return stmt;
    };
    let generationStmt: StatementSync | undefined;
    const getManyStmtFor = (count: number): StatementSync => {
      let stmt = getManyStmts.get(count);
      if (stmt === undefined) {
        const placeholders = Array.from({ length: count }, () => "?").join(", ");
        stmt = db.prepare(
          "SELECT chunk_hash, data FROM lineage_chunks WHERE chunk_hash IN (" + placeholders + ")",
        );
        getManyStmts.set(count, stmt);
      }
      return stmt;
    };
    cached = {
      getChunk: (hash) => getStmt.get(hash) as { data: Uint8Array } | undefined,
      getChunks: (hashes) => {
        const unique = new Map<string, Uint8Array>();
        for (const hash of hashes) unique.set(chunkHashHex(hash), hash);
        const byHex = new Map<string, Uint8Array>();
        if (unique.size === 0) return byHex;
        const uniqueValues = [...unique.values()];
        for (let batchStart = 0; batchStart < uniqueValues.length; batchStart += 256) {
          const batch = uniqueValues.slice(batchStart, batchStart + 256);
          const rows = getManyStmtFor(batch.length).all(...batch) as {
            chunk_hash: Uint8Array;
            data: Uint8Array;
          }[];
          for (const row of rows) {
            byHex.set(chunkHashHex(asBytes(row.chunk_hash)), asBytes(row.data));
          }
        }
        return byHex;
      },
      getChunkHashes: (hashes) => {
        const unique = new Map<string, Uint8Array>();
        for (const hash of hashes) unique.set(chunkHashHex(hash), hash);
        const hexes = new Set<string>();
        if (unique.size === 0) return hexes;
        const uniqueValues = [...unique.values()];
        for (let batchStart = 0; batchStart < uniqueValues.length; batchStart += 256) {
          const batch = uniqueValues.slice(batchStart, batchStart + 256);
          const rows = getHashStmtFor(batch.length).all(...batch) as {
            chunk_hash: Uint8Array;
          }[];
          for (const row of rows) hexes.add(chunkHashHex(asBytes(row.chunk_hash)));
        }
        return hexes;
      },
      chunkGeneration: () => {
        try {
          generationStmt ??= db.prepare(`SELECT generation FROM snapshot_chunk_bytes WHERE id = 1`);
          const row = generationStmt.get() as { generation?: unknown } | undefined;
          const generation = row?.generation;
          const value =
            typeof generation === "number" && Number.isSafeInteger(generation) && generation >= 0
              ? generation
              : null;
          observeChunkGeneration(db, value);
          return value;
        } catch {
          generationStmt = undefined;
          return null;
        }
      },
      insertChunk: (hash, data) => {
        insertStmt.run(hash, data);
      },
      replaceChunk: (hash, data) => {
        deleteStmt.run(hash);
        insertStmt.run(hash, data);
      },
    };
    lineageChunkStmtsCache.set(db, cached);
  }
  return cached;
}

function validatedLineageChunk(
  db: DatabaseSync,
  data: Uint8Array,
  expectedHash: Uint8Array,
  linesInChunk: number,
  generationAtFetch: number | null,
): Uint8Array | null {
  if (data.byteLength !== linesInChunk * SNAPSHOT_LINEAGE_BYTES_PER_LINE) return null;
  const hashHex = chunkHashHex(expectedHash);
  const cached = validatedLineageChunkCacheOf(db).byHash.get(hashHex);
  if (cached !== undefined && lineageChunkBytesEqual(cached.data, data)) {
    cached.generation = generationAtFetch;
    return data;
  }
  if (!lineageBytesEqual(lineageChunkHash(data), expectedHash)) return null;
  if (validateSnapshotLineageBlob(data, linesInChunk) === null) return null;
  rememberValidatedLineageChunk(db, hashHex, data, generationAtFetch);
  return data;
}

function fetchValidatedLineageChunks(
  db: DatabaseSync,
  hashes: readonly Uint8Array[],
  lineCount: number,
  firstChunkIndex: number,
): Uint8Array[] | null {
  if (hashes.length === 0) return [];
  let generationAtFetch: number | null;
  let byHex: Map<string, Uint8Array>;
  try {
    const stmts = lineageChunkStmts(db);
    generationAtFetch = stmts.chunkGeneration();
    byHex = stmts.getChunks(hashes);
  } catch {
    return null;
  }
  const chunks: Uint8Array[] = [];
  for (let index = 0; index < hashes.length; index++) {
    const data = byHex.get(chunkHashHex(hashes[index]!));
    if (data === undefined) return null;
    const chunk = validatedLineageChunk(
      db,
      data,
      hashes[index]!,
      chunkLinesAt(lineCount, firstChunkIndex + index),
      generationAtFetch,
    );
    if (chunk === null) return null;
    chunks.push(chunk);
  }
  return chunks;
}

/** Assemble a chunked snapshot's full packed lineage; `null` fails closed on any invalid or missing chunk. */
export function assembleChunkedLineageBytes(
  db: DatabaseSync,
  manifest: Uint8Array | ArrayBuffer | null | undefined,
  lineCount: number,
): Uint8Array | null {
  const hashes = parseChunkManifest(manifest, lineCount);
  if (hashes === null) return null;
  if (hashes.length === 0) return new Uint8Array(0);
  const cacheKey = assembledLineageCacheKey(db, hashes, lineCount);
  if (cacheKey !== null) {
    const cached = assembledLineageCacheOf(db).byKey.get(cacheKey);
    if (cached !== undefined) return cached.slice();
  }
  const chunks = fetchValidatedLineageChunks(db, hashes, lineCount, 0);
  if (chunks === null) return null;
  const out = new Uint8Array(lineCount * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
  for (let index = 0; index < chunks.length; index++) {
    out.set(chunks[index]!, index * SNAPSHOT_LINEAGE_CHUNK_BYTES);
  }
  if (cacheKey !== null) rememberAssembledLineage(db, cacheKey, out);
  return out;
}

/** Assemble only the half-open line range `[startIndex, endIndexExclusive)` from overlapping chunks. */
export function assembleChunkedLineageRangeBytes(
  db: DatabaseSync,
  manifest: Uint8Array | ArrayBuffer | null | undefined,
  lineCount: number,
  startIndex: number,
  endIndexExclusive: number,
): Uint8Array | null {
  const hashes = parseChunkManifest(manifest, lineCount);
  if (hashes === null) return null;
  if (!Number.isInteger(startIndex) || !Number.isInteger(endIndexExclusive)) return null;
  const start = Math.max(0, startIndex);
  const end = Math.min(lineCount, endIndexExclusive);
  if (start > end) return null;
  if (start === end) return new Uint8Array(0);
  const firstChunk = Math.floor(start / SNAPSHOT_LINEAGE_CHUNK_LINES);
  const lastChunk = Math.floor((end - 1) / SNAPSHOT_LINEAGE_CHUNK_LINES);
  const chunks = fetchValidatedLineageChunks(
    db,
    hashes.slice(firstChunk, lastChunk + 1),
    lineCount,
    firstChunk,
  );
  if (chunks === null) return null;
  const out = new Uint8Array((end - start) * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
  for (let chunkOffset = 0; chunkOffset < chunks.length; chunkOffset++) {
    const index = firstChunk + chunkOffset;
    const chunk = chunks[chunkOffset]!;
    const chunkStartLine = index * SNAPSHOT_LINEAGE_CHUNK_LINES;
    const copyStart = Math.max(start, chunkStartLine);
    const copyEnd = Math.min(end, chunkStartLine + chunkLinesAt(lineCount, index));
    out.set(
      chunk.subarray(
        (copyStart - chunkStartLine) * SNAPSHOT_LINEAGE_BYTES_PER_LINE,
        (copyEnd - chunkStartLine) * SNAPSHOT_LINEAGE_BYTES_PER_LINE,
      ),
      (copyStart - start) * SNAPSHOT_LINEAGE_BYTES_PER_LINE,
    );
  }
  return out;
}

/** The validated packed bytes of one snapshot row, mode-sniffed: `chunked` assembles chunks, else legacy blob. */
export function resolveSnapshotLineageBytes(
  db: DatabaseSync,
  lineageMode: string | null | undefined,
  blob: Uint8Array | ArrayBuffer | null | undefined,
  lineCount: number,
): Uint8Array | null {
  if (lineageMode === SNAPSHOT_LINEAGE_CHUNKED_MODE) {
    return assembleChunkedLineageBytes(db, blob, lineCount);
  }
  return validateSnapshotLineageBlob(blob, lineCount);
}

/** The validated packed bytes of one row's half-open line range, fetching only overlapping chunks. */
export function resolveSnapshotLineageRangeBytes(
  db: DatabaseSync,
  lineageMode: string | null | undefined,
  blob: Uint8Array | ArrayBuffer | null | undefined,
  lineCount: number,
  startIndex: number,
  endIndexExclusive: number,
): Uint8Array | null {
  if (lineageMode === SNAPSHOT_LINEAGE_CHUNKED_MODE) {
    return assembleChunkedLineageRangeBytes(db, blob, lineCount, startIndex, endIndexExclusive);
  }
  const validated = validateSnapshotLineageBlob(blob, lineCount);
  if (validated === null) return null;
  if (!Number.isInteger(startIndex) || !Number.isInteger(endIndexExclusive)) return null;
  const start = Math.max(0, startIndex);
  const end = Math.min(lineCount, endIndexExclusive);
  if (start > end) return null;
  return validated.slice(
    start * SNAPSHOT_LINEAGE_BYTES_PER_LINE,
    end * SNAPSHOT_LINEAGE_BYTES_PER_LINE,
  );
}

/** Cut packed lineage bytes into 1024-line chunks with their content hashes and manifest. */
export function chunkPackedLineageBytes(packed: Uint8Array): {
  manifest: Uint8Array;
  chunks: readonly { hash: Uint8Array; data: Uint8Array }[];
} {
  if (packed.byteLength % SNAPSHOT_LINEAGE_BYTES_PER_LINE !== 0) {
    throw new Error(
      `packed lineage length ${packed.byteLength} is not a multiple of ${SNAPSHOT_LINEAGE_BYTES_PER_LINE}`,
    );
  }
  const chunks: { hash: Uint8Array; data: Uint8Array }[] = [];
  const manifest = new Uint8Array(
    snapshotLineageChunkCount(packed.byteLength / SNAPSHOT_LINEAGE_BYTES_PER_LINE) *
      SNAPSHOT_LINEAGE_CHUNK_HASH_BYTES,
  );
  for (
    let offset = 0, index = 0;
    offset < packed.byteLength;
    offset += SNAPSHOT_LINEAGE_CHUNK_BYTES, index++
  ) {
    const data = packed.slice(offset, offset + SNAPSHOT_LINEAGE_CHUNK_BYTES);
    const hash = lineageChunkHash(data);
    chunks.push({ hash, data });
    manifest.set(hash, index * SNAPSHOT_LINEAGE_CHUNK_HASH_BYTES);
  }
  return { manifest, chunks };
}

/** A predecessor snapshot for chunk-diffed persistence: its manifest and line count. */
export interface PersistLineagePredecessor {
  manifest: Uint8Array | ArrayBuffer | null | undefined;
  lineCount: number;
}

/** Persist packed lineage as content-addressed chunks and return its manifest; owns a transaction unless nested. */
export function persistLineageChunks(
  db: DatabaseSync,
  packed: Uint8Array,
  predecessor?: PersistLineagePredecessor,
  options?: { anchorsValidated?: boolean },
): Uint8Array {
  const ownedTransaction = !isTransaction(db);
  if (ownedTransaction) db.exec("BEGIN IMMEDIATE");
  try {
    const manifest = persistLineageChunksInTxn(db, packed, predecessor, options);
    if (ownedTransaction) db.exec("COMMIT");
    return manifest;
  } catch (error) {
    if (ownedTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch (rollbackError) {
        emitPluginNotice(
          `snapshot lineage chunk persist rollback failed: ${String(rollbackError)}`,
        );
      }
      clearValidatedLineageChunkCache(db);
    }
    throw error;
  }
}

function persistLineageChunksInTxn(
  db: DatabaseSync,
  packed: Uint8Array,
  predecessor?: PersistLineagePredecessor,
  options?: { anchorsValidated?: boolean },
): Uint8Array {
  if (packed.byteLength % SNAPSHOT_LINEAGE_BYTES_PER_LINE !== 0) {
    throw new Error(
      `packed lineage length ${packed.byteLength} is not a multiple of ${SNAPSHOT_LINEAGE_BYTES_PER_LINE}`,
    );
  }
  const lineCount = packed.byteLength / SNAPSHOT_LINEAGE_BYTES_PER_LINE;
  if (lineCount > SERVED_MAX_LINES) {
    throw new Error(
      `packed lineage line count ${lineCount} exceeds SERVED_MAX_LINES ${SERVED_MAX_LINES}`,
    );
  }
  const chunkCount = snapshotLineageChunkCount(lineCount);
  const manifest = new Uint8Array(chunkCount * SNAPSHOT_LINEAGE_CHUNK_HASH_BYTES);
  const predecessorHashes =
    predecessor !== undefined
      ? parseChunkManifest(predecessor.manifest, predecessor.lineCount)
      : null;
  const { getChunk, getChunks, getChunkHashes, insertChunk, replaceChunk, chunkGeneration } =
    lineageChunkStmts(db);
  let generationAtStart = chunkGeneration();
  const chunkByteLength = (index: number): number =>
    Math.min(
      packed.byteLength - index * SNAPSHOT_LINEAGE_CHUNK_BYTES,
      SNAPSHOT_LINEAGE_CHUNK_BYTES,
    );
  const chunkBytesAt = (index: number): Uint8Array =>
    packed.subarray(
      index * SNAPSHOT_LINEAGE_CHUNK_BYTES,
      index * SNAPSHOT_LINEAGE_CHUNK_BYTES + chunkByteLength(index),
    );
  const hashes: Uint8Array[] = [];
  const hashHexes: string[] = [];
  for (let index = 0; index < chunkCount; index++) {
    const predecessorHash = predecessorHashes?.[index];
    let hash: Uint8Array | undefined;
    if (predecessorHash !== undefined) {
      const cached = validatedLineageChunkData(db, chunkHashHex(predecessorHash));
      if (
        cached !== null &&
        cached.byteLength === chunkByteLength(index) &&
        lineageChunkBytesEqual(cached, chunkBytesAt(index))
      ) {
        hash = predecessorHash;
      }
    }
    hash ??= lineageChunkHash(chunkBytesAt(index));
    hashes.push(hash);
    hashHexes.push(chunkHashHex(hash));
    manifest.set(hash, index * SNAPSHOT_LINEAGE_CHUNK_HASH_BYTES);
  }
  const isUnchanged = (index: number): boolean =>
    predecessorHashes !== null &&
    predecessor !== undefined &&
    index < predecessorHashes.length &&
    chunkHashHex(predecessorHashes[index]!) === hashHexes[index] &&
    chunkLinesAt(predecessor.lineCount, index) * SNAPSHOT_LINEAGE_BYTES_PER_LINE ===
      chunkByteLength(index);
  let storedHashes: Set<string> | null;
  try {
    storedHashes = getChunkHashes(hashes);
  } catch {
    storedHashes = null;
  }
  if (chunkGeneration() !== generationAtStart) {
    generationAtStart = null;
    storedHashes = null;
  }
  const skipFetch = (index: number): boolean => {
    if (generationAtStart === null || storedHashes?.has(hashHexes[index]!) !== true) return false;
    if (validatedLineageChunkGeneration(db, hashHexes[index]!) !== generationAtStart) return false;
    const cached = validatedLineageChunkData(db, hashHexes[index]!);
    return (
      cached !== null &&
      cached.byteLength === chunkByteLength(index) &&
      lineageChunkBytesEqual(cached, chunkBytesAt(index))
    );
  };
  const cacheMissHashes: Uint8Array[] = [];
  for (let index = 0; index < chunkCount; index++) {
    if (isUnchanged(index) && !skipFetch(index)) cacheMissHashes.push(hashes[index]!);
  }
  let bulkStored: Map<string, Uint8Array> | null = null;
  if (cacheMissHashes.length > 0) {
    try {
      bulkStored = getChunks(cacheMissHashes);
    } catch {
      bulkStored = null;
    }
    if (chunkGeneration() !== generationAtStart) {
      generationAtStart = null;
      storedHashes = null;
      bulkStored = null;
    }
  }
  const ensureStored = (
    index: number,
    stored: Uint8Array | null | undefined,
  ): "present" | "inserted" | "healed" => {
    const hash = hashes[index]!;
    const data = chunkBytesAt(index);
    let storedBytes: Uint8Array | null;
    if (stored === undefined) {
      const row = getChunk(hash);
      storedBytes = row === undefined ? null : asBytes(row.data);
    } else {
      storedBytes = stored;
    }
    if (storedBytes === null) {
      insertChunk(hash, data.slice());
      return "inserted";
    }
    if (lineageChunkBytesEqual(storedBytes, data)) return "present";
    if (!lineageBytesEqual(lineageChunkHash(storedBytes), hash)) {
      forgetValidatedLineageChunk(db, hashHexes[index]!);
      replaceChunk(hash, data.slice());
      return "healed";
    }
    throw new Error("lineage chunk hash collision: stored bytes differ for one chunk hash");
  };
  const validatedHexes = new Set<string>();
  const rememberVerified = (index: number, stampAtEnd: boolean): void => {
    const data = chunkBytesAt(index);
    if (
      options?.anchorsValidated !== true &&
      validateSnapshotLineageBlob(data, data.byteLength / SNAPSHOT_LINEAGE_BYTES_PER_LINE) === null
    ) {
      return;
    }
    rememberValidatedLineageChunk(db, hashHexes[index]!, data);
    if (stampAtEnd) validatedHexes.add(hashHexes[index]!);
  };
  for (let index = 0; index < chunkCount; index++) {
    if (isUnchanged(index) && skipFetch(index)) {
      validatedHexes.add(hashHexes[index]!);
      continue;
    }
    let outcome: "present" | "inserted" | "healed";
    if (isUnchanged(index) && bulkStored !== null) {
      outcome = ensureStored(index, bulkStored.get(hashHexes[index]!) ?? null);
    } else if (
      !isUnchanged(index) &&
      storedHashes !== null &&
      !storedHashes.has(hashHexes[index]!)
    ) {
      outcome = ensureStored(index, null);
    } else {
      outcome = ensureStored(index, undefined);
    }
    rememberVerified(index, outcome === "present");
  }
  stampValidatedLineageChunks(db, validatedHexes, chunkGeneration());
  return manifest;
}

/** The `lineage_chunks` hashes no surviving snapshot manifest references; an invalid manifest aborts with `[]`. */
export function findUnreferencedLineageChunkHashes(db: DatabaseSync): Uint8Array[] {
  const referenced = new Set<string>();
  const manifests = db
    .prepare(
      "SELECT lineage, line_count FROM file_snapshots WHERE lineage_mode = ? AND lineage IS NOT NULL",
    )
    .all(SNAPSHOT_LINEAGE_CHUNKED_MODE) as { lineage?: unknown; line_count?: unknown }[];
  for (const row of manifests) {
    const manifest = asBytes(row.lineage as Uint8Array | null);
    const lineCount = typeof row.line_count === "number" ? row.line_count : Number.NaN;
    if (parseChunkManifest(manifest, lineCount) === null) return [];
    for (
      let offset = 0;
      offset < manifest.byteLength;
      offset += SNAPSHOT_LINEAGE_CHUNK_HASH_BYTES
    ) {
      referenced.add(
        chunkHashHex(manifest.subarray(offset, offset + SNAPSHOT_LINEAGE_CHUNK_HASH_BYTES)),
      );
    }
  }
  const stored = db.prepare(`SELECT chunk_hash FROM lineage_chunks`).all() as {
    chunk_hash?: unknown;
  }[];
  const orphans: Uint8Array[] = [];
  for (const row of stored) {
    const hash = asBytes(row.chunk_hash as Uint8Array | null);
    if (!referenced.has(chunkHashHex(hash))) orphans.push(hash.slice());
  }
  return orphans;
}

export function deleteUnreferencedLineageChunks(db: DatabaseSync): number {
  return reclaimUnreferencedLineageChunks(db).chunks;
}

/** Delete unreferenced chunks in one owned `BEGIN IMMEDIATE` (or join a caller transaction). */
export function reclaimUnreferencedLineageChunks(db: DatabaseSync): {
  chunks: number;
  bytes: number;
} {
  const ownedTransaction = !isTransaction(db);
  if (ownedTransaction) db.exec("BEGIN IMMEDIATE");
  try {
    const orphans = findUnreferencedLineageChunkHashes(db);
    if (orphans.length === 0) {
      if (ownedTransaction) db.exec("COMMIT");
      return { chunks: 0, bytes: 0 };
    }
    const lengthStmt = db.prepare(
      `SELECT length(data) AS n FROM lineage_chunks WHERE chunk_hash = ?`,
    );
    const deleteChunk = db.prepare(`DELETE FROM lineage_chunks WHERE chunk_hash = ?`);
    let bytes = 0;
    for (const hash of orphans) {
      const row = lengthStmt.get(hash) as { n?: unknown } | undefined;
      if (typeof row?.n === "number" && Number.isSafeInteger(row.n) && row.n >= 0) bytes += row.n;
      deleteChunk.run(hash);
    }
    if (ownedTransaction) db.exec("COMMIT");
    return { chunks: orphans.length, bytes };
  } catch (error) {
    if (ownedTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch (rollbackError) {
        emitPluginNotice(
          `snapshot lineage chunk reclaim rollback failed: ${String(rollbackError)}`,
        );
      }
      clearValidatedLineageChunkCache(db);
    }
    throw error;
  }
}

/** Line ids present in a resolved packed range, for served-line presence checks. */
export function snapshotLineageRangeLineIdsPresent(
  rangeBytes: Uint8Array | ArrayBuffer | null | undefined,
  ids: ReadonlySet<number>,
): Set<number> {
  if (ids.size === 0) return new Set<number>();
  const bytes = asBytes(rangeBytes);
  if (bytes.byteLength % SNAPSHOT_LINEAGE_BYTES_PER_LINE !== 0) return new Set<number>();
  return lineIdsPresentInBytes(bytes, bytes.byteLength / SNAPSHOT_LINEAGE_BYTES_PER_LINE, ids);
}

/** Transactional, idempotent migration from legacy packed rows to content-addressed chunked manifests. */
export function migrateLineageToChunked(db: DatabaseSync): void {
  if (!tableExists(db, "file_snapshots")) return;
  if (!columnExists(db, "file_snapshots", "lineage")) return;
  if (columnExists(db, "file_snapshots", "lineage_mode") && tableExists(db, "lineage_chunks")) {
    const pending = db
      .prepare(
        "SELECT 1 FROM file_snapshots WHERE lineage IS NOT NULL AND lineage_mode IS NULL LIMIT 1",
      )
      .get();
    if (pending === undefined) return;
  }
  const ownedTransaction = !isTransaction(db);
  if (ownedTransaction) db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(
      "CREATE TABLE IF NOT EXISTS lineage_chunks (" +
        "chunk_hash BLOB PRIMARY KEY, " +
        "data BLOB NOT NULL" +
        ")",
    );
    if (!columnExists(db, "file_snapshots", "lineage_mode")) {
      db.exec("ALTER TABLE file_snapshots ADD COLUMN lineage_mode TEXT");
    }
    const rows = db
      .prepare(
        "SELECT snapshot_id, lineage, line_count FROM file_snapshots " +
          "WHERE lineage IS NOT NULL AND lineage_mode IS NULL",
      )
      .all() as { snapshot_id: number; lineage: Uint8Array | null; line_count: number }[];
    const update = db.prepare(
      "UPDATE file_snapshots SET lineage = ?, lineage_mode = ? " +
        "WHERE snapshot_id = ? AND lineage_mode IS NULL",
    );
    for (const row of rows) {
      const packed = validateSnapshotLineageBlob(row.lineage, row.line_count);
      if (packed === null) continue;
      const manifest = persistLineageChunks(db, packed, undefined, {
        anchorsValidated: true,
      });
      update.run(manifest, SNAPSHOT_LINEAGE_CHUNKED_MODE, row.snapshot_id);
    }
    if (ownedTransaction) db.exec("COMMIT");
  } catch (error) {
    if (ownedTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch (rollbackError) {
        emitPluginNotice(
          `snapshot lineage chunk migration rollback failed: ${String(rollbackError)}`,
        );
      }
      clearValidatedLineageChunkCache(db);
    }
    throw error;
  }
}
