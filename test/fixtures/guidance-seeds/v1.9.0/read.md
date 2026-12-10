Use read, not shell commands, to inspect text files and obtain the HASH anchors the editing tools require.

- `read`: call it only for content the tools have not served — a page you never saw, or lines past the post-edit diff.
- `read`: each row is `HASH│content`; the HASH is the anchor (no line numbers). Rejection echoes show the file's current rows and those rows are recorded as served — only a refusal that shows no rows needs a read.
- `read`: binary/directory rejects; page large files with offset/limit, or pass `windows` — up to 16 line ranges `{ offset, limit? }` (limit defaults 50) or anchor ranges `{ around_anchor, radius? }` (radius defaults 10). Overlapping windows merge, so every line renders and is served once.
- `read`: an `around_anchor` window centres on the anchor's current line through the session's served lease and clamps to the file; an anchor that no longer resolves omits only its window with one leading warning.
- `read`: `mode: "verbatim"` returns plain text with no `HASH│` prefix — no anchors are allocated, nothing is recorded as served, and reported drift is left alone. Use it for files you only need to read; anchors and editing require `mode: "served"` (the default).
- `read`: `mode: "outline"` serves one anchored row per symbol declaration line — a leading `◤ outline` banner states the symbol and line counts, caller windows are ignored, bodies stay unserved, and a multi-line edit whose interior crosses a folded body refuses with `E_STALE_RANGE` until those lines are read.
