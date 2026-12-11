/**
 * SelectionRange — the one setting that turns the read note off whole.
 *
 * Leaf module (no imports), so the read path reads `loadConfig().selectionRange` and never re-parses
 * YAML or env. `false` silences the note without any provider work and does not affect outline mode.
 * @module dsh-better-edit/selection-range
 */

export const SELECTION_RANGE_ENV_VAR = "DSH_BETTER_EDIT_SELECTION_RANGE";
export const SELECTION_RANGE_DEFAULT = true;

/** Trim then match `true`/`false` case-insensitively; anything else (including empty) → undefined. */
export function parseSelectionRange(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  return undefined;
}
