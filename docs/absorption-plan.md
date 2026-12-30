# Absorption Plan — pi-better-edit → dsh-better-edit

**Basis (current absorb — v2, merged tip):** `pi-better-edit@87a17ebf14a1d980015b721a4fc7082d4c3b9635` (v1.6.0) → `b92e0ec81db0bbcf38849e2cacadb0b5ccb635e5` (upstream HEAD at the FU follow-up lane close, 2026-09-26) — the v2 semantic basis remains `00f8c341574de69a980b3d8de168a080a860e42e` (`v2.2.0-1-g00f8c34`, 2026-09-23; 33 commits, 300 files changed, +49380/-35490), and `00f8c34..b92e0ec` is scaffold/CI-only, held out of the semantic basis by design (see §Follow-up lane and `docs/agents/upstream-sync.md`). Downstream is `dsh-better-edit@0.8.2` (`package.json:3`) on `map/absorb-v2` @ `e731e08746fcf70028ed3ebcdca77dd4a4193490`, cut from `origin/main` @ `f31009b7195bdb0361980f2650239e8db4857e71`. Seven `absorb/*` branch tips are in `origin/main..map/absorb-v2` — `t1-contract-errors`, `t2a-store-schema`, `t2b-leases`, `t3a-sweep-healing`, `t3b-store-durability`, `t3c-identity`, `t3d-serve-claims`; ADR-0022 (`3b2acfb`) and ADR-0023 (`ab713dd`) landed directly on the branch. The eight ADRs this absorb added are `0016`–`0023`. **Basis (historical — the 2026-08-20 v0.3.0 absorb, which §§ Decisions → Pointers below still describe):** `pi-better-edit@6a9cefca` (1.1.3) → `v1.1.4` (42 commits, +8200/-4702); downstream was `dsh-better-edit@0.2.2` on `arch/deepen-all-6` (deepened 6 seams); grilling round 1 (2026-08-20) is authoritative for those sections. Those sections are left as written — they record a completed absorb — and read with two cautions: their `ADR-NNNN` cites are **upstream** numbers (mapped at each row below), and their `E_*` names predate the ADR-0014 renames. Corrections are marked, never silent.

## Decisions (grilling Q1–Q6)

- **Q1 Phased:** P1 = correctness+contract+arch (must ship atomically), P2 = hygiene, P3 = README/glossary. No big-bang.
- **Q2 Payload:** **(a) breaking** — adopt `{path, edits:[[hash,hash,text]]}` verbatim, delete `batch_edit`, major `0.3.0`. No bridge.
- **Q3 Glossary:** merge upstream hashline glossary wholesale into single `GLOSSARY.md` (§§ Hashline + §§ Guidance).
- **Q4 README:** structural mirror of upstream brooks-lint order/tone, keep dsh install matrix, benchmark section _references_ upstream `benchmarks/results/` (same hashline algorithm — no re-run).
- **Q5 Arch mapping:** deep-seam replay (canon→HashAssign, orphan→SessionView/AnchorPipeline, payload→contract.ts/mutation.ts) — no flatten.
- **Q6 Execution:** 6 delta tickets + 1 integration = 7 worktrees, each `typecheck + vitest`, lane integration `build + full suite`, isolated writes.

## Phases

### Phase 1 — correctness + contract (P1, blocks P2/P3)

| Ticket                                       | Branch              | Upstream source                                                                                                                                                              | Deep seam                                                                                                         | Acceptance                                                                                                                                                                                                    |
| -------------------------------------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **T1 — whitespace-insensitive canon**        | `absorb/t1-canon`   | upstream ADR-0005 (`whitespace-insensitive-anchors`) → local ADR-0002, `1b92f4f` `canon()` strip `[ \t\r\n]`, `CANON_VERSION=2`, memoized `getCanon`, snapshot cache version | `hashline/hash.ts`→`HashAssign`, `snapshot-store.ts`, `hashline/resolve.ts`                                       | `canon("  a b ")==="ab"`, `CANON_VERSION` invalidates cache, `prettier` whitespace-only pass does not rotate anchor, string-internal whitespace caveat documented, `npm run typecheck && npm test` green      |
| **T2 — orphaned serve healing & robustness** | `absorb/t2-orphan`  | upstream ADR-0008 (`orphaned-serve-healing`) → local ADR-0004, `abd8372` `25ed5f0` `8cb8d3d`, `a550e07` `2cea04f`                                                            | `SessionView`/`served-state`, `AnchorPipeline.verifyServedRange`, `hashline/served.ts`                            | `patchServed` O(1) eager heal, candidate-span enumeration picks closest, truncation on rejection-echo/external-shrink, `E_RANGE_UNVERIFIED` loop gone, `served-truncation-*` tests ported                     |
| **T3 — merged edit payload**                 | `absorb/t3-payload` | upstream ADR-0007 (`merged-edit-payload-hoisted-path`) → local ADR-0003, `baf6c3b` `71bf701` `c68a040` `958d9d3` `69fe48b`                                                   | `contract.ts`, `mutation.ts`, `tool-edit.ts` (delete `tool-batch-edit.ts`), `edit-engine.ts`, `prompts.ts`        | `edit({path, edits:[[h,h,t]]})` only, `batch_edit` removed, `null` path inference, `EDITS_MAX_ITEMS=32`, `[E_BAD_SHAPE]` on old shape, `tool:edit` order preserved, `typecheck+vitest` on contract/edit tests |
| **T4 — arch purity + preview controller**    | `absorb/t4-arch`    | `a11a833` `394b9ad` `a550e07` `c0c4ee0` `8937060`                                                                                                                            | `HashAssign` purity (no DB in hash layer), `SessionView` drift, `AnchorPipeline.applyOneEdit`, `DebouncedPreview` | `hash.ts` pure (IO injected), `recordDiffServes` helper, `applyOneEdit` shared by single+batch, preview debounced 150ms, noop-loop folded, no extra I/O on read hot path                                      |

### Phase 2 — hygiene (P2, after P1 green)

| Ticket                             | Branch              | Upstream source               | Scope                                                                                                            | Acceptance                                                                                                                        |
| ---------------------------------- | ------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| **T5 — notices & prompts hygiene** | `absorb/t5-hygiene` | `de73860` `3cade32` `cec32eb` | Zed terse notices, lean guidelines (dedupe tool-description rules), schema descriptions 184→39w, `file-kind` etc | Notices match upstream wording (codes unchanged), guidelines lean, `tool:edit/read/undo` descriptions trimmed, no behavior change |

### Phase 3 — docs (P3, after P2)

| Ticket                          | Branch           | Upstream source                                                 | Scope                                                                                                                                                                    | Acceptance                                                                                                                               |
| ------------------------------- | ---------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **T6 — README + CONTEXT merge** | `absorb/t6-docs` | `b52e776` `a120fde` `e645672` `7d5e281`, upstream `GLOSSARY.md` | README brooks-lint reorg (hook, shining points, Why Hashline before Tools, -XX% savings), banner.svg, benchmark section referencing `pi-better-edit/benchmarks/results/` | README order mirrors upstream but keeps `npx @deepseek-ai/dsh` install + profile rows, GLOSSARY.md merged wholesale, no benchmark re-run |

### Integration

| Ticket                               | Branch                  | Scope                                                                                                                                                                                            | Acceptance                                                                                            |
| ------------------------------------ | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| **T7 — integration + release 0.3.0** | `absorb/t7-integration` | merge P1→P2→P3 onto `arch/deepen-all-6`, bump `package.json` `0.3.0`, CHANGELOG `[Unreleased]`→`[0.3.0]`, `npm run typecheck && npm test && npm run build` full suite, no cross-worktree clobber | `git status` clean, `npm run build` emits, `typecheck` zero errors, all 7 worktrees merged, single PR |

## Worktree discipline

- One worktree per ticket = own directory, own branch. `git worktree add ../.worktrees/<ticket> -b <branch> arch/deepen-all-6`
- Each ticket worktree writes only inside its seam (see table). Main agent verifies `typecheck+vitest` in that worktree before integration.
- `T7` integrates sequentially: `T1→T2→T3→T4` rebase order, then `T5`, then `T6`.
- Benchmark harness (`benchmarks/`, `scripts/practical-token-benchmark.mjs`) is **not** ported — README references upstream results per Q4.

## Pointers for subagents

- Upstream diff base: `6a9cefca6c6e7011f5a20f058f9e17e3375419da..v1.1.4` in `/Users/zhengxk/development/ai/pi-better-edit`
- Downstream deep seams: `src/hashline/`, `src/file-view.ts`, `src/session-view.ts`, `src/mutation.ts`, `src/hash-store.ts` (hashAssign), `src/hashline/anchor-pipeline.ts`
- ADRs to port (these are **upstream** `pi-better-edit` filenames — none of these numbers is a local ADR): `0005-whitespace-insensitive-anchors.md` → local `0002`; `0006-compact-json-edit-payload.md` + `0007-merged-edit-payload-hoisted-path.md` → local `0003` (upstream `0006` itself was never ported — see ADR-0003's Amendment); `0008-orphaned-serve-healing.md` → local `0004` (copy+adapt, not verbatim)
- Local ADR numbering, so the mapping above is checkable: local `0001`–`0007` are dsh's own allocation, then the sequence jumps to `0012`. **`0008`–`0011` were never allocated on this line** — `git log --oneline --diff-filter=A -- "docs/adr/0008*" "docs/adr/0009*" "docs/adr/0010*" "docs/adr/0011*"` over HEAD's history returns nothing, and the four commits that ever added such a file (`b60ad00`, `6ec52f2`, `65b8eb1`, `d84bb87`) are all non-ancestors of HEAD, reachable only from `origin/map/sync-upstream` or the upstream remotes. From `0013` the local sequence deliberately tracks upstream's numbers — `0013-pos-free-roundtrip-optimization` and `0014-user-model-audience` are slug-identical to upstream's — while local `0012-vscode-encoding-model` is dsh-only, occupying a number upstream leaves free (upstream's own gap is `0011`–`0012`). Consequence: an `ADR-0008`/`0009`/`0010` cite in this file is an **upstream** number, not a stale local one — the same defect class as the `ADR-0024` cites ADR-0019 carries, and the reason `0007 → 0012` is a numbering gap rather than four missing files.
- Verification gates: `npm run typecheck`, `npm test` (vitest), `npm run build` (T7 only). Use `.lsz/tmp` for scratch, never repo root.

## Sync 2026-09-05 — pi-better-edit v1.2.1 → v1.6.0 (audit triage)

**Basis:** `pi-better-edit@7b9195851..87a17eb` (64 commits, v1.2.1 → v1.6.0). Downstream is `dsh-better-edit@0.6.3`. Prior checkpoint `7b91958` absorbed via 0.3.x–0.6.x cherry-picks (#38 boundary-dup removal, #42 tombstone). Decisions: preserve deep seams (AnchorPipeline, SessionView, FileView, Mutation, contract.ts, guidance/) — port behavior, never structure; keep payload contract `{path, edits:[[h,h,t]]}` and `CANON_VERSION=2`.

### Already absorbed (no action)

- #54 boundary-dup removal → 0.6.0 (#38) + local ADR-0007 (`remove-boundarydups-autofix`).
- #56 tombstone+epoch core → 0.6.1 (#42) + ADR-0013.
- upstream ADR-0009 (`bounded-hash-echo-guard`) → local ADR-0005 + `write-hook.ts` (upstream cites our #29).
- upstream ADR-0010 (`user-facing-drift-signals`) → local ADR-0006 + `edit-response.ts`. **This row's claim is superseded:** `edit-response.ts` no longer strips `Batch drift note:` — the note was retired outright (upstream #55 S2). `finalizeResult` (`src/edit-response.ts:109-112`) is `input.diff + warnBlock(input.warnings)` and never reads `driftNotice`; `driftBlock` (`src/edit-response.ts:147`) has zero call sites; `test/core/error-codes.test.ts:147-152` (`batch drift note retired (#55 S2)`) pins warnings passing through with no special-casing. See ADR-0006's Amendment.
- #70 dense re-serve after write → covered by design (write hook auto-reads full file via `readAndServe`); verify with test in T4 lane.

### Ignored by design

- v1.4.0/v1.5.0 arch deepening (MutationEngine, ServedSession, FileContent, LifecycleHooks, payload-contract module, tui-presenter) — structural divergence, intentional.
- Scaffold/CI (semantic-release, husky tolerance, pre-push, coverage thresholds, node 22) — ours is tag-first + own release script.
- v1.2.x lens P1–P7 + docs (Obsidian prompt merge, format normalization) — upstream-internal.
- upstream ADR-0002 (`session-keyed-served-state`) store-seam amendment — structural, no semantic change. **Not** local ADR-0002, which is `whitespace-insensitive-anchors`; upstream touched `pi-better-edit@00f8c34:docs/adr/0002-session-keyed-served-state.md` inside `7b9195851..87a17eb`.

### Tickets (branch per ticket, worktree per branch, base `main`)

| Ticket                                 | Branch                  | Issue | Upstream source                 | Seam                                                                            | Acceptance                                                                                              |
| -------------------------------------- | ----------------------- | ----- | ------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| **T1 — audience split + code renames** | `absorb/t1-audience`    | #45   | `dd1a779` (ADR-0014), `b0bcf0b` | error codes repo-wide, `edit-response.ts`, `GLOSSARY.md`, new ADR, `guidance/`  | old-code grep zero hits in `src/`; tests on new codes + `[TO MODEL]`/`[USER]`; `typecheck+vitest` green |
| **T2 — canon-deficit drift**           | `absorb/t2-drift-canon` | #46   | `95c4703`, `3d0ba99`            | `session-view.ts` (`computeDrift`/`scanDrift` + `servedCanons` threading)       | duplicate-line sequential edits silent; true loss reported; `typecheck+vitest` green                    |
| **T3 — Gemma bleed hardening**         | `absorb/t3-gemma`       | #47   | `e67f493`                       | `prompts.ts`, `contract.ts` (`sanitizePath`)                                    | `EDIT_DESCRIPTION.length < 800`; wrapped-path tests; `typecheck+vitest` green                           |
| **T4 — epoch full-read gating**        | `absorb/t4-epoch`       | #48   | `3918292`                       | `read-and-serve.ts` (`clearDriftReported` gate), `mutation.ts` zero-serve check | partial preserves drift-reported; full clears; `typecheck+vitest` green                                 |

Integration: merge T1→T2→T3→T4 onto `main` sequentially (T1 first — it renames codes the others touch), `npm run build` on final lane, single PR per ticket with `Closes #NN`.

## Debt — T4 (CP1-r3): four declaration-only codes

### Debt — T4 deleted four declaration-only codes; the next absorb reintroduces them WITH producers

Upstream `00f8c341574de69a980b3d8de168a080a860e42e` (pi-better-edit v2.2.0+1) produces six codes that **do not
exist at the last absorbed checkpoint `87a17ebf14a1d980015b721a4fc7082d4c3b9635` (v1.6.0)** — whole-tree
`git grep` for each of the six is **0** at that revision. Producer lines at `00f8c34`:

| code                       | upstream producer                                                                                                                                                                                                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `E_FOREIGN_ANCHOR`         | `src/hashline/lease-resolve.ts:116` (`throw new DomainError`)                                                                                                                                                                                                                         |
| `E_UNKNOWN_ANCHOR`         | `src/hashline/lease-resolve.ts:118`, `src/hashline/served-verification.ts:745`, `src/hashline/apply.ts:278`                                                                                                                                                                           |
| `E_UNVERIFIED_RANGE`       | `src/hashline/lease-resolve.ts:186` (`code:`), `src/hashline/served-verification.ts:42` (`export type ServedCode` — the union; `git -C ../pi-better-edit grep -n "ServedCode" 00f8c34 -- src/`. The `:187` this row used to cite is a `makeServedRejection` parameter, not the union) |
| `E_TARGET_LOST`            | `src/hashline/served-verification.ts:170` (builder `return new DomainError("E_TARGET_LOST", …)`)                                                                                                                                                                                      |
| `W_NEVER_SERVED_SHAPE`     | `src/hashline/served-guard.ts:279` (`formatWarning`)                                                                                                                                                                                                                                  |
| `W_SERVED_PREFIX_MISMATCH` | `src/hashline/served-guard.ts:202`, `:219` (`formatWarning`)                                                                                                                                                                                                                          |

T4 (CP1-r3) **deleted** the four `E_*` declarations from `src/domain-errors.ts` (0 local producers, 0 `docs/`
hits, no nameable owner in the T1–T8 map) and **kept** the two `W_*` behind `DEFERRED_PRODUCERS`.

**This paragraph used to quote `DEFERRED_PRODUCERS`' shape, and the quote went stale — cite the source, do not copy it.** The live entry is `src/domain-errors.ts:891-909`: both codes carry `owner: "src/hashline/served-guard.ts"` and `trigger: { text: "src/hashline/served-guard.ts", holds: (fired) => !fired.has(<code>) }`. The lane-letter owner and the string trigger this file used to quote exist nowhere in `src/`; `src/domain-errors.ts:879-889` records the replacement ("T6 replaced the lane-letter owner (`Q-T6`) with the addressable producer seam"), and `test/arch/domain-error-registry.test.ts` pins `owner` and `trigger.text` BY IDENTITY (C7/C16), so changing one is a deliberate edit that must touch the test. The owner names the **upstream** producer seam — the same file the two `W_*` rows above cite at `00f8c34` — which does not exist locally yet; that absence is precisely why the codes are still deferred.

**Both halves of the retired entry are resolved, and neither is re-pointed at a new predicate.**

- _Owner_ — a bare `T6` was never an addressable identity: the Phase-3 `T6 — README + CONTEXT merge` row above gives `T6` to the docs lane while the T4 brief gave it to multi-window read, and `src/domain-errors.ts:823-828` cites exactly that collision as the reason `owner` must name a seam. The live owner names one, so the ambiguity is removed rather than re-worded.
- _Trigger_ (`region-scoped serves land`) — **fired.** Region-scoped rejection serves landed as [ADR-0022](adr/0022-region-scoped-rejection-serves.md) at `3b2acfb`. The entry's other half, multi-window read, was declined at the time by [ADR-0023](adr/0023-multi-window-read-declined.md); that decline was **superseded 2026-09-26 (FU-6)** when the operator overruled all recorded declines and `2334352`'s `windows` contract landed — see ADR-0023's §FU-6 amendment. The trigger's retirement stands: both halves are now resolved by landing, not by predicate.
- _What retires these codes now_ — `holds(fired)` flips false exactly when a producer for the code becomes visible to the caller's witness scan, and the arch oracle then fails the run with `<code> gained a producer — remove it from DEFERRED_PRODUCERS` (`test/arch/domain-error-registry.test.ts:251`). That verdict is derived from source and needs no plan-side trigger, so this file owes the next absorb only the per-code mapping decision recorded below.

**Instruction for the next absorb (`87a17eb..upstream/HEAD`):** when these producers are ported, **reintroduce
each code WITH its producer — never as a bare declaration.** The union members are gone, so a ported producer
will not compile until the absorber records a per-code decision, here: (i) _adopt_ the upstream diagnostic
(re-add registry entry + payload map + union member + producer), or (ii) _map_ it onto the local family
(`E_STALE_RANGE` / `E_UNSERVED_RANGE` / `E_STALE_ANCHOR`, ADR-0018/0019/0020). Do not leave this file silent
about which was chosen.

**Ported post-checkpoint (FU-6, 2026-09-26 — supersedes the ADR-0023 exception above):** upstream `windows: ReadWindow[]` + read-path stats consolidation from `pi-better-edit@2334352` (ancestor of cursor `00f8c34`) landed under the operator's overruling of all recorded declines — see `docs/adr/0023-multi-window-read-declined.md` §FU-6 amendment. The original decline rationale (buildWindowedPreview unions rows by position under one shared line budget, `_mergeServedRows` already merges across sequential reads, so the delta was call-count convenience) is kept there as the measurement record; the ruling substituted ownership for the argument. Nothing remains deliberately unported between `87a17eb` and `00f8c34`.

## Follow-up lane 2026-09-26 — `absorb/follow-upstream` (FU-1..FU-8): conformance re-audit at `b92e0ec`

**Basis:** upstream `pi-better-edit@b92e0ec81db0bbcf38849e2cacadb0b5ccb635e5` (checkout HEAD; CP0 freshness gate: `log b92e0ec..HEAD` empty, re-verified at lane close). Downstream base `map/absorb-v2` @ `da4a177`; lane = 9 commits `5fb9141..a2b211d` plus the FU-8 close. This lane is NOT a range absorb: `00f8c34..b92e0ec` is scaffold/CI-only and stays ignored by design — what was reconciled is the v2 absorb's conformance to the re-audited tip, ticket by ticket, each verdict recorded in its own commit (ADRs amended in-commit, never relitigated here):

| Ticket | Commit(s)                         | What landed (upstream referent `b92e0ec` unless noted)                                                                                                                                                                                                                 |
| ------ | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FU-1   | `5fb9141`                         | applied-diff removal capping at `DIFF_REMOVED_CAP` (head 2 + `[N lines omitted]` + tail 2, cursor still advances)                                                                                                                                                      |
| FU-2   | `36d9d48`                         | `sessionKeyFor` fails loud without a session — randomUUID fallback deleted (upstream #168/#165)                                                                                                                                                                        |
| FU-3   | `edc516d`                         | upstream ADR-0024 decision 1 adopted: interior-`null` acceptance on the leased route, headline-for-headline with `details.cause` (supersedes ADR-0019's decline)                                                                                                       |
| FU-4   | `b65d437` + `7299bfe` + `554f874` | granular rejection-code port (`E_UNKNOWN_ANCHOR`/`E_FOREIGN_ANCHOR`/`E_TARGET_LOST`/`E_UNVERIFIED_RANGE`) with the lease-first boundary interception; ledger re-measure of FU-3/FU-4-renamed cells; residual notes corrected against upstream lines (ADR-0022 amended) |
| FU-5   | `c6fa426`                         | the two `W_SERVED_*` warning producers landed (§4.7) — `DEFERRED_PRODUCERS` is empty                                                                                                                                                                                   |
| FU-6   | `e79f9e0`                         | `2334352` multi-window reads + read-path stats consolidation (operator overruled all recorded declines; ADR-0023 superseded — §FU-6 amendment preserved above)                                                                                                         |
| FU-7   | `a2b211d`                         | batch envelope cause semantics conformed (`batchAbortFor`/`batchAbortForMany` field-for-field; `.code` stays `E_BATCH_ABORT` — ADR-0014 amended with the ruling)                                                                                                       |
| FU-8   | this commit                       | spec refresh (this section, the Basis line above, `AGENTS.md` cursor → `b92e0ec`, CHANGELOG note) + full mutate-ledger sweep                                                                                                                                           |

**FU-8 sweep verdict:** ids re-derived from scratch at `a2b211d` — 53 cells (`--list | rg -c 'RED='`), fanned across seven measurement chunks. 52 MATCH as recorded (incl. the three measured-GREEN `RED=0` cells T5M22/T5M26/T5M28 and N1's surviving caveat). One moved set: **T5M14** (legacy `snapshots` row deleted by the sweep) lost `evictedTarget` — FU-4 (`b65d437`) flipped vacuum-interaction cell 11 to `E_TARGET_LOST` at the lease-boundary interception, a stage that fails before any snapshot row is consulted, so the mutant no longer changes its outcome (measured 1/1, reproduced twice). Re-anchored to `crossTable` only (D2 stays directly refuted there); `evictedTarget` remains refutable through T5M29. No other drift; no behavior commit since the last per-ticket re-anchor moved a set that this sweep did not already carry.

## Residual ledger 2026-09-27 — RX-5 (keel K-9): every recorded residual in one section

Off-VCS lane notes are not records (`/tmp/lane-report-notes.md` is gone the moment the box is). This section
houses all residual rulings with their reasons; the POST-LANE rows are **recorded, never implemented** — a
future lane must dispatch them explicitly.

| Residual                                                                  | Reason it stays                                                                                                                                                                                  | Durable record                                                                                                                   |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| Per-item never-served hint remainder (FU-5-i)                             | Repaired in FU-R R1 as far as the ruling allows (per-call aggregation at the FU-7 seam); any remainder is the ruling's shape, not debt                                                           | ADR-0025 deviation (1) closed note (`fcad66e`)                                                                                   |
| Envelope `.code` stays `E_BATCH_ABORT` (FU-7)                             | `formatError` couples code↔payload↔formatter — forwarding an item code renders the wrong formatter; retained deviation with reason                                                               | ADR-0014 amendment; refutable pin at `test/core/batch-identity.test.ts` ("toEqual code") + `batch-aggregation.test.ts`           |
| Write-channel note candidate (FU-5-ii)                                    | Small bounded port — one warn site wired into the write path + warn-stage tests mirroring `served-guard-warning-stages.test.ts`; outside the FU-5 target files, ruled OUT of the 2026-09-26 lane | Upstream referent `pi-better-edit@b92e0ec:src/lifecycle-hooks/index.ts:188-197` vs `src/write-hook.ts:74` (refusal-only channel) |
| K-2/K-4 runtime cycles (`anchor-pipeline ↔ session-view`; barrel-induced) | ESM hoisting holds and the suite is green — a structural break (formatting-leaf extraction / type-only barrel) is unjustified churn today                                                        | keel review K-2/K-4 (this lane)                                                                                                  |
| K-3 persistence face leaks JSON-string shapes                             | Redesign-scale: the fix changes storage encoding at the SessionView boundary, not a hygiene patch                                                                                                | keel review K-3; ADR-0019 §K-11 amendment names the reach-arounds' retirement trigger meanwhile                                  |
| `buildWindowedPreview` budget arithmetic                                  | Imported upstream complexity — parity is the ruling; the honest mitigation already landed as a comment fix (FU-R R3, `fcad66e`)                                                                  | APoSD review P2-4                                                                                                                |
| `ReadWindow` shallow triple-surface                                       | R4(d) stands — recorded no-fix with reason, not reopened                                                                                                                                         | APoSD review P2-5                                                                                                                |
| CRUX-R1 leased-route `E_UNKNOWN_ANCHOR` wording                           | State not tool-reachable (probe-verified); remedy if ever dispatched: route the mirror-miss to the truncated-window `E_STALE_RANGE` wording or a direct-call pin                                 | crux review P3-R1                                                                                                                |
| CRUX-R2 `normWindows` raw TypeError on non-array                          | Upstream-verbatim — a local guard would itself be drift under the parity ruling; the tool schema makes it unreachable below the seam                                                             | crux review P3-R2                                                                                                                |

## Sync 2026-10-29 — pi-better-edit v2.2.0-3 → v2.3.0 (`b92e0ec` → `0925f1a`): edit-diff gap projection

**Basis:** upstream `pi-better-edit@b92e0ec81db0bbcf38849e2cacadb0b5ccb635e5` (v2.2.0-3, the FU-lane cursor) → `0925f1a19555adbd7c1974af94d397154511451d` (v2.3.0, 2026-09-27) — 4 commits, 3 semantic + 1 release. The release commit `0925f1a` (`chore(release): 2.3.0`) is deliberately NOT ported: downstream versions independently at 1.1.0. Freshness at lane close: the checkout's `main` has since advanced to `050d142` (`v2.14.0`, 2026-10-28), 121 commits beyond `0925f1a` — deliberately unabsorbed backlog; the next sync starts from `0925f1a`.

**Decisions:** preserve the deep seams (HashAssign, SessionView, FileView, Mutation, AnchorPipeline) — port behavior, never structure; adapt to this repo's inlined `genDiff` shape rather than mirroring upstream's extracted `contextLinesToShow`; keep the named-object payload contract `{file, edits}` folded by `editRequestFrom` and `CANON_VERSION=2` untouched; no downstream version bump rides the absorb.

| Ticket | Commit(s)             | What landed (upstream referent → downstream port)                                                                                                                                                                                                                                                                                                                                                  |
| ------ | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1     | `31d67d8` → `e98c62d` | `contextLinesToShow` guard (#172, closes #166): a middle gap of (context, 2×context] renders whole — the markerless slice used to drop rows without advancing the cursors, shifting every anchor after the gap                                                                                                                                                                                     |
| T2     | `71e0107` → `8eff495` | single-projection contract (#174, closes #169): counted ` ... [N lines untouched] ...` (both cursors advance exactly N) and ` - ... [N lines deleted] ...` (old cursor); bare ` ...` only at leading/trailing edges; added spans never collapse; the return contract + collapse invariant are stated on `genDiff`; projection-audit corpus; `GLOSSARY.md` gains `projection` and `source of truth` |
| T3     | `ab06895` → `fbac4e6` | ctx-0 middle gaps marker-only (#175, closes #170): the ctx-0 tail is taken explicitly (`contextLines === 0 ? [] : displayLines.slice(-contextLines)`) because `slice(-0)` returns the whole array, so gap rows rendered behind the marker while `skipMiddle` advanced past them and anchors after the marker desynced; ctx-0 audit leg + dedicated regression                                      |
| Docs   | `ff7822e`, `07b1481`  | Unreleased bullets + the absorbed-range note (`CHANGELOG.md`); `Last absorbed checkpoint` → `0925f1a` with the `Checkpoint history` row (`AGENTS.md`)                                                                                                                                                                                                                                              |

## Sync 2026-11-04 — post-`0925f1a` opportunistic ports (lane `a245`): undo counts, wire shape, blocked-hash vocabulary

**Basis:** upstream `pi-better-edit@0925f1a19555adbd7c1974af94d397154511451d` (v2.3.0) → `0b1934ccd39dbabcb97ea9957e84b08d730391e7` (`chore(release): 2.5.0`, 2026-10-02) — 19 commits, triaged one commit at a time on lane `a245`; every commit in the range carries a disposition below. The lane closes the cursor at `0b1934c`; nothing beyond it is claimed (`0b1934c..050d142`, the checkout's later `main`, is 102 commits of unabsorbed backlog).

| Ticket | PR   | Upstream referent    | Verdict                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------ | ---- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1     | #96  | `665a05d`            | PORTED — undo-summary counts derive from the source line multisets instead of the rendered rows (`src/tool-undo.ts`; `cntDiff` deleted)                                                                                                                                                                                                                                                                                                       |
| T5     | #100 | `5dacf56`, `6b9faa6` | PORTED — the payload wire-shape pin (`test/tools/edit-wire-shape.test.ts`); `6b9faa6` DECLINED — no typebox consumption anywhere downstream (recorded in `AGENTS.md`)                                                                                                                                                                                                                                                                         |
| T2     | #97  | `8ad9a51`, `3e1f6dc` | Declined the tombstone → blockedHashes rename and PORTED the dead-member retirement (downstream says `retired` since ADR-0013); declined `3e1f6dc`'s mirror-seam deletion because the non-leased route is live — [ADR-0028](adr/0028-blocked-hashes-vocabulary.md)                                                                                                                                                                            |
| T3     | #98  | `a7bc3de`            | ADAPT — CAND-9 drift episode keys and CAND-3's post-write retirement ordering on both paths. Seven of the commit's 55 files landed: `src/drift.ts`, `src/edit-undo.ts`, `src/mutation-engine/engine.ts`, `src/served-session/session.ts`, `test/core/drift.test.ts`, `test/integration/post-write-commit-atomicity.test.ts`, `CHANGELOG.md`; the other 48 are declined as upstream-internal or structurally divergent (per-CAND ruling below) |

| T6 | #101 | `b0a3e30` | DECLINED — the prebuilt esbuild bundle is a pi-extension contract (`main` → `dist/index.js`, `prepare` bundles, `pi.extensions`); a dsh plugin's entry is the tsc-built `lib/` plus `cordis.patch.yml`, so there is no per-session TS transpilation to avoid. Only the manifest half applies and lands as `test/arch/install-surface.test.ts` (see below) |
| T7 | #102 | `a0691f5` | DECLINED — the ledger-clearing defect has no downstream carrier: `scripts/changelog-unreleased.py` has no `clear` subcommand, `release.yml` never clears `[Unreleased]`, and the promotion plugin owns emptying it after promotion (see §T7) |
| T4 | #99 | (none) | **DECLINED by operator ruling 2026-11-04** — pi-lens is a pi extension, so cooperative bridges are out of scope for this dsh plugin; the external-mutation-healing track (#53) stands (see §T4) |

### T3 — `a7bc3de` review track: per-CAND ruling

| CAND   | Upstream change                                                                                              | Ruling                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------ | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CAND-1 | delete dead facades (`edit-presentation.ts`, `edit-pipeline.ts`, served-session wrappers, duplicate `toCwd`) | DECLINED — none of those facades exist downstream; the one local shim (`src/edit-engine.ts`) is not dead (a type-only importer banked by two coverage suites), so deleting it is test churn with no behaviour change — **SUPERSEDED 2026-11-17 (lane `arch-r1`): [ADR-0033](adr/0033-retire-duplicate-name-shims.md)**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| CAND-2 | split the 1322-line pipeline into `batch-span-gate.ts` + `edit-source.ts`                                    | DECLINED — structure: downstream's pipeline is `anchor-pipeline.ts` + `mutation/engine.ts`; mirroring the upstream module split would flatten our seam                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| CAND-3 | one post-write commit transaction on both paths; undo retirement after the write                             | ADAPT (behaviour PORTED) — both ordering defects were real here: the apply phase retired freed anchors before the write landed, and undo retired before `writeText`. Edit path: `runFileEdits` now returns `newlyRetired` and `mutation.ts` retires after the commit unit — ordered but NOT atomic, with an acknowledged window: a fault in the post-write retire leaves the freed anchors live for the session (warn-and-continue; self-healing via a loud reject on the next use of a freed anchor), because folding retirement back into the write unit reintroduces the torn state this ticket removed. Undo path: retirement moved after the write and into the snapshot-adopt + undo-pair-clear transaction (`retireAnchorsInStore`) — that triple stays one unit. Downstream deliberately keeps the serve write as its own best-effort unit instead of folding it in — test `test/core/post-write-commit-atomicity.test.ts` |
| CAND-4 | `src/error-envelope.ts` assembler; `MutationFailure.code` typed as `DomainErrorCode`                         | DECLINED — downstream's envelope fields are composed by `DomainError`/`formatError` and the batch envelope (`batchAbortFor*`, ADR-0014/0017 FU-7 conformance); extracting a module is structure, and `isRangeCause` would be a validator with no reader                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| CAND-5 | bind the preview's session at arm time and drop a stale compute                                              | DECLINED — downstream's `DebouncedPreview` has no caller in `src/` or `test/` (`rg`-verified), so there is no preview and no session switch to protect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| CAND-6 | `denseServeRows` single owner for the serve-record row shape                                                 | DECLINED — four `{position, hash}` sites remain, but the shape is a two-field literal; a helper would be structure with no invariant behind it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| CAND-7 | reword the projection contract; ctx-0 audit legs                                                             | DECLINED — downstream already states the same contract after ADR-0027 (a230 lane) and its projection-audit corpus covers the ctx-0 legs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| CAND-8 | unify marker diction on "deleted"; engine emits `genDiff` directly                                           | DECLINED — downstream unified on "deleted" with #174's port (`DIFF_REMOVED_CAP` marker) and has no separate engine preview renderer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| CAND-9 | drift-notice episode keys on the rebased current-file position                                               | PORTED — `driftEpisodeKey` plus the `computeDrift`/`scanDrift` keys in `src/session-view.ts`; tests in `test/core/drift.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

### CAND-1 reversal (2026-11-17, lane `arch-r1`) — the edit-engine shim was dead after all

The decline rested on two grounds: a type-only importer, and two coverage suites that banked the shim.
The importer (`src/tool-edit.ts:20`) was naming `PreparedItem`'s owner through an alias and moved to
`./mutation/engine.js` in one line; the suites pin `mutation/engine.ts` and `mutation.ts` behaviour and
were re-pointed at those owners, not deleted. The same sweep retired the five
`export * from "./file-view.js"` shims, the FileView sub-graph rooted at `readNormFile`, the orphan
`preview-controller.ts`, and the ten-line `mutation.ts` re-export block — see
[ADR-0033](adr/0033-retire-duplicate-name-shims.md).

### T6 — `b0a3e30` prebuilt bundle: decline, with the manifest half ported

Upstream ships a prebuilt esbuild bundle as the extension entry because its host transpiles ~67
TypeScript modules on every session start (806 ms). A dsh plugin loads `lib/index.js`, the tsc
output, and resolves the bundle through `dsh.bundle.patch` — there is no per-session transpilation to
avoid, no `pi.extensions` field, and no `dist/` artifact. The build pipeline is therefore declined
in full; only the manifest invariants both surfaces depend on are pinned:

| Upstream file                                | Ruling                                                                                                                                                                                                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `package.json`                               | DECLINED — `main` → `./dist/index.js`, `prepare` → bundle, esbuild devDependency, optional peers. Downstream keeps `main: lib/index.js`, `prepare: tsc && husky`, no bundler                                                                            |
| `pnpm-lock.yaml`                             | DECLINED — esbuild tree for the bundle pipeline                                                                                                                                                                                                         |
| `scripts/prepare.mjs`                        | DECLINED — upstream's install-time bundler; downstream's prepare stays `tsc`                                                                                                                                                                            |
| `scripts/build-dist.mjs`                     | DECLINED — esbuild bundler                                                                                                                                                                                                                              |
| `scripts/verify-dist.mjs`                    | DECLINED — artifact freshness/corruption guards for a bundle we do not ship                                                                                                                                                                             |
| `scripts/verify-dist-mutations.mjs`          | DECLINED — 17 mutations of the bundle guards                                                                                                                                                                                                            |
| `scripts/measure-import.mjs`                 | DECLINED — import-ratio gate (artifact/source ≤ 0.75) for the bundle                                                                                                                                                                                    |
| `scripts/install-surface-check.mjs`          | DECLINED — validates `pi.extensions` resolution; no such field downstream (the manifest half is pinned in-test instead)                                                                                                                                 |
| `scripts/install-smoke.mjs`                  | DECLINED — clone-install-verify cycle driven by `prepare`                                                                                                                                                                                               |
| `scripts/lib/git-tree.mjs`                   | DECLINED — tree hashing for the artifact guard                                                                                                                                                                                                          |
| `.github/workflows/ci.yml`                   | DECLINED — upstream `artifact`/`install-surfaces`/`install-smoke` jobs; downstream CI has no bundler to gate                                                                                                                                            |
| `CHANGELOG.md`                               | DECLINED — no downstream user-visible change rides a decline                                                                                                                                                                                            |
| `docs/adr/0027-prebuilt-bundle…`             | DECLINED — upstream ADR; downstream 0027 is the a230 lane's projection record, and this decline needs no ADR                                                                                                                                            |
| `test/arch/extension-entry-resolves.test.ts` | ADAPTED — the applicable half lands as `test/arch/install-surface.test.ts`: one built entry through `main` and `exports`, the tarball shipping `lib` + the declared `dsh.bundle.patch`, and `prepare`/`prepublishOnly` unable to swallow a failed build |

### T7 — `a0691f5` release ledger: decline (defect absent downstream)

Upstream's defect: `release.yml` ran `scripts/changelog-unreleased.py clear` **before**
semantic-release, so `scripts/release-changelog.mjs` promoted an already-empty `[Unreleased]` and
releases 2.3.0/2.4.0 shipped with empty bodies. The fix deleted the workflow step, deleted the
`clear` subcommand, and synced the script with the harness scaffold (ADR-0017 upstream).

Every carrier of that defect is absent here:

| Carrier          | Upstream (pre-fix)                                              | Downstream                                                                                                                                                                                                        |
| ---------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Release workflow | `.github/workflows/release.yml` step `Clear Unreleased section` | `.github/workflows/release.yml:40` runs `changelog-gate.py ledger --update-baseline` only (retires migration baselines; never touches `[Unreleased]`), then `:42` `pnpm exec semantic-release`                    |
| Ledger script    | `scripts/changelog-unreleased.py` carried a `clear` subcommand  | `scripts/changelog-unreleased.py:388` — `choices=["update", "check"]`; no `clear` exists to re-wire                                                                                                               |
| Promotion        | Promotion plugin emptied an already-cleared section             | `.releaserc.json` wires `./scripts/release-changelog.mjs`, whose header (`:2`–`:17`) states it promotes the curated ledger and re-opens an empty `## [Unreleased]` **after** promotion, surviving the second call |
| Restoration      | `CHANGELOG.md` bodies restored from parents                     | No empty release bodies to restore — downstream `## [1.2.0]` and earlier carry their curated entries                                                                                                              |
| Contributor note | `CONTRIBUTING.md` warning                                       | `CONTRIBUTING.md` already documents the curated-ledger flow; the gate at both CI boundaries (ADR-0024) fails loud instead of clearing                                                                             |

The decline is structural: the downstream gate is read-only toward CHANGELOG by construction (`ledger` /
`ticket` phases; only `--update-baseline` writes the baseline file, at `scripts/changelog-gate.py:472`),
so there is no verb a release path could misuse to clear the ledger. No port, no
ADR — a pure decline.

### T4 (#99) — DECLINED by operator ruling 2026-11-04

The pi-lens read + mutation bridges (upstream `b21b89f`, `eb5ed39`) are **not absorbed**: pi-lens is a pi extension, and cooperative bridges are out of scope for this dsh plugin. The external-mutation-healing track (#53) stands — every non-hashline write remains hostile drift to detect, fail loud on, or heal around — and the roadmap (#1) keeps that direction. The lane's triage recommendation (decline full port; read-only export only if cheap) is superseded by the ruling: no bridge code of either kind lands.

Separate open item, preserved here because this section previously mixed the two D1 labels: ADR-0021 §Residuals D1 — the served-guard true-LRU tracker (upstream `595692f`, `SERVED_REFUSAL_MAX_ENTRIES = 256`) — is still unported. Its predicate trigger (`git merge-base --is-ancestor 595692f <absorbed-checkpoint>`) already returns true at `0b1934c`, so the residual is ripe; resuming it means absorbing the tracker on the HashAssign/SessionView seam and bounding `noopLoopTracker`. That residual is owned by ADR-0021, not by #99, and stays open.

### Missed line inside the absorbed range — `3b22008`

`3b22008` (upstream `feat(errors): unify the error and warning contract`) is an ancestor of the
absorbed checkpoint `00f8c34`, but the v2 absorb missed one of its lines: the stale/ambiguous
rejection dedupe. One invariant, half applied — a rejection counts and names distinct anchors,
never bounds.

| Upstream referent                                                                                                | Verdict                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `3b22008` — `src/hashline/resolve.ts`: `notFound`/`ambiguous` deduped by `ref.hash` before the headline and note | PORTED (#107) — `src/hashline/anchor-pipeline.ts` `fmtMismatchWithServes`; one `WHY` comment states the invariant, and the headline/pluralisation, `refList`, `numericAnchorNote` input and both context-block loops consume the deduped lists unchanged |

## Sync 2026-11-21 — targeted ports of upstream `6675a47` (canon v4, trim-only) and `a14fbc7` (raw-byte anchor identity)

**Basis:** `pi-better-edit@6675a47` (`fix(canon): narrow canon to trim-only and bump CANON_VERSION to 4 (#296)`, one commit past upstream v2.19.2, unreleased upstream) and `pi-better-edit@a14fbc7` (upstream ADR-0013, released v2.17.0 — below v2.19.2, so this one is a back-port). This is a **targeted port outside the absorbed cursor**: the cursor stays `0b1934ccd39dbabcb97ea9957e84b08d730391e7`, and nothing in `0b1934c..050d142` is claimed by this lane.

| Ticket | PR  | Upstream referent                                                                              | Verdict           |
| ------ | --- | ---------------------------------------------------------------------------------------------- | ----------------- |
| #137   | —   | `6675a47` — canon trim-only over the frozen 28-code-point class; `CANON_VERSION` 2 → 4         | PORTED (ADR-0040) |
| #138   | —   | `a14fbc7` — anchors derive from raw bytes; canon becomes alignment-only; `ANCHOR_GENERATION` 2 | PORTED (ADR-0041) |

### T1 (#137) — canon v4 at the downstream seam

Downstream `canon` stripped every ASCII whitespace run (`CANON_RE = /[ \t\r\n]+/g`, `CANON_VERSION = 2`), so `"a b"` and `"ab"` folded to one digest; issue #135 proved the data-loss path (stale anchor accepted, external literal rewrite overwritten, success reported). The port keeps the mechanism, not the diff: `src/hashline/hash-assign.ts` gains the frozen 28-code-point class with edge-anchored `CANON_LEAD_RE`/`CANON_TRAIL_RE`, `canon` is trim-only, and `CANON_VERSION = 4`. Snapshot keys are already version-prefixed (`src/snapshot-store/index.ts` `cacheKey`, `src/snapshot-store/lineage-store.ts` `snapshotHashFor`), so pre-v4 rows are inert cache misses — no schema migration, no store change. `served-evidence.ts`, `session-view.ts` and `lineage-store.ts` consume `canon` unchanged.

The class widening (v2 ASCII-only → the frozen 28 code points at edges) is part of the mechanism; interior positions stay significant for every code point. The deliberate narrowing is pinned: an interior operator reformat (`foo( a, b )` vs `foo(a,b)`) now rejects.

Tests: `test/core/canon-v4-disposition.test.ts` (41 rows: edge variants fold for the 28 class members, middle position significant for every row), `test/integration/intra-literal-whitespace-135.test.ts` (reject + bytes preserved, re-indent applies, trailing strip applies, interior reformat rejects), and the rewritten strict-contract case in `test/core/hashline.hash.test.ts`. The disposition port adapted one block at T1: downstream anchors were canon-derived then, while upstream `6675a47`'s anchor surface re-derives from raw bytes, so an edge-folded probe kept the base anchor and the test said so in an ADAPTATION comment — §T2 below supersedes that block: anchors now hash the raw line, so it asserts the anchor moves for a folded edge probe.

Docs: `docs/adr/0040-canon-v4-trim-only.md` (amends ADR-0002; the class source is upstream ADR-0002's canon v3 class), README/GLOSSARY wording corrected to "edge whitespace is free; interior whitespace is significant".

### T2 (#138) — raw-byte anchor identity at the downstream seam

Upstream ADR-0013 splits the one digest that answered two questions: identity ("is this the same line?") and alignment ("did it survive a reformat?"). Downstream ported the identity half and kept its own pairing half — the deliberate divergence. `lineHashesPure` and `mapStableHashes`' fresh allocation seed on `xxh32(line) >>> 14 % HASH_SPACE` over the line's RAW materialized bytes (the load path already strips the BOM and normalizes CRLF/CR to LF, so "raw" is byte-for-byte what the model sees); the survivor index inside `mapStableHashes` stays canon-keyed, so a re-indent still lets an untouched line inherit its anchor and the lease survives edge-whitespace churn. `canon`/`canonDigest` are unchanged and now carry alignment/verification only. This closes the canon-equal sibling case (a shared derivation base handed the 2nd/3rd line probe spellings — measured `7rq`/`8sr`/`9ts` for `['const a = 1;', '\tconst a = 1;', '   const a = 1;  ']` in one file) and the upstream #233 symptom (a canon-unchanged edit served a probe spelling, so the diff row disagreed with `lineHashes(onDisk, path)`).

Two axes, one key shape. `ANCHOR_GENERATION = 2` is introduced in `src/hashline/hash-assign.ts` at generation 2 for parity with upstream (downstream had no axis), covering the `(path, content)` seeding, the width/space and the probe stride. Cache keys carry both axes, `${CANON_VERSION}:${ANCHOR_GENERATION}:${checksum}` (`cacheKey` in `src/snapshot-store/index.ts`, `snapshotHashFor` in `src/snapshot-store/lineage-store.ts`), and `isCurrentGenerationSnapshotHash` splits on `:` and compares both components, so the retired two-part `<canon>:<checksum>` shape is refused rather than blessed by a prefix test. A canon-only change stays a plain cache miss; a generation change invalidates anchor-bearing state.

Invalidation, no schema migration. The undo gate (`getUndo` in `src/undo-edit.ts`) refuses a pair whose v7 pin is foreign-generation and deletes it — pre-change anchors are never replayed. The open-time sweep (`sweepForeignAnchorGeneration` in `src/hash-store.ts`, `meta` key `anchor_generation` = `${CANON_VERSION}:${ANCHOR_GENERATION}`) deletes foreign-prefix `snapshots`, `file_snapshots`, orphan `line_lineage`, foreign `served_leases`, foreign `undo`+`file_undo` pairs, and clears `served` wholesale (it holds anchors but no key, and a per-row marker would need a migration); one `BEGIN IMMEDIATE`, idempotent under the stamp. This narrows ADR-0017's "an upgrade must never destroy snapshot/undo rows" to schema-only reasons.

Two bridge sites keep the edge-whitespace tolerance the raw-byte identity would otherwise lose: `applyEdit` resolves a `not_found` anchor through the lease when the recorded canon still matches (single serve, non-retired, rebased line; ambiguous/retired/missing/out-of-range decline — `leaseAnchorLineResolver` in `src/hashline/anchor-pipeline.ts`), and `verifyServedRange` compares the recorded canon when the served anchor differs at an unchanged position (a canon change still rejects; a missing canon keeps strict anchor equality). Identity is not widened.

Tests: `test/core/anchor-raw-identity.test.ts` (both canon-equal trios: solo spelling equals in-file spelling; `ANCHOR_GENERATION === 2`), `test/integration/anchor-identity-tool-seam.test.ts` (diff row and re-read equal `lineHashes(onDisk, path)`; re-indent applies through the pre-rewrite lease; a merged signature line still rejects `E_BATCH_ABORT` / `[E_STALE_ANCHOR]`), `test/core/undo-generation-gate.test.ts` (predicate, undo-gate deletion, sweep reclaim + idempotence).

Adapted pins: `test/core/hashline.hash.test.ts` (anchor block), `test/core/canon-v4-disposition.test.ts` (its anchor block — the T1 ADAPTATION note above about downstream anchors being canon-derived is superseded here), `test/core/canon-scope.test.ts` (base index), `test/core/lineage-store.test.ts` and `test/core/hash-store.test.ts` key strings, and three hash-store upgrade tests that now pin the reclaim instead of a stale-row survival. Docs: `docs/adr/0041-anchor-identity-from-raw-bytes.md`, with amendments on ADR-0002 (derivation half) and ADR-0017 (schema-only boundary), plus README/GLOSSARY truth.

Cursor UNCHANGED (`0b1934c`); `a14fbc7` is a targeted port outside the absorbed range.

## Targeted port 2026-11-26 — lane `cgate` (comment gate, #232–#235)

**Basis:** `pi-better-edit@51cb819` (`feat(comment-gate): hold tests and tooling to the comment grammar`, PR #280). This is a **targeted port outside the absorbed cursor**: the cursor stays `0b1934ccd39dbabcb97ea9957e84b08d730391e7`, and nothing in `0b1934c..f0c10d5` is claimed by this lane.

| Ticket    | PR  | Subject                                                                               | Downstream commits                             |
| --------- | --- | ------------------------------------------------------------------------------------- | ---------------------------------------------- |
| #232 (T1) | —   | arm the shared predicate, oxlint rule, Babel baseline generator and arch parity suite | `ba91f4bb`, `baff9a39`, `67f6ac8c`, `f3bde8d6` |
| #233 (T2) | —   | drain `src/` to zero                                                                  | `fbca066b`, `33b6c12c`                         |
| #234 (T3) | —   | drain `test/` to zero; baseline empty, ceiling 0                                      | `1326dcae`, `36b685b9`                         |
| #235 (T4) | —   | lock the ceiling, finish the governance record                                        | this section                                   |

**What ports.** The settled grammar (`SAFETY:`, `TODO(#<digits>):`, `HACK:`, `Ref: docs/<path>` / `Ref: http(s)://<link>`, strict Gherkin, module-scope `/** */` at most 12 lines, a `SAFETY:` guard within two non-blank lines of a cast, `#!` as an interpreter directive), one shared predicate for both parsers, the second-parser baseline generator, the literal ceiling in the arch suite, and the parser-parity corpus. `WHY:`, `Invariant:`, `See ADR-` and `via https://` are prose everywhere, including inside a docblock.

**Downstream deviations.** `benchmark/**` is ignored by `.oxlintrc.json` and excluded from the scan scope (measurement harness, not shipped code). `pi-lens-ignore` is not an accepted directive prefix (no pi-lens bridge here). The migration starts with an empty baseline instead of upstream's 4,213-entry ledger, because both scopes drain in the same lane. `docs/agents/verification-standards.md` does not exist downstream; the grammar lives in `docs/agents/comment-grammar.md`, and the decision in [ADR-0056](../docs/adr/0056-comment-gate-ratchet.md).

**Drain disposition.** Deleted rationale is recoverable from the pre-drain baseline in git (`git show f3bde8d6:test/arch/comment-gate-baseline.json`). Guard inventories are preserved in `docs/agents/arch-guard-inventory.md`, and the scanner header keeps a 12-line pointer with the phrases its C20 cell pins. Two test SQL fixtures replaced table-name interpolation with static statements; unused imports/bindings that the touched files exposed were cleaned so the lens no-unused-vars gate stays clean. No assertion, threshold or tool wire contract changed: 2,396 tests pass before and after.

Cursor UNCHANGED (`0b1934c`).

## Targeted fix 2026-12-04 — `edit` prompt redundancy trim

**Basis:** operator review of the shipped `edit` prompt after E4. Two statements were redundant: the `[USER]` audience was described as "human-only" (the audience split already reads as informational for a model that has the `[TO MODEL]` line, and the #55 hardening pin only needs the token named), and the echoed-rows bullet repeated what the refusal text itself says — the `E_STALE_RANGE`/`E_UNSERVED_RANGE` row echo is described in the refusal the model is reading at that moment, and the "rows are recorded as served, so retry" instruction travels with it.

**What changed.** `EDIT_DESCRIPTION` drops "`[USER]` is human-only" and keeps the token as informational; the `[TO MODEL]` bullet is unchanged apart from that clause; the `E_STALE_ANCHOR` / echoed-rows bullet is deleted (13 bullets, was 14). A `replace_with` refusal no longer restates the item shape the description already shows, which keeps the description under its 800-character pin (786).

**Seed ledger.** v1.8.0 body: hash `44cea6e334bb32454b0cc0d0559c21dc48a5555329f3978dad2acf66bd336526` (regenerated in place by #275 from `86132db6…` after the retired payload spellings left the live body) with fixture `test/fixtures/guidance-seeds/v1.8.0/edit.md`; `test/guidance-prompt-parity.test.ts` checks the live body against v1.8.0 and the retired v1.7.0 body `6c78bfa1…` as `refresh`. ADR-0052 §6 counts are 25 identities / 25 fixtures / 17 `edit.md` versions after the #288 merge — the added identity is `e580f4a6…` with fixture `test/fixtures/guidance-seeds/v0.2.1/edit.md`, the one body `0.2.1` through `0.3.0` all seed.

**Divergence.** D-34 (the E4 text-rule row) carries the trim: the rule is unchanged, only the framing above it.

Cursor UNCHANGED (`0b1934c`).

## Targeted port 2026-11-28 — lane `anchor4` (4-char file-scoped anchors, #240–#243)

**Basis:** `pi-better-edit@e23af4a0` (`feat(hashline): adopt 4-char anchors for tokenizer-stable references`, 2026-10-04) and `pi-better-edit@f58a7483` (`feat(hashline): adopt 4-char anchors and path-scoped derivation (#49)`, 2026-10-05). This is a **targeted port outside the absorbed cursor**: the cursor stays `0b1934ccd39dbabcb97ea9957e84b08d730391e7`, and no range beyond the four tickets below is claimed.

| Ticket    | PR  | Subject                                                                     | Downstream commits |
| --------- | --- | --------------------------------------------------------------------------- | ------------------ |
| #240 (T1) | —   | anchor core: width 4, digit reservation, file-scoped seed, generation 3     | `943f2468`         |
| #241 (T2) | —   | caps split and vocabulary: the 4-character contract in every shipped string | `f34bf0d9`         |
| #242 (T3) | —   | arch and tool-seam tests: seeded oracle, width owner, digit reservation     | `d8296b21`         |
| #243 (T4) | —   | decision record and documentation reconciliation                            | this section       |

**What ports.** One 4-char base62 spelling space (`HASH_SPACE = 62⁴ = 14,776,336`) with the 10,000 all-digit spellings reserved in one bitset that every allocation path starts from, so `MAX_HASH_LINES = USABLE_HASH_SPACE = 14,766,336`; the file-scoped seed `xxh32(canonicalAbsolutePath)` threaded through `lineBaseIndex(line, seed)` and the single persistence seam `fileAnchorSeed`; `ANCHOR_GENERATION` 2 → 3, so the epoch key renders `4:3:<checksum>` and the open-time `sweepForeignAnchorGeneration` reclaims every foreign-prefix row while `HASH_STORE_VERSION` stays 9; the two caps held apart (`SERVED_MAX_LINES = 200,000` is read and edit admission, `MAX_HASH_LINES` is allocation, and `E_LARGE_FILE` states `limitKind: "lines"` or `"hash-space"`); one test oracle over the canonical absolute path; and the diagnosis split — a cross-file paste is `E_STALE_ANCHOR`, while `E_FOREIGN_ANCHOR` needs the anchor to resolve in the target yet be leased elsewhere.

**Downstream deviations.** The seed is `xxh32(canonicalAbsolutePath)` where upstream seeds bare `resolve(path)`, so a symlink and its target share anchors and either path names the same line; `ANCHOR_GENERATION` is 3 where upstream is still 2, because a number whose seed and width both moved must not be read as upstream's own; the digit reservation is one shared bitset (`DIGIT_RESERVED_BITS`) every allocation path starts from (`newOccupancy`); content-only derivation survives only as the documented pathless fallback in `lineBaseIndex`, and a 3-char token has no acceptance path.

**Tests.** `test/arch/anchor-width-owner.test.ts` (one width owner, `package.json` the single whitelisted literal), `test/arch/anchor-digit-reservation.test.ts` (the reserved set is exactly the digit spellings; one occupancy initializer), `test/arch/anchor-oracle-discipline.test.ts` (`test/support/anchors.ts` derives from the canonical absolute path, content-only calls declared), `test/core/anchor-generation3.test.ts`, `anchor-geometry.test.ts`, `anchor-seeding.test.ts`, `anchor-reservation.test.ts`, `anchor-space-core.test.ts`, `anchor-cache-bound.test.ts`, `anchor-raw-identity.test.ts`, and `test/integration/anchor-seeded-seam.test.ts` with `anchor-cross-file.test.ts` (rename and cross-file refusals).

Cursor UNCHANGED (`0b1934c`).

## Targeted port 2026-12-01 — lane `undo155` (session-scoped undo, #254–#258)

**Basis:** `pi-better-edit@b676aa7` (PR #370, commits `2014682..01933bd`) on downstream base `89cd132d`. This is a **targeted port outside the absorbed cursor**: the cursor stays `0b1934ccd39dbabcb97ea9957e84b08d730391e7`.

| Ticket    | Subject                                                               | Downstream commits |
| --------- | --------------------------------------------------------------------- | ------------------ |
| #254 (T1) | nullable `session_id` column                                          | `9a804777`         |
| #255 (T2) | composite `(session_id, path)` key + atomic rebuild to v10            | `739183df`         |
| #256 (T3) | a stale refusal keeps the entry and states the byte fact, cause-blind | `48aa8c1f`         |
| #257 (T4) | undo TTL acceptance pins                                              | `a38b3a9e`         |
| #258 (T5) | ADR-0060, guidance truth, README/docs/AGENTS reconciliation           | this section       |

**Downstream deviations.** No cut transaction and no write hook, so there is no write-time clear — the stale gate refuses and keeps. `migrated_from`/`migrated_from_bom` ride the rebuild copy, and legacy `(NULL, path)` rows survive unowned and are never adopted. Undo expiry keeps the documented `undo_ttl_s` knob (default 604800 s = 7d, `-1` = forever) instead of upstream's unconditional `SERVED_TTL_MS` delete.

**Gate.** `pnpm run typecheck && pnpm test && pnpm run build` all exit 0.

Cursor UNCHANGED (`0b1934c`).

## Targeted port 2026-12-03 — lane `eprom` (E1 #261): flat edit item contract + `at` placement

**Basis:** spec #260 E1 (`Rianico/dsh-better-edit#261`), adopting upstream `pi-better-edit`'s flat item contract (`src/payload-contract.ts`, `EDIT_DESCRIPTION`; audit `pi-better-edit#371`). This is a **targeted port outside the absorbed cursor**: the cursor stays `0b1934ccd39dbabcb97ea9957e84b08d730391e7`.

| Ticket    | Subject                                                                 | Downstream commits |
| --------- | ----------------------------------------------------------------------- | ------------------ |
| #261 (T1) | wire contract: canonical `text`, optional `at`, `replace_with` refused  | this lane          |
| #261 (T2) | tool seam: declared schema plus pass-through `at`                       | this lane          |
| #261 (T3) | engine placement: zero-width splice, `E_BAD_PAYLOAD` multi-line refusal | this lane          |
| #261 (T4) | prompts, seeded `edit.md`, retired body in the seed ledger              | this lane          |
| #261 (T5) | suite re-pin plus placement and prompt-parity coverage                  | this lane          |
| #261 (T6) | docs: CHANGELOG, divergence §3.2, ADR-0003 amendment, this record       | this section       |

**What ports.** The wire item is `{ anchor_from, anchor_to, text[, at] }`; `at` is `"in-place"` (default) or a zero-width `"before"`/`"after"` splice against a single-line target; the legacy tuple's third position and the `remove_from`/`remove_to`/`replacement_text` keys fold to `text`; a named `replace_with` item is refused with the admitted shape (`E_BAD_PAYLOAD`, `EDIT_PAYLOAD_SHAPE`).

**Downstream deviations.** The engine keeps `replace_with` internally (`HEdit`/`HTEdit`/`PreparedItem`); only wire and admission vocabulary moved. Empty-text placement rides the existing noop warning text (`edits[i] (file) was a noop…`) — no `W_NOOP_INSERT` here. The live tool refuses `replace_with` at the dsh value-schema gate (`INVALID_ARGS`) before the contract shape line; direct contract callers (`prepareEditArguments`/`assertEditRequest`) see `E_BAD_PAYLOAD`. No store migration: `HASH_STORE_VERSION` stays 10.

**Gate.** `pnpm run typecheck && pnpm test && pnpm run build` exit 0 (248 files / 2589 tests). Prompt parity pins green; the retired v1.4.0 body (`79df738…`) classifies `refresh`.

Cursor UNCHANGED (`0b1934c`).

## Targeted port 2026-12-03 — lane `econtract` (E2 #262): same-file `text_ref` copy

**Basis:** spec #260 E2 (`Rianico/dsh-better-edit#262`), adopting upstream `pi-better-edit`'s `text_ref` span payload (`src/payload-contract.ts`, `collapseSpanToText`; audit `pi-better-edit#371`) against the edit's own file only. This is a **targeted port outside the absorbed cursor**: the cursor stays `0b1934ccd39dbabcb97ea9957e84b08d730391e7`.

| Ticket    | Subject                                                               | Downstream commits |
| --------- | --------------------------------------------------------------------- | ------------------ |
| #262 (T1) | wire contract: `text` xor `text_ref`, `file?` = own file, cut refused | this lane          |
| #262 (T2) | engine: probe-verified same-file copy, byte-exact collapse            | this lane          |
| #262 (T3) | prompts, seed ledger + `v1.5.0/edit.md` fixture, parity re-pin        | this lane          |
| #262 (T4) | suite: `text_ref` admission and copy/refusal coverage                 | this lane          |
| #262 (T5) | docs: CHANGELOG, divergence §10, ADR-0003 amendment, this record      | this section       |

**What ports.** The wire item is `{ anchor_from, anchor_to, text }` xor `{ anchor_from, anchor_to, text_ref[, at] }`; `text_ref` is `{ anchor_from, anchor_to, file?, mode }` with `mode: "copy" | "cut"`. A same-file `"copy"` (omitted `file`) resolves through the target-range verification and lands byte-exact (`collapseSpanToText`, the `parseText` inverse); a foreign `file` or any `"cut"` refuses `E_BAD_PAYLOAD` with the documented refused arm before any write. `EDIT_PAYLOAD_SHAPE` names `text|text_ref`.

**Downstream deviations.** No cut transaction and no cross-file copy — the foreign/cut refusal carries the E3 pointer instead of a recovery path. The probe reuses the in-turn `applyEdit` verification (mutation discarded), so a stale reference refuses exactly like a stale target with rows recorded as served. `HASH_STORE_VERSION` stays 10; the engine keeps `replace_with` internally.

**Gate.** `npx vitest run test/guidance-prompt-parity.test.ts test/guidance-seed-history.test.ts` exit 0; `python3 scripts/changelog-gate.py ticket` and `ledger` exit 0. Full `pnpm run verify` left to the code lane (records-only task).

Cursor UNCHANGED (`0b1934c`).

**Fixture tags (provisional).** `v2.0.0/edit.md` pins the E1 body and `v1.5.0/edit.md` pins the E2 body; both tags are provisional while `## [Unreleased]` is unpromoted (semantic-release assigns the real version at promotion). Do not rename: fixtures are immutable and hash-pinned by `test/guidance-seed-history.test.ts`.

## Targeted port 2026-12-03 — lane `econtract` (E3 #263): foreign `text_ref` cut as one ordered-commit transaction

**Basis:** spec #260 E3 (`Rianico/dsh-better-edit#263`), porting-and-adapting upstream `pi-better-edit`'s correlated multi-file cut transaction (archived ADR-0028; `cut_intent`, `src/cut-repair.ts`) onto the downstream store and session-scoped undo. This is a **targeted port outside the absorbed cursor**: the cursor stays `0b1934ccd39dbabcb97ea9957e84b08d730391e7`.

| Ticket         | Subject                                                                                                   | Downstream commits |
| -------------- | --------------------------------------------------------------------------------------------------------- | ------------------ |
| #263           | foreign `text_ref` copy/cut: ordered commit, durable intent, live-apply repair, correlated undo (v10→v11) | `9f9521e5`         |
| #263 (records) | docs: CHANGELOG, divergence §10 (D-13/D-17/D-31/D-32), ADR-0061, this record                              | this section       |

**What ports.** The wire admits a `text_ref` naming another served file and any `"cut"` (E2's refused arm is deleted for these shapes); the cut commits target-first (insert renamed before the source retires) under one shared `transaction_id`, with a durable `cut_intent(txn_id, target_path, direction, created_at)` row that repairs on the next live apply — previews skip repair and show the target-side insert only. Undo of a cut member is correlated across the transaction (`E_UNDO_TRANSACTION_OPEN` while the pair is open, `E_UNDO_REVERT_FAILED` on a defeated revert). Acceptance plus `error.code` refusal coverage (unserved/unknown source, stale source/target, cross-session anchors); README rows reconciled to the repair wording.
**What ports.** The wire admits a `text_ref` naming another served file and any `"cut"` (E2's refused arm is deleted for these shapes); the cut commits target-first (insert renamed before the source retires) under one shared `transaction_id`, with a durable `cut_intent(txn_id, target_path, direction, created_at)` row that repairs on the next live apply — previews skip repair entirely, a preview writes nothing and both members appear in the preview diff. Undo of a cut member is correlated across the transaction (`E_UNDO_TRANSACTION_OPEN` while the pair is open, `E_UNDO_REVERT_FAILED` on a defeated revert). Acceptance plus `error.code` refusal coverage (unserved/unknown source, stale source/target, cross-session anchors); README rows reconciled to the repair wording.
**Downstream deviations.** No `raw_pre` column — the PRE candidate is the canonical serialization (`bom` + ending + content) at each member's own effective ending (ADR-0047); upstream's `raw_pre` byte capture and lossy-text admission guard are not ported. Store v10 → v11 in one forward copy. Undo stays session-scoped (ADR-0060): the correlation rides the session's own `file_undo` rows, and a single-file undo of a member refuses instead of splitting the pair.

**Seed ledger.** v1.6.0 tag: the E3 guidance update added hash `e5f802e7f1dcb6863237a848814d2940ab167f0e6906a57a50684e93ceb5dc75` to `EDIT_HISTORY` with fixture `test/fixtures/guidance-seeds/v1.6.0/edit.md`; parity re-pinned (`test/guidance-prompt-parity.test.ts` checks the live body against v1.6.0 and the retired body against v1.5.0). E3 touched docs plus guidance, prompts, and seed files.

**Gate.** `python3 scripts/changelog-gate.py ticket` exit 0; `ledger` exit 1 (deferred stamp — the new entry is deliberately unstamped in-lane, `pr-land` stamps `(#PR)`; never force green). Full `pnpm run verify` left to the code lane (records-only task).

Cursor UNCHANGED (`0b1934c`).

## Targeted port 2026-12-03 — lane `econtract` (E4 #264): bare-token guard + text-rule parity

**Basis:** spec #260 E4 (`Rianico/dsh-better-edit#264`), closing #182: the code tier ports the upstream warning-tier family (`findNeverServedAnchorShapes`/`buildNeverServedEditHint`/`ANCHOR_PREFIX_REMEDY`/`W_NEVER_SERVED_SHAPE`) adapted to the bare-token shape as `W_SERVED_BARE_TOKEN`, and prompt parity ports upstream's `text` content rule (`src/payload-contract.ts`, `be8d8cf`/PR #372, adapted to downstream producers). This is a **targeted port outside the absorbed cursor**: the cursor stays `0b1934ccd39dbabcb97ea9957e84b08d730391e7`.

| Ticket    | Subject                                                                                                       | Downstream commits |
| --------- | ------------------------------------------------------------------------------------------------------------- | ------------------ |
| #264 (T1) | code tier: bare-anchor-token warning sibling (`W_SERVED_BARE_TOKEN`, applied-only, one counted hint per call) | this lane          |
| #264 (T2) | prompts, seed ledger + `v1.7.0/edit.md` fixture, parity re-pin                                                | this lane          |
| #264 (T3) | suite: bare-token regression + literal-escape coverage                                                        | this lane          |
| #264 (T4) | docs: CHANGELOG, divergence §10 (D-33/D-34), this record                                                      | this section       |

**What ports.** A submitted `text` line that exactly (after one optional diff marker) replays a served anchor warns instead of applying silently: evidence-gated on served (served-ness is the whole signal — shape alone never reports), `MODEL`-routed, never blocks and never rewrites, one counted hint per call (`bareServedCount` travels as data from `applyEdit` to the batch aggregator, mirroring `neverServedCount`); no suppression of the echo/prefix tiers, and the `literal` escape still writes through. On the prompt side the E1-ported text rule is completed with its adapted served-echo refusal sentence (a replacement line that begins with the `HASH│` anchor served for its line is refused with `E_SUSPICIOUS_TEXT`); E3's guidance (foreign copy/cut, correlation, per-file atomicity) survives intact, producers stay `read`, `write`, or a diff (no bash view), and the `W_SERVED_BARE_TOKEN` hint text stays consistent with the guidance (exact echo at its served line refuses; other served-anchor shapes warn).

**Downstream deviations.** No blocking guard for repeated content: a repeated line is indistinguishable from an intentional duplicate and upstream `pi-better-edit` ADR-0004 §1 (Pure Edit Invariant — `GLOSSARY.md` "pure edit invariant") keeps the edit pure, so the prompt is the lever. The repeated-content repro is caught by guidance only — prose-level by design per that invariant — and #182 closes on that basis.

**ADR.** No amendment: the new tier adds a disjoint sibling predicate and changes no documented shape predicate (ADR-0022 §FU-5 documents the two existing tiers; ADR-0014's audience rule already covers a `MODEL` warning carrying a remedy).

**Seed ledger.** v1.7.0 body: the E4 guidance update added the hash to `EDIT_HISTORY` with fixture `test/fixtures/guidance-seeds/v1.7.0/edit.md`; main also added the unreleased v1.8.0 body. The branch briefly regenerated the v1.7.0 hash in place under #275, but the main sync reverted that fixture, so v1.7.0 keeps `6c78bfa1…` as main recorded it and the regenerated-in-place identity is v1.8.0 instead (ADR-0052 §(d)). Parity re-pinned (`test/guidance-prompt-parity.test.ts` checks the live body against v1.8.0, the new refusal sentence, and the retired v1.7.0 body `6c78bfa1…` as `refresh`).

**Gate.** `npx vitest run test/guidance-prompt-parity.test.ts test/guidance-seed-history.test.ts` exit 0; `pnpm run typecheck && pnpm test && pnpm run build` exit 0; `python3 scripts/changelog-gate.py ticket` exit 0, `ledger` exit 1 (deferred stamp — the new entry is deliberately unstamped in-lane, `pr-land` stamps `(#PR)`; never force green).

Cursor UNCHANGED (`0b1934c`).

## Targeted port 2026-12-08 — lane `read-paging` (spec #318): read payload `mode` + anchor windows

**Basis:** `pi-better-edit@13b8496` (`docs/.archive_adrs/0041-read-payload-flat-file-target-with-windows-and-top-level-mode.md`,
`src/file-content/admission.ts` — `admitWindow`, `resolveAnchorWindow`, `planWindows`,
`anchorWarning`, `DEFAULT_WINDOW_LIMIT`, `DEFAULT_ANCHOR_RADIUS`, `WINDOWS_ARRAY_CONTRACT`;
`src/file-content/preview.ts` — `fmtReadPreview`, `emptyFilePreview`, `fmtRows`). This is a
**targeted port outside the absorbed cursor**: the cursor stays
`0b1934ccd39dbabcb97ea9957e84b08d730391e7`, and no range is claimed.

| Ticket    | Subject                                                                                                                        | Downstream commits |
| --------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------ |
| #320 (T1) | anchor-centred `around_anchor` windows end to end (admission, lease resolution, merge-after-resolution, leading warning block) | this lane          |
| #321 (T2) | `mode: "served" \| "verbatim"` end to end (hashless render, serve/drift gate, card from `shown`)                               | this lane          |
| #322 (T3) | docs ledger: ADR-0064, ADR-0029 amendment, divergence D-11/D-18/D-24/D-36, this record, READMEs, CHANGELOG                     | this section       |

**What ports.** Upstream's render `mode` and anchor-centred windows, adapted to this host's flat
`path` target and kept additions: top-level `offset`/`limit` paging, `encoding`, and ADR-0029's
union merge (which now runs after anchor resolution). `verbatim` is hashless end to end — no
allocator call, `served: []`, no retirement persistence, no drift clear — while `FileView.fullRead`
stays mode-free and `read-and-serve` owns the `!verbatim` serve/drift gate. Anchor windows resolve
through the shared read-only lease source (`src/lease-source.ts`, moved out of the private
mutation engine) and warn once in request order when they miss, never failing the call. Window
defaults are upstream's (limit 50, radius 10) and the sixteen-window cap counts both kinds; the
item union is an exact two-branch `oneOf` (host hardening over upstream's all-optional offset
branch). The read card is built from the `shown` rows the page rendered, so served-mode rows stay
byte-identical.

**Declined.** `outline` mode and the read-expansion AST `SpanProvider` seam (divergence D-18),
the selection-range note, bash views and page chrome (all upstream-only); cross-file `files[]`
(removed upstream in ADR-0041); any `encoding`/codec change; a resolution-time lease-expiry
predicate (not on this tree — read reuses the edit gate).

**ADR.** New [ADR-0064](adr/0064-read-payload-mode-and-anchor-windows.md) records D1–D10
and the module seam; [ADR-0029](adr/0029-windowed-read-projection.md) is amended for
merge-after-resolution and warning placement.

**Gate.** `pnpm run verify && pnpm run build` exit 0 at each ticket boundary; T3 is docs-only and
checks `python3 scripts/changelog-gate.py ticket` exit 0 (the ledger entry stays unattributed
in-lane; `pr-land` stamps `(#PR)`). No `.lane/` change, no commit in-lane.

Cursor UNCHANGED (`0b1934c`).

## Targeted port 2026-12-13 — lane `codepoints` (spec #355): invisible-codepoint disclosure on the edit path

**Basis:** `pi-better-edit@abc732f5` (PR #234) — upstream ADR-0009 (the edit-path decision), upstream ADR-0010 (the canon stays a pure function of one line; already true here under ADR-0040), upstream ADR-0011 (the read-side bidi rejection, adopted by reference). This is a **targeted port outside the absorbed cursor**: the cursor stays `0b1934ccd39dbabcb97ea9957e84b08d730391e7`, and no range beyond the four tickets below is claimed.

| Ticket    | Subject                                                                                        | Downstream commits |
| --------- | ---------------------------------------------------------------------------------------------- | ------------------ |
| #356 (T1) | frozen classifier (`src/invisible.ts`), pinning suite, canon coupling assertions               | `a609b4ed`         |
| #357 (T2) | caret sub-rows on both diff surfaces; `sub` row kind, fold-cap and client-clamp rules          | `cda6deed`         |
| #358 (T3) | toolview card chrome, decline-matrix row, generic-row fallback assertion                       | `ab3040f2`         |
| #359 (T4) | ADR-0067, divergence D-22 + capability + numbering rows, glossary terms, ledger pin, changelog | this record        |

**What ports.** The frozen classifier — three explicit code-point sets plus a 99-entry Unicode name table, no property escapes, no new dependency — and the row-intrinsic disclosure it backs: the single diff projection scans every removed and added row and appends one caret sub-row (`[col N: U+XXXX NAME; … removed|added]`, caret ▲ at the first hit's column, gutter form past 200 bytes) naming the 1-indexed code-point column, code point and Unicode name. Context rows are never scanned, hidden middle removals under the removed-fold cap stay silent, the edit always applies, and no new warning code appears. Batch sections, foreign-cut member sections, dry-run previews and undo diffs are covered for free by the one projection.

**Downstream deviations.** The sets are derived from the downstream canon, not copied blind: `CANON_CODE_POINTS` (`src/hashline/hash-assign.ts`, twenty-eight members, trim-only at edges) is the source, so the canon-stripped set is the canon's non-ASCII edge class minus the control overlaps (twenty-one points) and a class names set membership, never the disposition of a particular occurrence. NEL U+0085 is the only control/stripped overlap and the control class wins it; VT U+000B and FF U+000C are control-only here, and upstream's three-overlap module comment was corrected, not ported (`test/core/invisible-codepoints.test.ts`). The module is flat (`src/invisible.ts`) because this layout has no `src/file-content/` (ADR-0050). Both diff surfaces carry the sub-row — the text lines and the structured rows (`sub` marker, fold-row convention: whole-line `text`, no anchor) — and the narrowing validation and decline matrix treat it exactly like a fold row.

**Honest decline on the card.** The toolview card renders the sub-row as a muted notice line and the client clamp counts a sub-row with its row, so no clamp boundary orphans one. An older build meeting the `sub` marker declines the composed presentation and draws the generic row, which re-prints the tool's text verbatim — the disclosure survives, only the chrome is lost. `PRESENTATION_META_VERSION` stays 2 (the gate is equality-based; a bump would blank every card an earlier build persisted). The serve-side notice never existed here, so nothing was retired; upstream ADR-0009's stale Consequences sentence (a newly inserted code point is uninspected) is corrected in ADR-0067 — the shipped code annotates added rows and the port follows the code.

**Deferred load-bearing assumption (from spec #355).** A model attends to a response to its own edit more than to a trailing read footnote; the upstream benchmark could not measure tool-call count, and this host has no transcript replay gate either. If an edit-response attention measurement appears here, re-measure — that measurement decides whether the mechanism earns its keep.

**Gate.** `pnpm run verify && pnpm run build` exit 0 at each ticket boundary; the release gate gains one live-E2E walk (ADR-0067: an edit over a line carrying e.g. U+00A0, caret sub-row on the diff, muted notice line on the card). T4 is docs-only plus the ledger pin; `python3 scripts/changelog-gate.py ticket` and `ledger` exit 0, the entry stays unattributed in-lane and `pr-land` stamps `(#PR)`.

Cursor UNCHANGED (`0b1934c`).

## Targeted port 2026-12-10 — `ast-outline` (#336–#340): upstream `pi-better-edit@13b8496`

**Basis.** The pinned reference named in ADR-0065: `13b8496`, its ADRs 0012/0014/0015/0016 and
`src/read-expansion/*`. Absorbed as four landable tickets (T1 #337, T2 #338, T3 #339, T4 #340) on
`feat/ast-outline`; the market cursor stays `0b1934c` because this is a targeted port.

**Per-artifact verdicts.**

| Upstream artifact                                                                       | Verdict  | Host result                                                                                                                        |
| --------------------------------------------------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| ADR-0012 selection-range note                                                           | ADAPTED  | `src/selection-note/selection-range-note.ts`; one leading `◤` line per block instead of a page-header clause (ADR-0065 decision 1) |
| ADR-0014 point-anchored note                                                            | ADOPTED  | the clause anchors on the window's first line and the innermost span's extent                                                      |
| ADR-0015 no double-ended naming                                                         | ADOPTED  | `in`/`starts in` only; the straddle never names both ends                                                                          |
| ADR-0016 outline point anchors                                                          | ADAPTED  | one leased single-line window per declaration line; the host banner replaces per-row ticks (ADR-0065 decisions 4–5)                |
| `read-expansion/provider-contract.ts`                                                   | ADAPTED  | `src/selection-note/provider-contract.ts` (optional `outline` seam kept off the shared contract)                                   |
| `ast-provider.ts`, `ast-span.ts`, `scope-decoration.ts`, per-language decoration tables | ADAPTED  | `src/selection-note/*`; `module` stays out of the outline vocabulary                                                               |
| `grammar-manifest.ts`, `grammar-cache.ts`, `grammar-runtime.ts`                         | ADAPTED  | committed five-language pins, plugin-home cache, optional `web-tree-sitter` dynamic import                                         |
| `qualified-names.ts`, `lsp` source                                                      | DECLINED | out of scope (no LSP source in this tranche)                                                                                       |
| `bash-provider.ts`, bash view                                                           | DECLINED | D-19 stays `UPSTREAM-ONLY`                                                                                                         |
| `file-content/served-header.ts` page header                                             | DECLINED | no page header (ADR-0065)                                                                                                          |
| fold record + stale-range gate (upstream `resolve.ts` outline folds)                    | ADAPTED  | session-meta `outline_folds`, `E_STALE_RANGE` gate, store v12                                                                      |

**Gate.** `pnpm run verify && pnpm run build` exit 0 at T4 (#340); changelog ledger gate run in-lane.

Cursor UNCHANGED (`0b1934c`).

## Targeted port 2026-12-13 — `store-vacuum` (#361): upstream `pi-better-edit@80bc8d2`

**Basis.** Upstream `80bc8d2` (`perf(store): cut read/edit retention and identity costs`, PR #166)
and its ADR-0042 (`docs/adr/0042-retention-runs-only-on-fresh-snapshot-commits.md`, archived to
`docs/.archive_adrs/` by `2bd8b35`). Only the retention half of that squash is in scope: the same
commit also carries stat-identity adoption (ADR-0043), the pairing trim (ADR-0044), the hard lease
TTL with janitor GC (ADR-0045) and compaction (ADR-0046), which stay separate ports. The market
cursor stays `0b1934c` because this is a targeted port.

**Per-artifact verdicts.**

| Upstream artifact                                        | Verdict          | Host result                                                                                                                                |
| -------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| ADR-0042 retention runs only on a fresh commit           | ADAPTED          | `commitSnapshot` returns `MaterializedSnapshot { snapshotId, inserted }`; `vacuumAfterMaterialization` sweeps only on an insert (ADR-0068) |
| covering `idx_leases_file_snapshot` lease pin index      | ADOPTED          | same tuple in `ensureLineageTables`, idempotent on every open; `HASH_STORE_VERSION` 12 → 13                                                |
| `materializeSnapshot` / `materializeBatch` trigger split | ADAPTED          | one trigger: downstream has no batch materializer, `session-view` calls `commitSnapshot` per file                                          |
| ADR-0043 stat-identity adoption                          | DECLINED         | not part of #361; left to its own port against the upstream cursor                                                                         |
| ADR-0044 pairing trims the unchanged boundary            | DECLINED         | same                                                                                                                                       |
| ADR-0045 hard 7-day TTL + janitor lease GC               | DECLINED in #361 | ported by lane `janitor` (#362, #389–#392 — see below); TTL semantics unchanged by #361 itself                                             |
| ADR-0046 compaction after the maintenance sweep          | DECLINED in #361 | ported by lane `janitor` (#362, #391 — see below); no compaction owner existed at #361 time                                                |
| `scripts/bench-*.ts` / `.mjs` for retention and lease GC | DECLINED         | no benchmark harness in this repo; ADR-0068 states the mechanism without measured numbers                                                  |

**Gate.** `pnpm run verify && pnpm run build` exit 0; `python3 scripts/changelog-gate.py ledger`
run in-lane (the ledger entry stays unattributed; `pr-land` stamps `(#PR)`).

Cursor UNCHANGED (`0b1934c`).

## Targeted port 2026-12-28 — lane `janitor` (spec #362, #389–#393): store janitor lifecycle GC

**Basis:** upstream `pi-better-edit@8c2504a` (`feat(store): janitor lifecycle GC, batched maintenance, and config seam (#90) (#103)`, upstream ADR-0037), plus ADR-0045 (hard lease TTL) and ADR-0046 (post-sweep compaction) from `80bc8d2` (`perf(store): cut read/edit retention and identity costs (#166)`, declined by #361 and owned here per #362), plus `1673eb2` (`feat(store-janitor): human-readable cleanup warnings… (#200)`, the warning refinement). This is a **targeted port outside the absorbed cursor**: the cursor stays `0b1934ccd39dbabcb97ea9957e84b08d730391e7` (`0b1934c`), and nothing beyond these commits is claimed. Upstream `793250f` (session-scoped attachment) was already absorbed via #152/ADR-0057 and is not re-ported here. The remaining `80bc8d2` artifacts keep their #361 verdicts (ADR-0042 retention ported as ADR-0068; ADR-0043 stat identity and ADR-0044 pairing trim declined; `scripts/bench-*` declined, no benchmark harness here).

| Ticket | Subject                                                                                                        | Downstream commits                                                                                                                                                                                |
| ------ | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #389   | shared lease-expiry semantics and GC predicates (`src/lease-expiry.ts`)                                        | `266ce16f`                                                                                                                                                                                        |
| #390   | throttled batched store pass, deep check/heal seam, and config (`src/store-janitor.ts`, `src/store-config.ts`) | `e49f769e`                                                                                                                                                                                        |
| #391   | gated post-sweep compaction and maintenance notice (`src/store-compaction.ts`, `src/notice-channel.ts`)        | `a16ecc54`                                                                                                                                                                                        |
| #392   | lifecycle wiring: `Agent.runMaintenance()` idle pass and teardown-before-detach (`src/janitor-lifecycle.ts`)   | `92edee2c`, `b055c620` (review round 1), round-2 slot-safe heal remediation `ce6e63d2`, round-3 reopen-deadlock/passthrough/sanitizer/quarantine remediation `6d328619` (+ this ledger follow-up) |
| #393   | this record: absorption ledger, divergence register, README parity, final gate                                 | this section                                                                                                                                                                                      |

**Per-artifact verdicts.**

| Upstream artifact                                         | Verdict             | Host result                                                                                                                                                                                                                                         |
| --------------------------------------------------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `8c2504a` (#90/#103) + ADR-0037 janitor lifecycle GC      | ADAPTED-PORT        | throttled per-store pass with bounded batched deletes, persistent stamp, deep check, and config seam, re-homed on the dsh lifecycle mapping below (#390, #392)                                                                                      |
| `80bc8d2` ADR-0045 hard 7-day TTL ends lease resolution   | PORTED (#389)       | one owner (`src/lease-expiry.ts`): 7-day active cutoff, boundary equality still resolves, 1-hour retired grace; grant resolution, snapshot pin probe, store-open pruning, and GC consume the same cutoffs/predicates                                |
| `80bc8d2` ADR-0046 compaction after the maintenance sweep | ADAPTED-PORT (#391) | gated `VACUUM` after a successful GC whose deep check passes: autocommit only, free pages ≥25% of file and ≥1 MiB, short busy budget (250 ms) restored afterward, structured outcomes instead of prose                                              |
| `1673eb2` human-readable cleanup warnings (#200)          | ADAPTED (#391)      | one contained notice via the single visible channel (ADR-0067, `src/notice-channel.ts`): deleted families, compaction outcome/bytes, and heal when observable work happened; silent on a clean no-op, never dependent on a live console at teardown |
| `793250f` session-scoped attachment                       | ALREADY ABSORBED    | via #152/ADR-0057 (per-workspace store lifecycle slots); no action in this lane                                                                                                                                                                     |

**What landed.** #389 made expiry one policy with explicit SQL deletion predicates (expired-active, retired-past-grace, foreign-generation lease/snapshot, dangling lease/snapshot) and treated expired active leases as absent at resolution. #390 added the single pass entrypoint: every applicable family (the #389 families, plus `file_undo` under the existing `undo_ttl_s` knob and `served_session_meta` at the active cutoff) deletes in batches of at most `janitorBatchSize` through the busy-retry path, counts are reported per family, due-ness persists in the store `meta` map under `janitor_last_run_ms` (excluded from the identity stamp), off/throttled/in-flight/failed runs never mark, marking precedes the deep check, and an unhealthy deep check routes to the pass's rebuild seam with `rebuilt` reported — the pass never throws out of a lifecycle handler. #391 added the compaction gate and the one-notice summary. #392 wired it off the tool hot path: steady-state passes run through `Agent.runMaintenance()` from the `agent/status` idle transition (its synchronous busy throw, and a host without it, fold to no pass), and shutdown passes run inside the per-agent effect teardown under the store-lifecycle slot scope, before `detachAgent`, never opening a cold store (a cold/off/throttled shutdown takes no scope and invokes `detachAgent` synchronously, preserving the synchronous close; a due pass makes the effect cleanup return its promise, so Cordis awaits pass-then-detach before any `agent/disposed`/`session/disposed` notification can fire). Production binds the pass's rebuild seam per store path (`rebuildStoreAtPath`, run through the slot's rebuild-exclusive barrier: close the live handle, quarantine the main file plus every sidecar (`-wal`/`-shm`/`-journal`) with a per-sibling link-claimed move (atomic hard-link claim with next-suffix retry on collision, exclusive-create placeholder rename fallback where hard links are unavailable), reopen through the ordinary open path; while another owner's scope is in flight the heal refuses without touching the handle and the pass reports `rebuilt: false`) — only corruption-class deep-check failures route there; transient throws are a distinct non-heal outcome. The `danglingSnapshots` family (snapshots with lines but no lineage, unusable on adopt) is a downstream addition beyond the upstream list, kept because such rows can never be adopted or served; `runJanitorPass` also accepts an optional `compactionFloor` (minimum free bytes for `VACUUM`) forwarded to the compaction gate. Listeners are effect-owned, so an HMR reload re-arms while the persistent stamp plus in-process single-flight prevents a duplicate sweep. `HASH_STORE_VERSION` stays 13; no schema, payload, or baseline change rode this lane (pinned APIs only — no 0.4 `Fiber`/`std:timer` surface).

**Downstream deviations (host spellings, not new policy).** Lifecycle triggers map pi's `session_start`/`session_shutdown` onto dsh's boundaries: the existing open/app-start/agent-created (central directory) triggers are kept, steady-state maintenance rides `runMaintenance()` at idle, and shutdown is sequenced before detach inside effect teardown — `agent/disposed`/`session/disposed` are post-teardown notifications and are not the seam; no janitor listener subscribes to `tools/*`, `agent/pre-step`, `agent/request`, or `session/flush`. Config maps upstream's nested JSON `store.janitor*` keys onto top-level YAML (`janitor` on/off default on, `janitorIntervalMs` default 86400000, `janitorBatchSize` default 64) with per-key env overrides `DSH_BETTER_EDIT_STORE_JANITOR`, `DSH_BETTER_EDIT_STORE_JANITOR_INTERVAL_MS`, and `DSH_BETTER_EDIT_STORE_JANITOR_BATCH_SIZE`; the generated `DEFAULT_CONFIG_YAML` comments and the README config block carry the same keys/defaults. Foreign-generation predicates read the downstream snapshot-epoch prefix (ADR-0054 fence), not an upstream generation column. The upstream lineage-chunk family has no downstream table and is explicitly not applicable. Compaction runs only when the deep check passes, and the deep check runs after a completed, marked GC — both stricter than upstream's ordering, preserving its invariants (off-path, gated, busy-deferred, never thrown).

**ADR.** ADR-0057 amended in this lane (recorded in its Status, Decision, deviations, and "does not do" sections): it now records the per-store janitor absorption and the awaited pass-then-detach/`try/finally` teardown, superseding its original statements that teardown did not await detach and that the store janitor was not absorbed. The implementation preserves the load-bearing decisions of upstream ADR-0037 (lifecycle-only triggers, own persistent throttle stamp excluded from identity, bounded batched deletes, shared predicates, mark-before-deep-check), ADR-0045 (one cutoff, three readers, equality alive, separate retired grace), and ADR-0046 (25%/1 MiB gate, autocommit, restored busy budget, structured outcome); every difference above is either prescribed by the #362 lifecycle mapping itself or a host spelling decided by ADR-0057 as amended in this lane (store lifecycle, janitor absorption, awaited teardown), ADR-0067 (one visible notice channel), and ADR-0068 (retention runs only on fresh commits). ADR-0057 in its original form decided none of the janitor host differences; the amendment above is the record that does. The 250 ms busy budget is tuning inside #391's "short busy budget" (upstream's defer-on-busy semantics unchanged), not a policy deviation.

**Gate.** `pnpm run verify` and `pnpm run build` exit 0 on the final branch state; targeted janitor suites (`lease-expiry-389`, `store-janitor-390`, `janitor-config-390`, `store-janitor-391`, `janitor-lifecycle-392`) re-run green. `python3 scripts/changelog-gate.py ticket` exit 0; the janitor feature and bug-fix entries in `[Unreleased]` stay unattributed (`pr-land` stamps `(#PR)`), so `ledger` is red in-lane by design.

Cursor UNCHANGED (`0b1934c`).

## Absorption plan 2026-12-30 — recent upstream perf optimizations (pending execution, corrected after review)

**Basis:** downstream `dsh-better-edit@1.10.1` @ `55711340` (`HASH_STORE_VERSION = 13`, cursor `0b1934c`); upstream `pi-better-edit` `origin/main` @ `b66226f` (`0b1934c..origin/main` is 239 commits covering perf and non-perf work). `#471` is on `origin/main` as squash `5e278f5` (feature-branch equivalent `83a130c`). Pin every port by exact pre-`#472` commit SHA, never the moving branch/tag — `#472` adds structural refactors (splitting `hash-identity`, deepening `store-kernel`, unifying schema DDL ownership, refactoring `mutation-engine`/`undo`/`read-expansion`) that would drift paths. This is a **targeted performance port outside the absorbed cursor**: the cursor stays `0b1934c`.

### Triage table (corrected after review)

| Upstream item | Commit    | Verdict                          | Phase | Key note                                                                                                                                                              |
| ------------- | --------- | -------------------------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `#385`        | `b1c89c8` | PORT (no schema)                 | 1     | char-code anchor materialization, drop `hashCache` spelling memo in `src/hashline/hash-assign.ts`                                                                     |
| `#393`        | `1dd7655` | PORT (no schema)                 | 1     | hash-space exhaustion from occupancy count in `anchor-space.ts` + `hash-assign.ts`                                                                                    |
| `#394`        | `43f3d2d` | ABSORBED-BY `#441` (conditional) | —     | batch lineage write; re-enable as cheap Phase 1 win if `#441` slips                                                                                                   |
| `#400`        | `586c658` | ADAPT (no schema)                | 3     | grant leases only for committed diff rows; pair with `#447a` in `lineage-store.ts:grantLeases`                                                                        |
| `#411`        | `eaaa638` | PER-HUNK triage                  | 3     | only after `#441`/`#460` so duplicate work is not ported twice                                                                                                        |
| `#413`        | `adbf45c` | DEFER                            | —     | prompt-token budget, not runtime perf; needs own prompt parity audit                                                                                                  |
| `#441`        | `55e3c1c` | ADAPT (schema, rescope)          | 2     | packed lineage; must update downstream sites listed below                                                                                                             |
| `#444`        | `5e43d24` | ALREADY COVERED / DIVERGENT      | —     | model-facing diff cap covered by D-37 (`DIFF_REMOVED_CAP`); ledger note only                                                                                          |
| `#445`        | `12f9989` | ADAPT (no schema)                | 1     | defer `splitLines`/canon hashing until after adopt-existing; fail closed on fresh snapshot mismatch                                                                   |
| `#446`        | `9f55a43` | ADAPT (schema)                   | 2     | trigger-maintained committed-byte counter; prices packed `length(lineage)`                                                                                            |
| `#447`        | `e3947ab` | ADAPT, split into 3 tickets      | 1/3   | `#447a` lease-refresh horizon (`lineage-store.ts:grantLeases`), paired with `#400`; `#447b` pure `decodeTextPassCounts` and `#447c` alignment-without-copy in Phase 1 |
| `#457`        | `9b3e763` | DECLINE                          | —     | no downstream target: no `Proxy`/`guardDatabaseHandle` wrapper layer; `store-retry.ts` has no budget allocation                                                       |
| `#458`        | `fc8b55f` | ADAPT, split                     | 1/2   | `#458a` pure-JS ASCII `xxh32` in Phase 1; `#458b/c` fused digests + zero-copy lineage in Phase 2 after `#441`                                                         |
| `#460`        | `5db176a` | ADAPT (schema/with `#441`)       | 2     | LoadedSnapshotView, splice digests, sparse occupancy                                                                                                                  |
| `#463`        | `6d26c1f` | ADAPT, split                     | 1/3   | `#463b` single-sort pairing + `#463c` zero-split `genDiff` in Phase 1; `#463a` O(window) stat-hit warm read in Phase 3 after ADR-0043                                 |
| `#464`        | `c00d9c0` | ADAPT (schema)                   | 2/3   | `#464a/b` compact served mirror + migration (`outline_folds` preserved); `#464c` undo word-membership after `#441` packed anchor words (Phase 2/3)                    |
| `#465`        | `e67d26d` | ADAPT (schema)                   | 4     | CoW `lineage_chunks` + manifest + generation cache/ABA + janitor/vacuum/lease-expiry updates                                                                          |
| `#468`        | `1d4096d` | DECLINE/DEFER                    | —     | no downstream carrier (no outline chain-level headers)                                                                                                                |
| `#471`        | `5e278f5` | PORT (no schema)                 | 1     | fuse ASCII check into XXH32 lane reads; squash on `origin/main` (feature-branch equivalent `83a130c`)                                                                 |

### Blockers and resolved decisions

1. **ADR-0043 vs Phase order.** ADR-0043 (stat-identity adoption) adds `file_snapshots.stat_key` + `idx_snapshots_path_stat`, so it belongs to Phase 2's schema bump (folded into v14, no extra copy-forward). ADR-0044 (pure pairing boundary trim, no schema) is Phase 0/1. Do not split ADR-0043 from its schema change.
2. **`#441` downstream conflicts (must be handled in its ticket).**
   - `src/hash-store.ts` calls `ensureSchema` -> `ensureLineageTables` before `migrateForward`; remove/gate `line_lineage` DDL or it is recreated empty on every reopen.
   - Replace downstream-only `danglingSnapshotDeletionPredicate` (`src/lease-expiry.ts`) which queries `line_lineage`; use packed-lineage presence/validity, then chunk-aware form after Phase 4.
   - Update direct `line_lineage` users: `src/hash-store.ts:825` (`sweepForeignAnchorGeneration`), `src/snapshot-store/vacuum.ts` delete/pricing, and the three lineage tests (`lineage-store`, `lineage-raw-hash-migration`, `checksum-miss-lineage-alignment`).
   - v13 stores `canon_hash`/`raw_hash` as decimal `TEXT`; v14 migration parses into packed uint32 records (line_id u32 + canon u32 + raw u32 + 4 ASCII anchor bytes, high bit marks absent raw), failing closed on corrupt digests.
3. **`migrateForward` and schema packaging.** `migrateForward(db, storePath)` is un-stepped and runs all data steps unconditionally; every v14/v15/v16 step must be idempotent and table/column-guarded (`outline_folds` included). Under ADR-0062, use **v14 -> v15 -> v16** for separate releases; if all land in one release, collapse to one `13 -> 14` bump with guarded internal sub-steps to avoid pointless generation churn and lost rollback slots.
   - Update pinned assertions on every bump: `docs/divergence-from-upstream.md` schema row + `test/arch/ledger-links.test.ts`, `test/core/janitor-lifecycle-392.test.ts`, store migration/adoption/flap tests.
   - File **ADR-0070** (0069 is taken; historical duplicates exist) covering the schema chain, `TEXT -> uint32` digest migration, and `danglingSnapshotDeletionPredicate` replacement.
4. **`#464c` dependency.** Undo word-membership relies on `#441` packed anchor words (`anchorWordOf`, `anchorsAndAnchorWordsForSnapshotHash`); downstream `tool-undo.ts` only has one `restoredSet` today. Move out of Phase 1 to Phase 2/3.
5. **`#463a` trade-off.** Upstream notes a warm-read `+15%` instruction trade-off for per-byte UTF-8 validation and a 1 MiB `RAW_RETAIN_MAX_BYTES` ceiling; benchmark against downstream `benchmark/read-retention.mjs` and `src/file-view.ts` before accepting.
6. **`#465` downstream coupling.** Adds `lineage_chunks`, `file_snapshots.lineage_mode`, `snapshot_chunk_bytes` generation triggers; must update `src/store-janitor.ts` (`JANITOR_TABLES`, chunk reclaim), `vacuum.ts` chunk/manifest pricing, and `lease-expiry.ts` predicates.
7. **Verification harness.** Existing `benchmark/run.mjs` measures model-side tokens and `benchmark/read-retention.mjs` measures post-GC heap retention, not runtime CPU/SQLite latency. Add a macOS-runnable runtime perf script (wall time / RSS / SQLite page bytes / statement counts) and capture the `55711340` baseline before Phase 1.
8. **Cursor.** Keep the targeted-port model; cursor unchanged at `0b1934c`. Pin upstream commits by SHA; `#471` is `5e278f5` on `origin/main`.

### Phases

- **Phase 0 — unblock and record:** file ADR-0070; benchmark baseline on `55711340`; add `#445`/`#444` entries to the ledger; land ADR-0044 pairing boundary trim (`src/snapshot-store/pairing.ts`, differential corpus vs untrimmed).
- **Phase 1 — no-schema hot-path wins:** `#458a+#471` pure-JS ASCII `xxh32` with xxhash-wasm parity tests; `#385` char-code anchors + drop `hashCache`; `#393` occupancy-count exhaustion; `#445` reuse materialized lines/fail-closed fresh mismatch; `#447b` count-only decode helper; `#447c` alignment without copying prior rows; `#463b` single-sort `pairLineage`; `#463c` zero-split `genDiff` (`src/edit-diff.ts` + `tool-undo.ts` + `edit-response.ts`). Gate: `pnpm run verify && pnpm run build`, ported parity/differential tests, runtime benchmark before/after.
- **Phase 2 — storage foundation (schema v14):** `#441` packed lineage (line-table, migration from `line_lineage`, all conflict fixes above, lazy drift/identity gating adapted to SessionView/Mutation); `#458b/c` fused digests + zero-copy checked lineage; `#460` LoadedSnapshotView/splice digests/sparse occupancy; `#446` byte counter + O(1) vacuum fast path; ADR-0043 stat-key column/index + adoption; `#464c` undo word-membership. Gate: v13->v14 migration + rollback tests, packed-lineage parity, vacuum behavior unchanged. **Landed in T2 (#405)** — see the T2 record below; v15/v16 remain future separate generations.
- **Phase 3 — read/served state (schema v15):** `#447b` callers wired to count-only decode; `#463a` O(window) stat-hit warm read with fail-closed canon checks; `#400` + `#447a` sparse lease grants/refresh in `grantLeases`; `#411` per-hunk leftovers; `#464a/b` compact served mirror (`mirror_mode`, guarded idempotent migration, `outline_folds` preserved, write-before-lease ordering and invalidation repair). Gate: warm-read parity/fallback tests, mirror repair tests, benchmark trade-off accepted.
- **Phase 4 — CoW lineage (schema v16):** `#465` `lineage_chunks` + manifest + dual-seed chunk hash + generation-keyed ABA-safe cache + chunk-aware vacuum/janitor/lease-expiry predicates. Gate: chunk migration/rollback tests, dirty-chunk write measurement, janitor chunk-family tests.
- **Phase 5 — record:** update `docs/absorption-plan.md`, `docs/divergence-from-upstream.md`, ADRs, `CHANGELOG.md` `[Unreleased]`; cursor stays `0b1934c` unless a full-sync decision is made.

### T0 record 2026-12-30 (#403, prerequisites for spec #402)

- **ADR-0070** filed (`docs/adr/0070-perf-absorption-schema-chain-and-digest-migration.md`): schema chain v14 → v15 → v16 (or one guarded `13 → 14` bump), decimal-TEXT → packed uint32 fail-closed digest migration, `line_lineage` DDL gating/ordering fix, and `danglingSnapshotDeletionPredicate` replacement. `HASH_STORE_VERSION` stays 13 in T0.
- **ADR-0071** filed (`docs/adr/0071-pairing-skips-forced-unchanged-boundary.md`) and implemented in `src/snapshot-store/pairing.ts` — port of upstream `80bc8d2` ADR-0044 (upstream ADR-0044 number collides with downstream Windows-smoke ADR-0044): forced unique common prefix/suffix trim, `trim?: false` differential reference, preserved scan-budget accounting, differential corpus in `test/core/pairing-trim.test.ts`. No schema change.
- **Runtime baseline:** `benchmark/runtime.mjs` added (`pnpm run benchmark:runtime`) covering warm read, large edit, pairing, hashing, vacuum; baseline captured on `55711340` at `benchmark/baselines/55711340-darwin-arm64-node26.json` (methodology in `benchmark/README.md`).
- **Ledger notes:** `#445` (`12f9989`) is Phase 1 work onward to T1 — defer `splitLines`/canon hashing until after adopt-existing, fail closed on fresh snapshot mismatch; not implemented in T0. `#444` (`5e43d24`) is ALREADY COVERED / DIVERGENT via D-37 (`DIFF_REMOVED_CAP` in `src/edit-response.ts`) — ledger note only, no port.
- Cursor UNCHANGED (`0b1934c`); no schema bump.

### T2 record 2026-12-30 (#405, Phase 2 storage foundation — schema v14)

- **Schema:** `HASH_STORE_VERSION` 13 -> 14 landed alone; v15 (served mirror) and v16 (CoW lineage) remain future separate generations (ADR-0070 decision 1). `file_snapshots` gains `lineage BLOB` (16 bytes per line: `line_id` u32, `canon` u32, `raw` u32 with the high bit of anchor byte 0 marking an absent raw digest, and 4 anchor bytes validated against production anchor spellings) and `stat_key TEXT` + `idx_snapshots_path_stat`; `snapshot_committed_bytes` (`id = 1`) plus three `file_snapshots` triggers maintain the committed-byte total, pricing packed `length(lineage)` and falling back to `16 * max(1, line_count)` exactly as vacuum does.
- **`line_lineage` retired:** its DDL is gone from `ensureSchema` (via `ensureLineageTables`), so fresh and >=14 reopens never create the legacy table; a successful v13 -> v14 migration drops it; `danglingSnapshotDeletionPredicate` now tests `line_count > 0 AND (lineage IS NULL OR length(lineage) != line_count * 16)`.
- **Migration:** `migrateLineageToPackedColumns` (`src/snapshot-lineage.ts`) runs inside `migrateForward`'s `BEGIN IMMEDIATE` beside the stamp write — table/column-guarded, transactional, idempotent — converting canonical decimal uint32 `TEXT` digests into packed uint32. It fails closed: any malformed, out-of-range or non-canonical digest, or invalid `line_id`/`line_count`/row order/anchor aborts the whole migration and rolls back (ADR-0070 decision 2's deliberate tightening of upstream's per-snapshot quarantine), after which the open path quarantines/rebuilds the store empty. Copy-forward leaves the v13 source byte-identical.
- **Digests, views, occupancy (`#458b/c`, `#460`, `#464c`):** fused `lineDigestsU32`/`fillLineDigests` over the reused pure-JS ASCII XXH32 fast path, checked encode/bind with a zero-copy `LoadedSnapshotView` and row-bound provenance (`loadedSnapshotViewFromBlob`), packed slice/splice helpers, sparse open-addressed anchor occupancy promoted to the dense bitset near saturation, and undo displaced/revived anchor membership via packed anchor words (`anchorWordSetOf`/`anchorWordOrNull`/`undoAnchorDelta`).
- **Vacuum (`#446`):** the trigger-maintained counter drives an O(1) under-budget fast path when `protectSnapshotIds` is supplied, the pin probe is deferred until eviction is possible, and snapshot deletion no longer touches a child lineage table.
- **Stat identity (upstream ADR-0043):** `stat_key` is stamped only by authoritative reads (`readView` -> `lineHashes`/`recordServed`/`commitSnapshot`); a stat hit selects the row then re-validates per-line canons, and any mismatch or miss falls back to the content-hash path — stale anchors are never served; edit/undo materializations do not stamp.
- Tests: `test/core/store-v14-migration.test.ts`, `test/core/packed-lineage.test.ts`, `test/core/snapshot-vacuum-fast-path.test.ts`, `test/core/stat-identity-adoption.test.ts`, `test/core/undo-word-membership.test.ts`, `test/core/anchor-space-sparse.test.ts`; schema pins updated in `docs/divergence-from-upstream.md`, `test/arch/ledger-links.test.ts`, `test/core/janitor-lifecycle-392.test.ts`. Cursor UNCHANGED (`0b1934c`).

## Checkpoint history & targeted-port ledger (archived from `AGENTS.md`)

Moved out of `AGENTS.md` on 2026-12-03 so turn-0 context stays lean; `AGENTS.md` keeps the live cursor SHA (`0b1934ccd39dbabcb97ea9957e84b08d730391e7`) and links the sync procedure in `docs/agents/upstream-sync.md`, while this section preserves every prior checkpoint and targeted port verbatim.

### Cursor checkpoints (newest first)

- **2026-11-04** — cursor `0925f1a19555adbd7c1974af94d397154511451d` → `0b1934ccd39dbabcb97ea9957e84b08d730391e7` (upstream `chore(release): 2.5.0`, 19 commits) — lane `a245` dispositioned all 19 commits: eight triaged by ticket (`665a05d` #96 source-multiset undo counts, `8ad9a51`+`3e1f6dc` #97/ADR-0028 `retired` vocabulary, `a7bc3de` #98 CAND-9/CAND-3 adapted, `5dacf56`+`6b9faa6` #100 wire-shape pinned / typebox peer declined, `b0a3e30` #101 prebuilt bundle declined / manifest half pinned, `a0691f5` #102 release ledger declined), eleven dispositioned without absorption (docs, pi-lens bridges, dependency pins, merge/release commits). T4 (#99) PARKED-gated-on-D1-ruling. See §Sync 2026-11-04.
- **2026-10-29** — cursor `b92e0ec81db0bbcf38849e2cacadb0b5ccb635e5` → `0925f1a19555adbd7c1974af94d397154511451d` (upstream `v2.3.0`, 4 commits — 3 semantic + 1 release) — lane `a230` absorbed `31d67d8`, `71e0107`, `ab06895` (`e98c62d`/`8eff495`/`fbac4e6`); `0925f1a` release bump not ported.
- **2026-09-26** — cursor `00f8c34` → `b92e0ec81db0bbcf38849e2cacadb0b5ccb635e5` (`00f8c34..b92e0ec` scaffold/CI-only, no semantic absorption claimed) — FU follow-up conformance re-audit (`5fb9141..a2b211d`: FU-1..FU-8, including FU-6 overruling ADR-0023 to port `2334352` multi-window reads). See §Follow-up lane.
- **2026-09-26** — `87a17eb..00f8c34` (`v1.6.0` → `v2.2.0-1-g00f8c34`, 33 commits) — v2 absorb on `map/absorb-v2` (T1–T6b line-identity rewrite, S1–S3 scaffold/CI, T7 docs, P0-61 #62/#63, ADR-0025).
- **2026-09-05** — `7b9195851..87a17eb` (`v1.2.1` → `v1.6.0`, 64 commits) — absorbed as #45–#48 (`dd1a779`, `95c4703`, `e67f493`, `3918292`).
- **2026-08-21** — `7b9195851037623484fe2840d081dab09f9f29d1` — dense post-edit `servedRows` (0.3.x fix).
- **2026-08-20** — `6a9cefca6c6e7011f5a20f058f9e17e3375419da` → `c1f080048cc28c6b9cc5bb7ede2f3f572dc8b450` (`v1.1.4`, 54 commits) — absorbed as `v0.3.0` (ADRs 0002–0004, 0007–0008).

### Targeted ports outside cursor `0b1934c` (newest first)

- **2026-12-30 (`perf-absorb`, spec #402, T2 #405)**: schema v14 in one guarded `13 -> 14` bump — packed `file_snapshots.lineage` (16 bytes per line), `stat_key` + `idx_snapshots_path_stat`, trigger-maintained `snapshot_committed_bytes`, `line_lineage` retired (DDL out of `ensureSchema`, dropped on migration, dangling predicate reads packed presence), fail-closed `migrateLineageToPackedColumns` (`src/snapshot-lineage.ts`), fused digests / zero-copy `LoadedSnapshotView` / sparse anchor occupancy, O(1) vacuum fast path, upstream ADR-0043 stat-identity adoption, and `#464c` undo packed-word membership; v15/v16 remain future separate generations, cursor unchanged.
- **2026-12-30 (`perf-absorb`, spec #402, T0 #403)**: upstream `80bc8d2` ADR-0044 pairing boundary trim ported to `src/snapshot-store/pairing.ts` (ADR-0071), runtime benchmark baseline captured on `55711340`, and ADR-0070 schema-chain record filed; `HASH_STORE_VERSION` stays 13, cursor unchanged.
- **2026-12-28 (`janitor`, spec #362, #389–#393)**: upstream `8c2504a` (PR #90/#103, ADR-0037) + `80bc8d2` ADR-0045/0046 (declined by #361, owned here) + `1673eb2` warning refinement — shared lease expiry, throttled batched pass with deep check, gated post-sweep `VACUUM`, one maintenance notice, `Agent.runMaintenance()`/teardown lifecycle wiring, yaml+env config seam; no schema bump, cursor unchanged.
- **2026-12-13 (`store-vacuum`, #361)**: upstream `80bc8d2` (PR #166, ADR-0042) — retention runs only on fresh snapshot commits; covering lease pin index (`HASH_STORE_VERSION = 13`, ADR-0068).
- **2026-12-13 (`codepoints`, spec #355)**: upstream `abc732f5` (PR #234) — edit-path invisible-codepoint disclosure: frozen classifier derived from the trim-only canon, caret sub-rows on both diff surfaces, muted card chrome with honest decline (ADR-0067).
- **2026-12-10 (`ast-outline`, #336–#340)**: upstream `13b8496` (ADR-0065) — selection-range note, outline mode, pinned lazy grammars, and the outline fold gate (`HASH_STORE_VERSION = 12`, ADR-0065).
- **2026-12-01 (`undo155`, #254–#258)**: upstream `b676aa7` (PR #370) — session-scoped, content-versioned undo (`HASH_STORE_VERSION = 10`, ADR-0060).
- **2026-11-28 (`anchor4`, #240–#243)**: upstream `e23af4a0` + `f58a7483` (PR #49) — 4-char digit-reserved anchors seeded by `xxh32(canonicalAbsolutePath)`, `ANCHOR_GENERATION = 3` (ADR-0058).
- **2026-11-26 (`cgate`, #232–#235)**: upstream `51cb819` (PR #280) — settled comment grammar + two-parser ratchet (`benchmark/**` ignored, `pi-lens-ignore` dropped, ADR-0056).
- **2026-11-26 (`dsh152`, #152)**: upstream PR #362 — per-workspace store lifecycle slots and drain barrier (ADR-0057).
- **2026-11-26 (`dshrwb-r1`, #153/#229/#230)**: upstream `c499b3b` (PR #361) — separate intrinsic 200 KiB line cap from remaining multi-window read budget.
- **2026-11-25 (`unify-diagnosis`, #214–#219)**: upstream `958f874` (PR #349) — unified batch-rejection grammar & `throwBatchRejection` assembler (ADR-0046 amended).
- **2026-11-25 (`debt-res`, #221–#223)**: upstream `cb50d94` (PR #322, ADR-0053 unserved-interior formatter), `7e9c982` (PR #340, ADR-0054 snapshot epoch fence), `af83291` (PR #316, ADR-0055 `served_session_meta` owns live state, v8 → v9).
- **2026-11-24 (`i151`, #151)**: upstream `1ba3186` (PR #331) — pair duplicate diff lines by anchor identity (ADR-0048).
- **2026-11-24 (`e147`, #168–#172)**: upstream `aa10e61` (PR #318) — effective EOL ladder, mixed-EOL read notice, and normalized undo (ADR-0047).
- **2026-11-24 (`strict144`, #144)**: upstream `feeef35` (PR #309) — dual-mode `spanMode: hint | strict` verification & disclosure (ADR-0045).
- **2026-11-23 (`i143`, #162)**: upstream `edc82c1` (PR #300) — neutral oversized-line read notice.
- **2026-11-22 (`i140`/`i150`/`i142`/`i146`)**: upstream `5412d3f` (#150/ADR-0042), `47a04f7` (#142/ADR-0043), `9937e18` (#140), and focused `windows-smoke` CI job (#146/ADR-0044; upstream removal of Windows CI refused).
- **2026-11-21 (`i135`, #137–#138)**: upstream `6675a47` (canon v4 trim-only, ADR-0040) and `a14fbc7` (raw-byte anchor identity, ADR-0041).
