# dsh-better-edit — notes for agents

A DeepSeek Harness (`dsh`) plugin: hashline-anchored `read`/`edit`/`undo_last_edit` tools (`read_skill` for plain skill loads) plus per-preset guidance overrides. Tooling and checks: `package.json`; verification gates: [Verification](#verification). Git, changelog, and PR rules: [CONTRIBUTING.md](CONTRIBUTING.md).

## Compatibility

- **DeepSeek Harness**: baseline and the test-only `dsh-tools-next` alias are pinned in `package.json` + `pnpm-workspace.yaml` (#82). No peer range and no runtime version probing — compatibility rides the plugin surface plus optional-service fallbacks (`workingDirectory`, `agentPresets`, `systemPrompt.getSectionOrder`). Keep the `dsh-plugin-guidelines` skill's baseline in sync.
- When runtime-probing agent assembly, call `assembleContextFor(agent)` / `assemble({ agent, scope: agent })`; `assemble({ agent })` shows the global view and hides per-agent tool shadows.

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
- **Store verification skills**: [verify-formal-store-lifecycle](.agents/skills/verify-formal-store-lifecycle/SKILL.md) (TLA+ slot/teardown model + real-code probe, ~1.5s), [verify-janitor-maintenance](.agents/skills/verify-janitor-maintenance/SKILL.md) (live idle janitor pass + single notice, ~1–3 min), [verify-store-recovery](.agents/skills/verify-store-recovery/SKILL.md) (live corrupt-store quarantine/rebuild, ~1–3 min).

## Release gate

Run in this order before dispatching semantic-release:

1. `pnpm run verify && pnpm run build`
2. **Live E2E first** — `scripts/e2e-live.sh up`, walk the browser checklist via the verification skill ([.agents/skills/verify-dsh-better-edit/SKILL.md](.agents/skills/verify-dsh-better-edit/SKILL.md)), `scripts/e2e-live.sh down`
3. `gh-router` → `gh-release`: check → verify → preview → dispatch → confirm

## Upstream sync — absorbing `pi-better-edit`

Upstream: <https://github.com/Rianico/pi-better-edit> (`../pi-better-edit` local checkout when present).
Last absorbed cursor: `0b1934ccd39dbabcb97ea9957e84b08d730391e7` (2026-10-02, upstream `v2.5.0`).
Procedure, per-commit verdicts, and surface classes: [docs/agents/upstream-sync.md](docs/agents/upstream-sync.md), [docs/absorption-plan.md](docs/absorption-plan.md), [docs/divergence-from-upstream.md](docs/divergence-from-upstream.md), [docs/dsh-unique-design.md](docs/dsh-unique-design.md).

## Navigation pointers

- **Issue tracker**: GitHub (`Rianico/dsh-better-edit`, via `gh`) — [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md).
- **Triage labels**: [docs/agents/triage-labels.md](docs/agents/triage-labels.md).
- **Domain model & ADRs**: [GLOSSARY.md](GLOSSARY.md), `docs/adr/`, [docs/agents/domain.md](docs/agents/domain.md), [docs/README.md](docs/README.md).
- **Comment grammar & arch guards**: [docs/agents/comment-grammar.md](docs/agents/comment-grammar.md) (`harness/no-comments`, ADR-0056), [docs/agents/arch-guard-inventory.md](docs/agents/arch-guard-inventory.md).
- **Toolchain**: [docs/agents/toolchain.md](docs/agents/toolchain.md).
- **Live E2E**: [docs/e2e-live-verification.md](docs/e2e-live-verification.md) + `scripts/e2e-live.sh` + [.agents/skills/verify-dsh-better-edit/SKILL.md](.agents/skills/verify-dsh-better-edit/SKILL.md) — run before any semantic-release dispatch.
- **Changelog & hooks**: [CONTRIBUTING.md](CONTRIBUTING.md) and [ADR-0024](docs/adr/0024-changelog-prepush-guard-retired-gate-owns-boundaries.md).
- **Contribution**: conventional commits & changelog — see [CONTRIBUTING.md](CONTRIBUTING.md); the changelog ledger is gated in CI (`changelog-check.yml`): every entry names the PR that landed it, and the release job retires the migration baseline.
