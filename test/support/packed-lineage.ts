/**
 * Packed-lineage fixtures for v14 tests: valid 4-char anchors, packed BLOB wrappers and raw-SQL
 * mutation helpers, so tests seed or corrupt `file_snapshots.lineage` with no `line_lineage` table.
 */
import type { DatabaseSync } from "node:sqlite";
import {
  decodeSnapshotLineage,
  encodeSnapshotLineageColumns,
  resolveSnapshotLineageBytes,
  type DecodedSnapshotLineageLine,
} from "../../src/snapshot-lineage.js";
import { splitLines } from "../../src/utils.js";

const FNV_OFFSET = 2166136261;
const FNV_PRIME = 16777619;

function seedOf(tag: string, index: number): number {
  let value = FNV_OFFSET >>> 0;
  for (let position = 0; position < tag.length; position++) {
    value = Math.imul(value ^ tag.charCodeAt(position), FNV_PRIME) >>> 0;
  }
  value = (value + Math.imul(index + 1, 2654435761)) >>> 0;
  return value;
}

/** One deterministic, production-valid 4-char anchor for a (tag, index) pair. */
export function validAnchor(tag: string, index: number): string {
  return seedOf(tag, index).toString(36).padStart(4, "0").slice(-4);
}

/** Valid 4-char anchors parallel to the lines of `content`. */
export function validAnchorsFor(content: string, tag: string): string[] {
  return splitLines(content).map((_, index) => validAnchor(tag, index));
}

/** Packed lineage bytes from columns, matching `encodeSnapshotLineageColumns`. */
export function packedLineageBlob(
  anchors: readonly string[],
  lineIds: readonly number[],
  canonHashes: readonly number[],
  rawHashes: readonly (number | null)[] | null | undefined = null,
): Uint8Array {
  return encodeSnapshotLineageColumns(anchors, lineIds, canonHashes, rawHashes ?? null);
}

/** A one-line packed lineage record, the fixture for synthetic committed rows. */
export function singleLinePackedLineage(
  anchor = "AAAA",
  lineId = 1,
  canonHash = 0,
  rawHash: number | null = null,
): Uint8Array {
  return packedLineageBlob([anchor], [lineId], [canonHash], [rawHash]);
}

/** Decode the resolved lineage of one snapshot row (chunked or legacy), or `[]` when absent/unreadable. */
export function packedLineageOf(
  db: DatabaseSync,
  path: string,
  snapshotHash: string,
): DecodedSnapshotLineageLine[] {
  const row = db
    .prepare(
      "SELECT lineage, lineage_mode, line_count FROM file_snapshots " +
        "WHERE path = ? AND snapshot_hash = ?",
    )
    .get(path, snapshotHash) as
    | { lineage: Uint8Array | null; lineage_mode: string | null; line_count: number }
    | undefined;
  if (row === undefined) return [];
  const bytes = resolveSnapshotLineageBytes(db, row.lineage_mode, row.lineage, row.line_count);
  if (bytes === null) return [];
  return decodeSnapshotLineage(bytes);
}

interface LineageRow {
  snapshot_id: number;
  lineage: Uint8Array | null;
  lineage_mode: string | null;
  line_count: number;
}

function lineageRows(db: DatabaseSync, path?: string): LineageRow[] {
  if (path === undefined) {
    return db
      .prepare("SELECT snapshot_id, lineage, lineage_mode, line_count FROM file_snapshots")
      .all() as unknown as LineageRow[];
  }
  return db
    .prepare(
      "SELECT snapshot_id, lineage, lineage_mode, line_count FROM file_snapshots WHERE path = ?",
    )
    .all(path) as unknown as LineageRow[];
}

/** Every line id present in any resolved snapshot lineage (optionally one path). */
export function packedLineIds(db: DatabaseSync, path?: string): Set<number> {
  const ids = new Set<number>();
  for (const row of lineageRows(db, path)) {
    const bytes = resolveSnapshotLineageBytes(db, row.lineage_mode, row.lineage, row.line_count);
    if (bytes === null) continue;
    for (const line of decodeSnapshotLineage(bytes)) ids.add(line.lineId);
  }
  return ids;
}

/** Whether any snapshot row's packed lineage carries `lineId`. */
export function hasPackedLineId(db: DatabaseSync, lineId: number, path?: string): boolean {
  return packedLineIds(db, path).has(lineId);
}

/**
 * Rewrite resolved lineage as a legacy packed blob with no raw evidence (the high bit of anchor
 * byte 0 set): the packed equivalent of `UPDATE line_lineage SET raw_hash = NULL`. Rows written
 * this way clear `lineage_mode`, so they read back through the legacy packed path.
 */
export function clearPackedRawHashes(
  db: DatabaseSync,
  filter: { path?: string; snapshotHash?: string } = {},
): number {
  let sql = "SELECT snapshot_id, lineage, lineage_mode, line_count FROM file_snapshots";
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.path !== undefined) {
    clauses.push("path = ?");
    params.push(filter.path);
  }
  if (filter.snapshotHash !== undefined) {
    clauses.push("snapshot_hash = ?");
    params.push(filter.snapshotHash);
  }
  if (clauses.length > 0) sql += ` WHERE ${clauses.join(" AND ")}`;
  const rows = db.prepare(sql).all(...params) as unknown as LineageRow[];
  const update = db.prepare(
    "UPDATE file_snapshots SET lineage = ?, lineage_mode = NULL WHERE snapshot_id = ?",
  );
  let changed = 0;
  for (const row of rows) {
    const bytes = resolveSnapshotLineageBytes(db, row.lineage_mode, row.lineage, row.line_count);
    if (bytes === null) continue;
    const lines = decodeSnapshotLineage(bytes);
    update.run(
      packedLineageBlob(
        lines.map((line) => line.anchor),
        lines.map((line) => line.lineId),
        lines.map((line) => line.canonHash),
        null,
      ),
      row.snapshot_id,
    );
    changed += 1;
  }
  return changed;
}
