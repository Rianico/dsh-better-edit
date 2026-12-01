/**
 * Model-facing prompt text for the hashline tools, embedded so the bundle
 * ships no external prompt files. Each tool's schema `description` is short;
 * the `tool:*` system-prompt sections carry the brief guidance the model
 * reads when the tools are presented. Guidance is uniform: a one-line opener
 * followed by tight bullets.
 * @module dsh-better-edit/prompts
 */

import { ANCHOR_LEN } from "./hashline/geometry.js";

export interface ToolGuidance {
  intro: string;
  lines: readonly string[];
}

export const EDIT_DESCRIPTION =
  'Edit a range of lines in a text file with `{ "file": file, "edits": [{ "anchor_from": a, "anchor_to": b, "replace_with": text }, ...] }` (arity = edits.length, atomic, one file per call). ' +
  `\`file\` is the text file (a file, never a directory). \`read\` shows \`HASH│content\` (e.g. \`wUpX│  "site": {\`) — use bare ${ANCHOR_LEN}-char HASH anchors for ` +
  `\`anchor_from\`/\`anchor_to\` (e.g. "wUpX"), never \`HASH│content\`. \`replace_with\` is bare content, \\n joins lines, "" deletes. ` +
  `Example: \`{"file":"a.py","edits":[{"anchor_from":"wUpX","anchor_to":"AU6m","replace_with":"new"}]}\` (legacy tuples still fold). Reuse \`HASH│content\` from the diff after success unless the result says NOT recorded as served, then re-read. ` +
  "`[TO MODEL]` errors need a retry with fresh anchors; `[MODEL]` warnings need action; `[USER]` is human-only.";

export const EDIT_GUIDANCE: ToolGuidance = {
  intro: `Edit a range of lines via a bare ${ANCHOR_LEN}-char HASH anchor — payload is { file, edits: [{anchor_from, anchor_to, replace_with}] } (single-file atomic; legacy tuples still fold pre-validation).`,
  lines: [
    `\`edit\`: \`HASH\` vs \`HASH│content\` — \`HASH\` is the bare ${ANCHOR_LEN}-char (e.g. "wUpX"), \`HASH│content\` is the full line from \`read\`/\`diff\` (e.g. \`wUpX│    "site": {\`); never mix them.`,
    `\`edit\`: get \`anchor_from\`/\`anchor_to\` by copying only the ${ANCHOR_LEN} chars before \`│\` from \`read\` output — never include \`│\` or content after it.`,
    '`edit`: `replace_with` is plain file content without `HASH\u2502` \u2014 e.g. "    \\"site\\": {\\n        \\"class\\": SiteScraper," \u2014 never prefix lines with `HASH\u2502`.',
    '`edit`: every `\\n` in `replace_with` separates lines; mirror trailing blank lines explicitly (use "" to delete a range).',
    "`edit`: `edits` entries are objects `{anchor_from, anchor_to, replace_with}` \u2014 legacy tuples still fold pre-validation; unknown fields are rejected.",
    "`edit`: after an edit whose serve landed, the returned diff shows fresh anchors (`HASH\u2502content`) \u2014 copy new `HASH` values from there for the next edit; if the result says the rows were NOT recorded as served, re-read instead.",
    "`edit`: `anchor_from`/`anchor_to` are inclusive; batch multiple edits to the same file only when independent \u2014 they apply atomically (fail \u2192 nothing written).",
    "`edit`: `[TO MODEL]` errors (e.g. `E_STALE_*`, `E_UNSERVED_*`, `E_BAD_PAYLOAD`, `E_SUSPICIOUS_TEXT`) need a retry; a `[MODEL]`-routed warning carries an action you must take (e.g. resending a no-op rejects) \u2014 `[USER]` warnings/`drift:` notices are human-only. In a batch the verdict line names `K of N` and that the whole call rolled back, and each `- edits[i] (path) [E_*]:` bullet opens that item's own instruction; a one-item call shows the bare code and its own line instead of a verdict.",
    "`edit`: on `E_STALE_ANCHOR` re-read for fresh anchors; rows echoed by `E_STALE_RANGE`/`E_UNSERVED_RANGE` are the file's current anchors AND are recorded as served, so retry with them directly. A refusal that shows no rows (a buffer-changed item, `E_TARGET_LOST`, an unresolved anchor) records nothing and names the read to perform; if a result says the rows were NOT recorded as served, re-read.",
    "`edit`: `dry_run: true` previews a complex multi-range or high-value change without writing \u2014 the reply is the would-be diff (added rows print the blank gutter, so it grants no new anchors) with a `[DRY RUN]` header and no undo row; use it when asked or when the change is risky, not routinely, because it doubles the turns.",
  ],
};

export const READ_DESCRIPTION =
  `Read a text file; each line returned as HASH│content with a ${ANCHOR_LEN}-char alphanumeric hash. ` +
  "No line numbers — use the HASH as the anchor in edit calls. Binary/directory → rejected; " +
  "empty → HASH│ (edit to insert); pageable with offset/limit, or several disjoint ranges in one call " +
  "with `windows: [{offset, limit}, ...]` (every listed window is served there, so anchors from all " +
  "of them work in one edit); BOM stripped; non-UTF-8 shown as U+FFFD.";

export const READ_GUIDANCE: ToolGuidance = {
  intro:
    "Use read, not shell commands, to inspect text files and obtain the HASH anchors the editing tools require.",
  lines: [
    "`read`: call it only for content the tools have not served — a page you never saw, or lines past the post-edit diff.",
    "`read`: each row is `HASH│content`; the HASH is the anchor (no line numbers). Rejection echoes show the file's current rows and those rows are recorded as served — only a refusal that shows no rows needs a read.",
    "`read`: binary/directory rejects; page large files with offset/limit.",
  ],
};

export const UNDO_DESCRIPTION =
  "Undo your last edit to a file, reverting it to its previous state. Use when an edit produced " +
  "incorrect results (e.g., wrong content, duplicated lines, broken syntax). If the file changed " +
  "since your edit, the call refuses and nothing is written.";

export const UNDO_GUIDANCE: ToolGuidance = {
  intro: "Revert your last edit to a file.",
  lines: [
    "`undo_last_edit`: reverts only your most recent edit to that file; if the file changed since your edit, the call refuses and nothing is written, so call it immediately after a bad edit.",
    "`undo_last_edit`: the restored diff\u2019s `+HASH│` and ` HASH│` rows carry the file\u2019s original pre-edit anchors for follow-up edits \u2014 unless the result says the rows were NOT recorded as served, then re-read.",
  ],
};

/**
 * @deprecated batch_edit guidance seam was removed with ADR-0003 (payload contract
 * merged batch_edit into edit's {file, edits:[...]} arity). This alias
 * is kept for backwards compat — use EDIT_DESCRIPTION. The guidance system no
 * longer includes tool:batch_edit.
 */
export const BATCH_EDIT_DESCRIPTION = EDIT_DESCRIPTION;
/** @deprecated see BATCH_EDIT_DESCRIPTION — use EDIT_GUIDANCE */
export const BATCH_EDIT_GUIDANCE: ToolGuidance = EDIT_GUIDANCE;
