# dsh-better-edit janitor maintenance verification map

Feature recipes for verifying the idle store janitor in a real `dsh` web
profile. Start with [SKILL.md](../SKILL.md): launch the rig with the janitor
env override, confirm `doctor: OK`, then drive and capture evidence.
`$SKILL_DIR` means `.agents/skills/verify-janitor-maintenance` from the repo
root.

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

- [Janitor maintenance pass and notice](./janitor-maintenance.md) — idle
  `agent/status` pass deletes an expired `file_undo` row, stamps the store,
  and emits exactly one contained notice.
