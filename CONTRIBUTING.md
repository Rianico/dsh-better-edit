# Contributing to dsh-better-edit

## Conventional commits

Enforced by `commitlint` + `husky` (`npx commitlint --from=origin/main --to=HEAD`, config
`commitlint.config.js`).

## Changelog

`CHANGELOG.md` `## [Unreleased]` is a curated ledger gated by `scripts/changelog-gate.py` in CI
([ADR-0024](docs/adr/0024-changelog-prepush-guard-retired-gate-owns-boundaries.md)). Do not hand-edit
versioned sections.

- **Local checks**: `python3 scripts/changelog-gate.py ticket` and `python3 scripts/changelog-gate.py ledger`.
- Leave new entries **unattributed** on feature/lane branches; `pr-land` stamps `(#PR)` after opening the PR.

## Release

Use `gh-release`; the gate order is in `AGENTS.md`. A release that changes compiled guidance
(`src/prompts.ts` or `src/guidance/resolve.ts` rendering) must pass `test/guidance-seed-history.test.ts`,
which names the ledger/fixture update on drift.

## Reporting Issues

Use `.github/ISSUE_TEMPLATE/` (exemplar #38: `gh issue view 38 --json title,body --repo Rianico/dsh-better-edit`).

## Before PR

`pnpm run verify` must pass (same gate CI runs). See `AGENTS.md` for agent rules.

## Pull Requests

Prefer topic branch → PR → squash merge. Keep one concern per PR; link the issue with `Closes #NN` in
the description or commit footer.

PR body comes from `.github/pull_request_template.md` (keep byte-identical via
`skills/gh-router/scripts/install_template.py --target . --force`; drift is reported by `--check`).
Keep its contract headings; delete `Root Cause` for non-`fix` titles. Include `Landing: squash` (or
`merge`) — read by `scripts/changelog-gate.py`.

- Leave new entries unattributed; `pr-land` stamps the real PR number after PR creation (the
  gate's `--stamp` writer is retired). Landing by hand instead? Append `(#N)` yourself once the
  PR exists, then commit and push. A hidden-type title (`chore`/`docs`/`test`/`build`/`ci`/`refactor`/`style`, no `!`)
  owes no entry.
- The squash subject must carry `(#N)`; GitHub's default (`<PR title> (#N)`) satisfies it. The PR title must not already end with `(#N)`: `pr-land` appends the landing number, so an existing suffix lands as `(#A) (#B)`. Move upstream or issue references to the PR body.
- `docs/divergence-from-upstream.md` is excluded from `oxfmt`; add rows in place, do not format the file.
