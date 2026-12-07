---
order: 131
---

Edit a range of lines via a bare 3-char HASH anchor from read output — never by line content.

- `edit`: anchor the exact first and last lines that change by their stripped hash (`ve7`, not `ve7│function…`). A single line uses the same hash in both fields; never anchor a whole function or import block when part of it changes.
- `edit`: replacement_text is byte-exact for the whole range — every line inside it you do not reproduce byte-exact is deleted, and leading whitespace is preserved exactly.
- `edit`: `\n` is a line break, so a range ending on a blank line must end replacement_text with `\n` and a non-blank last line must not; a blank-line run is one `\n` per blank line.
- `edit`: the post-edit diff rows carry fresh anchors for follow-ups. A stale or never-served range is hard-rejected (`[E_RANGE_STALE]` / `[E_RANGE_UNSERVED]`); copy the echoed rows and retry — only tool-served rows count.
- `edit`: for multiple edits to one file, use batch_edit — it validates every item before writing and applies them all-or-nothing.