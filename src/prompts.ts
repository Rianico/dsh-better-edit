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
  'Edit a range of lines in a text file with `{ "file": file, "edits": [{ "anchor_from": a, "anchor_to": b, "text": text }, ...] }` (atomic per file). ' +
  `\`file\` is the text file. Use rows served this session: \`read\`, \`write\`, or a diff. \`anchor_from\`/\`anchor_to\` are the bare ${ANCHOR_LEN}-char HASH anchors, never \`HASH│content\`. ` +
  `Each item is \`{ anchor_from, anchor_to, text | text_ref, at? }\` with one payload: \`text\` is bare content; \`text_ref\` names a served span (\`"cut"\` retires it; \`file?\` names another file); \`at\` is "in-place" (default), "before", or "after" and needs a single-line target. ` +
  `Legacy tuples still fold; a replace_with item is refused with that shape. Reuse the diff's anchors unless it says NOT recorded as served, then re-read. ` +
  "`[TO MODEL]` errors need a retry; `[USER]` is human-only.";

export const EDIT_GUIDANCE: ToolGuidance = {
  intro: `Edit a range of lines via a bare ${ANCHOR_LEN}-char HASH anchor — each item is { anchor_from, anchor_to, text | text_ref, at? } (atomic per file; a foreign cut spans two files, target-first; exactly one payload; legacy tuples still fold pre-validation).`,
  lines: [
    `\`edit\`: \`HASH\` vs \`HASH│content\` — \`HASH\` is the bare ${ANCHOR_LEN}-char (e.g. "wUpX"), \`HASH│content\` is a row this session served from \`read\`, \`write\`, or a diff (e.g. \`wUpX│    "site": {\`); never mix them.`,
    `\`edit\`: get \`anchor_from\`/\`anchor_to\` by copying only the ${ANCHOR_LEN} chars before \`│\` from a served row — never include \`│\` or content after it.`,
    '`edit`: each item carries exactly one payload — `text` (bare content, "" deletes) or `text_ref` `{ anchor_from, anchor_to, mode, file? }` (the bytes of a served span). A `replace_with` item is refused and names this shape; legacy `remove_from`/`remove_to`/`replacement_text` keys still fold.',
    '`edit`: `text` is plain file content — never prefix a line with `HASH\u2502` or paste an anchor hash into it, do not repeat replaced lines you are not keeping, and to add lines next to a target without replacing it use `at: "before"`/`"after"` with only the new lines; every `\\n` separates lines and trailing blank lines must be mirrored explicitly; a replacement line that begins with the `HASH\u2502` anchor served for its line is refused (`E_SUSPICIOUS_TEXT`).',
    '`edit`: place the payload with `at`. `"in-place"` (default) rewrites the resolved range; `"before"`/`"after"` splice at the zero-width point at its boundary and require a single-line resolved target; `text: ""` with `before`/`after` writes nothing (a noop).',
    "`edit`: `anchor_from`/`anchor_to` bound an inclusive range and in-place rewrites both boundary lines. Out-of-band writes (scripts, formatters) bypass serve recording; when a served line changes, the refusal serves the current rows — copy fresh anchors from it.",
    "`edit`: `edits` entries are named objects `{anchor_from, anchor_to, text, at?}` — legacy tuples still fold pre-validation; unknown fields are rejected.",
    '`edit`: `text_ref` names a served span — `{ anchor_from, anchor_to, file?, mode }` with `mode` `"copy"` or `"cut"`; omit `file` for a span served for this file, name another served file for a foreign span. `copy` lands the span bytes and `cut` additionally retires the span in its file. The span verifies like a target range and lands byte-exact (CRLF and a missing trailing newline round-trip), so prefer it to retyping served bytes; use `text` for content you author. A same-file `"cut"` refuses with `E_BAD_PAYLOAD` and writes nothing.',
    "`edit`: a foreign `cut` commits as one ordered transaction — the target insert lands before the source span retires, so a crash duplicates the span at both files instead of losing it. No cross-file atomicity is claimed: each file applies atomically, a durable intent repairs a half-applied cut on the next live edit, and `undo_last_edit` reverts every member of the pair or none (it refuses while the pair is open). A stale reference refuses like a stale anchor: its echo shows current rows, recorded as served, so retry with fresh anchors directly.",
    "`edit`: after an edit whose serve landed, the returned diff shows fresh anchors (`HASH\u2502content`) — copy new `HASH` values from there for the next edit; if the result says the rows were NOT recorded as served, re-read instead.",
    "`edit`: batch multiple edits to the same file only when independent — they validate before the first rename and apply atomically (fail → nothing written).",
    "`edit`: `[TO MODEL]` errors (e.g. `E_STALE_*`, `E_UNSERVED_*`, `E_BAD_PAYLOAD`, `E_SUSPICIOUS_TEXT`) need a retry; a `[MODEL]`-routed warning carries an action you must take (e.g. resending a no-op rejects) — `[USER]` warnings/`drift:` notices are human-only. In a batch the verdict line names `K of N` and that the whole call rolled back, and each `- edits[i] (path) [E_*]:` bullet opens that item's own instruction; a one-item call shows the bare code and its own line instead of a verdict.",
    "`edit`: on `E_STALE_ANCHOR` re-read for fresh anchors; rows echoed by `E_STALE_RANGE`/`E_UNSERVED_RANGE` are the file's current anchors AND are recorded as served, so retry with them directly. A refusal that shows no rows (a buffer-changed item, `E_TARGET_LOST`, an unresolved anchor) records nothing and names the read to perform; if a result says the rows were NOT recorded as served, re-read.",
    "`edit`: `dry_run: true` previews a complex multi-range or high-value change without writing — the reply is the would-be diff (added rows print the blank gutter, so it grants no new anchors) with a `[DRY RUN]` header and no undo row; use it when asked or when the change is risky, not routinely, because it doubles the turns.",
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
