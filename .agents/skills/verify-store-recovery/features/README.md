# dsh-better-edit store-recovery verification map

Feature recipes for verifying corrupt-store open-time recovery in a real
`dsh` web profile. Start with [SKILL.md](../SKILL.md): launch the rig,
confirm `doctor: OK`, drive the two-turn recipe, then clean up. `$SKILL_DIR`
means `.agents/skills/verify-store-recovery` from the repo root.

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

- [Corrupt-store quarantine and rebuild](./store-recovery.md) — stop, corrupt the matched central store, restart the same profile, and prove the next read quarantines the corrupt DB beside a fresh rebuilt store.
