Edit a range of lines via a bare 3-char HASH anchor — payload is { file, edits: [{anchor_from, anchor_to, replace_with}] } (single-file atomic; legacy tuples still fold pre-validation).

- `edit`: `HASH` vs `HASH│content` — `HASH` is the bare 3-char (e.g. "wUp"), `HASH│content` is the full line from `read`/`diff` (e.g. `wUp│    "site": {`); never mix them.
- `edit`: get `anchor_from`/`anchor_to` by copying only the 3 chars before `│` from `read` output — never include `│` or content after it.
- `edit`: `replace_with` is plain file content without `HASH│` — e.g. "    \"site\": {\n        \"class\": SiteScraper," — never prefix lines with `HASH│`.
- `edit`: every `\n` in `replace_with` separates lines; mirror trailing blank lines explicitly (use "" to delete a range).
- `edit`: `edits` entries are objects `{anchor_from, anchor_to, replace_with}` — legacy tuples still fold pre-validation; unknown fields are rejected.
- `edit`: after an edit whose serve landed, the returned diff shows fresh anchors (`HASH│content`) — copy new `HASH` values from there for the next edit; if the result says the rows were NOT recorded as served, re-read instead.
- `edit`: `anchor_from`/`anchor_to` are inclusive; batch multiple edits to the same file only when independent — they apply atomically (fail → nothing written).
- `edit`: `[TO MODEL]` errors (e.g. `E_STALE_*`, `E_UNSERVED_*`, `E_BAD_PAYLOAD`, `E_SUSPICIOUS_TEXT`) need a retry; a `[MODEL]`-routed warning carries an action you must take (e.g. resending a no-op rejects) — `[USER]` warnings/`drift:` notices are human-only.
- `edit`: on `E_STALE_ANCHOR` re-read for fresh anchors; rows echoed by `E_STALE_RANGE`/`E_UNSERVED_RANGE` are the file's current anchors AND are recorded as served, so retry with them directly. A refusal that shows no rows (a buffer-changed item, `E_TARGET_LOST`, an unresolved anchor) records nothing and names the read to perform; if a result says the rows were NOT recorded as served, re-read.
- `edit`: `dry_run: true` previews a complex multi-range or high-value change without writing — the reply is the would-be diff (added rows print the blank gutter, so it grants no new anchors) with a `[DRY RUN]` header and no undo row; use it when asked or when the change is risky, not routinely, because it doubles the turns.
