# dsh-better-edit verification map

Feature recipes for verifying user-facing `dsh-better-edit` behavior in a real
`dsh` web profile. Start with [SKILL.md](../SKILL.md): launch the rig, confirm
`doctor: OK`, then drive and capture evidence. `$SKILL_DIR` means
`.agents/skills/verify-dsh-better-edit` from the repo root.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the
user-visible behavior. It then uses exactly four H2 sections in this order:
`Sub-features`, `How to get to it (user POV)`, `Driving it with ego-browser`,
and `Gotchas`.

## Reporting an unreachable path

Record the feature ID and entry point with every artifact. If a path is
unreachable, report the attempted command and unmet precondition instead of
substituting another entry point.

## Features

- [Read anchored rows and modes](./read.md) — served, verbatim, windowed, and outline reads.
- [Edit by anchors, refusals, batch](./edit.md) — single edit, stale refusal, batch, long line, invisible code points, dry run.
- [Undo last edit](./undo.md) — revert, batch undo, persistence, stale refusal.
- [Toolview cards](./toolview.md) — read/diff/refused/generic DOM markers and cold replay.
- [Install activation and health](./install.md) — build, plugin add, config layer, tool-set log.
