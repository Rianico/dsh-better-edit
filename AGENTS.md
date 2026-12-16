# dsh-better-edit — notes for agents

A DeepSeek Harness (`dsh`) plugin: hashline-anchored `read`/`edit`/`undo_last_edit` tools (`read_skill` for plain skill loads) plus per-preset guidance overrides. TypeScript, vitest. Gates and live verification: [Verification](#verification).

## Working with Git

Prefer issues + pull requests. See [CONTRIBUTING.md](CONTRIBUTING.md) for Conventional Commits (`commitlint` + `husky`), changelog rules, and `Closes #NN` convention.

## Runtime

- **TypeScript**: `pnpm` v12 + `.nvmrc` (Node 26) + TS v7 + Vite v8; verify via `oxlint` / `oxfmt` / `tsc` / `vitest` (see `package.json`).
- **DeepSeek Harness**: dev baseline `@deepseek-ai/dsh-*@0.2.1-rc.2` + `@deepseek-ai/cordis@4.0.5` (#82). No peer range and no runtime probing — compatibility rides the plugin surface plus optional-service fallbacks (`workingDirectory`, `agentPresets`, `systemPrompt.getSectionOrder`). Keep the `dsh-plugin-guidelines` skill version-pinned with the baseline. When runtime-probing agent assembly, call `assembleContextFor(agent)` / `assemble({ agent, scope: agent })` (`assemble({ agent })` alone shows the global view and hides per-agent tool shadows).
- **0.2.2 admission pin**: the test-only alias `@deepseek-ai/dsh-tools-next` (`npm:@deepseek-ai/dsh-tools@0.2.2-rc.5`) drives the real `ToolsService.resolve` identity re-validation. `pnpm-workspace.yaml` sets `autoInstallPeers: true` so its peer links exist; its agent/session/system-prompt/scope peers resolve to the 0.2.1 baseline, so `pnpm peers check` warns. The pin covers admission identity, not peer-level scope/session identity; `test/integration/self-heal-step-admission.test.ts` also runs the real watcher there, holding a resolved step across an unrelated `tools/change`. Keep `pnpm install --frozen-lockfile` clean.

## Verification

Run the fast gate after every change; run the live gate before a release.

### Checks

| Gate                              | Command                                                                   | Proves                                                                                                |
| --------------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Fast gate                         | `pnpm run verify`                                                         | `oxlint` (incl. comment gate), `oxfmt --check`, `tsc --noEmit` (3 tsconfigs), `vitest run --coverage` |
| Build                             | `pnpm run build`                                                          | `lib/` server bundle + `lib/client.js` toolview bundle                                                |
| Soak lane                         | `pnpm run test:soak`                                                      | four size-bound files at full counts (`DSH_SOAK_FULL=1`); outside `verify`/CI                         |
| Flake probe (operator)            | `scripts/flake-probe.sh [--runs N]`                                       | coverage gate under CPU saturation; refuses CI                                                        |
| Changelog gate                    | `python3 scripts/changelog-gate.py ticket` / `ledger`                     | PR changelog floor; CI: `.github/workflows/changelog-check.yml`                                       |
| Live E2E (operator, release gate) | `scripts/e2e-live.sh up` → browser checklist → `scripts/e2e-live.sh down` | built package mounts in a real `web` profile and its tools render through the UI                      |

- **CI** (`.github/workflows/ci.yml`): `pnpm run audit` + `pnpm run verify` on Linux, plus a Windows filesystem/editor smoke subset (ADR-0044).
- The unit suite covers the engine, contract, and client bundle in isolation; it cannot catch a cordis row that fails validation, a `dsh plugin add` that installs nothing, or a toolview that never renders.
- **Live E2E** needs a dsh model credential and `ego-browser`. Runbook and latest run: [docs/e2e-live-verification.md](docs/e2e-live-verification.md); prompts and selectors: [verification skill](.agents/skills/verify-dsh-better-edit/SKILL.md) + [feature recipes](.agents/skills/verify-dsh-better-edit/features/README.md). Rig: `scripts/e2e-live.sh up` then `down`; `down` removes the throwaway profile and workspace but never evidence.
- **Verification skill**: [.agents/skills/verify-dsh-better-edit/SKILL.md](.agents/skills/verify-dsh-better-edit/SKILL.md) drives the built plugin through the real web UI (launch, doctor, drive, evidence, cleanup). Feature recipes: [features/README.md](.agents/skills/verify-dsh-better-edit/features/README.md). Run its doctor (`.agents/skills/verify-dsh-better-edit/scripts/doctor.sh`) whenever the rig looks off.

## Release

Run the gate in this order before dispatching semantic-release:

1. `pnpm run verify && pnpm run build`
2. **Live E2E first** — `scripts/e2e-live.sh up`, walk the browser checklist via the verification skill ([.agents/skills/verify-dsh-better-edit/SKILL.md](.agents/skills/verify-dsh-better-edit/SKILL.md)), `scripts/e2e-live.sh down`
3. `gh-router` → `gh-release`: check → verify → preview → dispatch → confirm

## Upstream sync — absorbing `pi-better-edit`

- **Upstream**: <https://github.com/Rianico/pi-better-edit> — local checkout `../pi-better-edit` if present (`git remote add upstream https://github.com/Rianico/pi-better-edit.git` when needed).
- **Last absorbed cursor**: `0b1934ccd39dbabcb97ea9957e84b08d730391e7` (2026-10-02, upstream `v2.5.0`). Next full absorb starts from `0b1934c..HEAD` (or `0b1934c..upstream/main`).
- **History & targeted ports**: Full checkpoint history, per-commit verdicts, and every targeted port outside cursor `0b1934c` live in [docs/absorption-plan.md](docs/absorption-plan.md). Cross-repo surface differences (`PLATFORM` / `DESIGN` / `UPSTREAM-ONLY` / `DEBT`) live in [docs/divergence-from-upstream.md](docs/divergence-from-upstream.md) (and host-only designs in [docs/dsh-unique-design.md](docs/dsh-unique-design.md)).

### Sync procedure

1. **Fetch**: `git fetch upstream` or `git -C ../pi-better-edit fetch origin && git -C ../pi-better-edit log <last>..HEAD --oneline`.
2. **Diff**: `git -C ../pi-better-edit diff <last>..HEAD --stat` + `docs/adr/` scan. Read `docs/divergence-from-upstream.md` before triaging so existing surface classes are respected.
3. **Pin sweep**: Re-verify any upstream citation in `src/` and prefer `symbol` citations over bare line numbers.
4. **Plan**: Update `docs/absorption-plan.md` with Basis, Decisions, Phases — preserve deep seams (`HashAssign`, `SessionView`, `FileView`, `Mutation`, `AnchorPipeline`) — name required downstream ADR(s), and reconcile `docs/divergence-from-upstream.md` §10.
5. **Port**: Keep the named-object payload contract `{file, edits: [{anchor_from, anchor_to, replace_with}, …]}` folded by `src/contract.ts` (`editRequestFrom`), trim-only canon `CANON_VERSION=4` (ADR-0040), and canonical-path-seeded 4-char digit-reserved raw-byte anchors `ANCHOR_GENERATION=3` (ADR-0041, ADR-0058).
6. **Verify**: `pnpm run verify && pnpm run build`.
7. **Record**: Update the cursor above (for range absorbs), append the verdict/entry to `docs/absorption-plan.md`, refresh `docs/divergence-from-upstream.md`, file the downstream ADR(s), and add a curated `## [Unreleased]` bullet to `CHANGELOG.md` (unattributed — `pr-land` stamps `(#PR)`).
8. **Commit/PR**: `absorb: pi-better-edit <short> — <summary>`, branch `absorb/<topic>`, PR with `Closes #NN`.

## Navigation pointers

- **Issue tracker**: GitHub (`Rianico/dsh-better-edit`, via `gh`) — [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md).
- **Triage labels**: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix` — [docs/agents/triage-labels.md](docs/agents/triage-labels.md).
- **Domain model & ADRs**: [GLOSSARY.md](GLOSSARY.md), `docs/adr/`, [docs/agents/domain.md](docs/agents/domain.md), [docs/README.md](docs/README.md).
- **Comment grammar & arch guards**: [docs/agents/comment-grammar.md](docs/agents/comment-grammar.md) (`harness/no-comments`, ADR-0056), [docs/agents/arch-guard-inventory.md](docs/agents/arch-guard-inventory.md).
- **Toolchain**: [docs/agents/toolchain.md](docs/agents/toolchain.md).
- **Live E2E**: [docs/e2e-live-verification.md](docs/e2e-live-verification.md) + `scripts/e2e-live.sh` + [.agents/skills/verify-dsh-better-edit/SKILL.md](.agents/skills/verify-dsh-better-edit/SKILL.md) — run before any semantic-release dispatch.
- **Changelog & hooks**: `.husky` runs `commit-msg` + `pre-commit`. `CHANGELOG.md` `## [Unreleased]` is a curated ledger enforced by `.github/workflows/changelog-check.yml` via `scripts/changelog-gate.py` ([ADR-0024](docs/adr/0024-changelog-prepush-guard-retired-gate-owns-boundaries.md)). Local checks: `python3 scripts/changelog-gate.py ticket` and `python3 scripts/changelog-gate.py ledger`; leave new entries unattributed in-lane so `pr-land` stamps `(#PR)`.
