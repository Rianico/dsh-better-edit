# Upstream sync — absorbing `pi-better-edit`

Upstream: <https://github.com/Rianico/pi-better-edit>. Local checkout: `../pi-better-edit` when present
(`git remote add upstream https://github.com/Rianico/pi-better-edit.git` when needed). The live cursor
lives in `AGENTS.md`; per-commit verdicts and checkpoint history live in
[absorption-plan.md](../absorption-plan.md). Surface classes and the port checklist:
[divergence-from-upstream.md](../divergence-from-upstream.md). Host-only designs:
[dsh-unique-design.md](../dsh-unique-design.md).

## Procedure

1. **Fetch**: `git fetch upstream` or `git -C ../pi-better-edit fetch origin && git -C ../pi-better-edit log <last>..HEAD --oneline`.
2. **Diff**: `git -C ../pi-better-edit diff <last>..HEAD --stat` + `docs/adr/` scan. Read
   `docs/divergence-from-upstream.md` before triaging so existing surface classes are respected.
3. **Pin sweep**: re-verify any upstream citation in `src/` and prefer `symbol` citations over bare line numbers.
4. **Plan**: update `docs/absorption-plan.md` with Basis, Decisions, Phases — preserve deep seams
   (`HashAssign`, `SessionView`, `FileView`, `Mutation`, `AnchorPipeline`) — name required downstream
   ADR(s), and reconcile the divergence register (§10) and port checklist (§11).
5. **Port**: preserve the named-object payload contract folded by `src/contract.ts`
   (`editRequestFrom`) and the canon/anchor decisions in ADR-0040, ADR-0041, and ADR-0058.
6. **Verify**: `pnpm run verify && pnpm run build`.
7. **Record**: update the cursor in `AGENTS.md`, append the verdict/entry to `docs/absorption-plan.md`,
   refresh `docs/divergence-from-upstream.md`, file the downstream ADR(s), and add a curated
   `## [Unreleased]` bullet to `CHANGELOG.md` (unattributed — `pr-land` stamps `(#PR)`).
8. **Commit/PR**: `absorb: pi-better-edit <short> — <summary>`, branch `absorb/<topic>`, PR with `Closes #NN`.
