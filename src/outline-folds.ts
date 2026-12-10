/**
 * The outline fold record's pure shape and arithmetic: the 1-based inclusive gaps strictly
 * between served declaration lines. Persisted in the session-meta row (T4) and read by the edit
 * gate; it carries no store or read semantics so the renderer can compute a banner count without
 * reaching the session seam.
 * @module dsh-better-edit/outline-folds
 */

/** One 1-based inclusive gap between outline declaration rows. */
export interface OutlineFoldRange {
  startLine: number;
  endLine: number;
}

/** Runtime guard for the stored fold record; an answer that misses it reads as no folds. */
export function isValidOutlineFoldRange(value: unknown): value is OutlineFoldRange {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    Number.isInteger(v.startLine) &&
    Number.isInteger(v.endLine) &&
    (v.startLine as number) >= 1 &&
    (v.endLine as number) >= (v.startLine as number)
  );
}

/** 1-based inclusive gaps strictly between sorted, deduped declaration lines. */
export function outlineFoldRangesOf(lines: readonly number[]): OutlineFoldRange[] {
  const sorted = [...new Set(lines)]
    .filter((line) => Number.isInteger(line) && line >= 1)
    .sort((a, b) => a - b);
  const folds: OutlineFoldRange[] = [];
  for (let index = 1; index < sorted.length; index++) {
    const startLine = sorted[index - 1]! + 1;
    const endLine = sorted[index]! - 1;
    if (startLine <= endLine) folds.push({ startLine, endLine });
  }
  return folds;
}
