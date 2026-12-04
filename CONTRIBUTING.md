# Contributing to dsh-better-edit

## Conventional commits

- `feat[(scope)]: description` → MINOR, `fix[(scope)]:` → PATCH, `feat!:` / `BREAKING CHANGE:` → MAJOR
- Other types `docs|style|refactor|perf|test|build|ci|chore|revert` hidden unless `!`
- Scope is noun, description imperative present, lowercase, no period, ≤72 chars
- Enforced by `commitlint` + `husky` (`npx commitlint --from=origin/main --to=HEAD`)

## Changelog

`CHANGELOG.md` `## [Unreleased]` is a curated ledger gated by `scripts/changelog-gate.py` in `changelog-check.yml` (the PR run reads `Landing:` from the PR body; the `main` run is the durable floor). At release, `release.yml` retires baselines (`python scripts/changelog-gate.py ledger --update-baseline`) and `semantic-release` (`scripts/release-changelog.mjs`) promotes `## [Unreleased]` directly into the versioned section. Do not hand-edit versioned sections. Hidden types `style|chore|refactor|test|build|ci` only appear when `!`/`BREAKING CHANGE`.

- **Local checks**: run `python3 scripts/changelog-gate.py ticket` (PR-free shape floor) and `python3 scripts/changelog-gate.py ledger` (baseline-aware ledger floor). Legacy `scripts/changelog-unreleased.py` is retired (curation replaced commit-subject projection; see [ADR-0024](docs/adr/0024-changelog-prepush-guard-retired-gate-owns-boundaries.md)).
- **PR attribution**: leave new `## [Unreleased]` entries **unattributed** on feature/lane branches — never stamp an issue number `(#NN)` in-lane; `pr-land` auto-stamps the real PR number `(#PR)` after opening the PR.

## Release

Cut a release from `main` with the release workflow; five phases run in order, and each exits `0` before the next starts.

1. Check — working tree clean, on `main`, conventional commits.
2. Verify — `pnpm run verify` passes; it is the same gate CI runs.
3. Preview — a dry run prints the next version and its release notes.
4. Dispatch — run the release workflow and wait for it to succeed.
5. Confirm — the tag is reachable from `main` and `CHANGELOG.md` has the versioned section.

The ledger decides the bump. A user-facing feature needs a `feat` title; a breaking entry needs `!` in the title. A `fix` title licenses a patch and cannot publish a `### Features` entry.

### Guidance seed ledger

A release that changes compiled guidance (`src/prompts.ts` or `src/guidance/resolve.ts` rendering) must append the new `seedHash` for each changed seeded file to `KNOWN_HISTORICAL_SEEDS` in `src/guidance/seed-history.ts` and add the matching fixture under `test/fixtures/guidance-seeds/<tag>/<file>`. `test/guidance-seed-history.test.ts` fails on ledger/fixture drift, so the omission is caught before the tag.

## Reporting Issues

Pick the template that matches your intent — see `.github/ISSUE_TEMPLATE/` (blank issues disabled, `config.yml` links #38):

| Intent      | Template                 | Structure                                                                                                                                                                                                                                                                      |
| ----------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Bug**     | `01-bug_report.yml`      | **Exemplar #38**: Summary → Environment (Version/Module/Trigger) → Steps to Reproduce (paste-complete file + operation map + exact payload) → Expected vs Actual (quote diff/logs) → Impact & Trigger Conditions → Root Cause / Suggested Fixes (optional, numbered tradeoffs) |
| **Feature** | `02-feature_request.yml` | Problem → Proposal → Alternatives → Additional context                                                                                                                                                                                                                         |

- Bugs: paste-complete, prefer text over screenshots, include `read` hashes / payload and `autoFixes`/balance delta. Link #38 as style reference.
- Features: state problem + proposal at minimum; alternatives optional.
  Prompt rule: when the model helps file an issue, infer `bug` vs `feat` from intent, ask for any missing `body` field of that form, and render via `gh issue create --template <file>`. View exemplar with `gh issue view 38 --json title,body --repo Rianico/dsh-better-edit`.

## Before PR

`pnpm run lint && pnpm run format && pnpm run typecheck && pnpm test` must pass. See `AGENTS.md` for agent rules.

## Pull Requests

Prefer topic branch → PR → squash merge. Keep one concern per PR; link the issue with `Closes #NN` in the description or commit footer.

### Description

PR body is auto-populated from `.github/pull_request_template.md` (canonical gh-router template — keep byte-identical via `skills/gh-router/scripts/install-template.sh --target . --force`; drift is reported by `--check`). Keep the contract headings — delete `Root Cause` for non-`fix` titles:

- **Summary** — lead with the visual that carries the change; brief supporting text on intent and user-visible effect, not a line-by-line narration.
- **Root Cause** — fix-only: one line naming why the bug happened. The squash gate requires it for `fix` titles.
- **Blast Radius & Safety** — `Door:` one-way/two-way first, then downstream consumers, breaking changes, data/state invariants, rollback/containment.
- **Evidence** — verbatim before/after commands + outputs; link the CI run.
- **Checklist** — start from the template checklist and add items as needed (e.g., benchmarks for perf, absorption notes for upstream sync).
- Include a `Landing: squash` line (or `merge`) — read by the PR run of `scripts/changelog-gate.py`; the squash gate strips it from the commit message.
  CI (`changelog-check.yml`, `verify`) must be green before requesting review.
- The squash subject must carry `(#N)`. The `main` run of the ledger floor resolves an entry's `(#N)` against ancestor commit subjects only (`landing_commits`), so a squash title that drops it leaves the entry permanently unresolvable and turns `main`'s `Changelog Check` red. GitHub's default squash title (`<PR title> (#N)`) satisfies this; a hand-passed `--subject` does not unless it appends `(#N)`.
- Stamp the ledger **before** watching CI, on every PR whose title is not a hidden type. The PR run of `scripts/changelog-gate.py` refuses an unattributed `## [Unreleased]` entry and also requires one entry attributed to the PR's own number, so the first check run fails until the attribution is pushed:
  `python3 scripts/changelog-gate.py ledger --pr <N> --stamp --base <base-sha>`, then commit and push. `--base` scopes the diff to the bullets this PR added, so another PR's entry is never stamped; `(BREAKING CHANGE)` keeps its terminal position. A hidden-type title (`chore`/`docs`/`test`/`build`/`ci`/`refactor`/`style`, no `!`) owes no entry and needs no stamp.
- `docs/divergence-from-upstream.md` is hand-formatted and excluded from `oxfmt` (`.oxfmtrc.json`): it is a twelve-column register where one table alignment rewrites every row, which turns any branch that adds a `D-*` row into a whole-file conflict. Add rows in place; do not run the formatter over it.
