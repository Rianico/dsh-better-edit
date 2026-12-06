# ADR-0032 — The install consults the composed preset's own tool policy

Status: Accepted (fix for #110, lane `i110`). Renumbered from 0031 to 0032 after #117 landed a different ADR-0031 while this branch was in flight. Amended 2026-12-05 for #276 (decisions 10-12); amended 2026-12-06 for #292 (decisions 6, 7, 9, 10, 11).
Downstream records: `src/preset-toolset.ts` (`HashlineToolset`, `toolsetFor`, `sectionsForToolset`,
`probeToolset`), `src/tool-policy.ts` (`toolPolicyFrom`, the `shadow`/`provide` config and environment
override), `src/install-diagnostics.ts` (the per-agent record), `src/index.ts` (`installAgentTools`),
`src/self-heal.ts` (the heal set is the installed set), `src/reclaim.ts` (the host replace seam and the
scope-key lookup), `test/core/preset-tools-gate.test.ts` (the install pins),
`test/integration/step-admission-identity.test.ts` (the real 0.2.2 admission pin).
Upstream: none — `pi-better-edit` has no preset layer, so this decision is downstream-only and
moves no sync cursor.
Testing note: the 0.2.2 admission pin is a dev-only alias (`@deepseek-ai/dsh-tools-next`) that exercises
`ToolsService.resolve` identity re-validation on unscoped contexts. Its 0.2.2 peers resolve to the 0.2.1
baseline, so `pnpm peers check` warns; the pin does not cover peer-level scope/session identity.
`pnpm install --frozen-lockfile` stays clean.

## Context

On `agent/created` the plugin registers `read`, `edit`, `str_replace_editor` and
`undo_last_edit` on the agent's **own** scope layer, unconditionally. That is how it shadows the
preset's built-ins, but it also bypasses the preset's policy: a preset that composes `tool-fs`
with `edit: false` / `write: false` / `applyPatch: false` still ends up with working
write-capable hashline tools. `str_replace_editor` is registered even when the preset never
composed that package at all.

The registry cannot fix this for the plugin. A `ToolRestriction` filters only what a scope
**inherits** — the global layer and ancestor layers — and never what the scope's **own** layer
registers (`ToolRuntime.view`, 0.2.1-rc.2). The plugin's four tools are exactly that exempt
layer, so a preset's `allow`/`deny` cannot hide them.

The self-heal watcher hardened the defect instead of fixing it: it re-registered a fixed
`read` / `edit` / `str_replace_editor` set on every `tools/change`, so a gate applied only at
install time would be defeated on the next registry change.

Two independent defects then broke the #110 fix on 0.2.2 (#292). First, the probe asked the
registry for the preset definition's **current** generation (`acquireScope(presetId)`), not the
generation the agent **joined**; a profile redeclaration, reload, or preset switch moves the
definition past the running agent, so the probe answered for a different tree and could see an
empty composition. Second, the install claimed every tool synchronously and removed declined
claims after the asynchronous probe. On 0.2.2 step admission is identity-pinned: a step's
`ResolvedToolSet` re-validates the definition and registration identity on every read, so
removing or re-registering a name after the first step resolved turns a schema-advertised tool
into `UNKNOWN_TOOL`. A redeclared `standard` preset could therefore lose its hashline `read`,
`edit`, and `undo_last_edit` while the composed prompt still advertised all four.

## Decision

1. **`read` is unconditional.** It is the plugin's core capability and the source of every
   anchor; no preset policy removes it. A preset that disables `read` while enabling `edit`
   therefore cannot orphan `edit` — the catalog always pairs them, with `read` present.
2. **Every mutating tool is gated on the preset's own layer.** `edit` is installed only when the
   bound composition resolves `edit`; `str_replace_editor` only when it resolves
   `str_replace_editor` — the plugin shadows only what the preset actually composed.
3. **`undo_last_edit` follows `edit`.** It reverts only hashline edits, so installing it beside no
   `edit` would advertise a history that can never exist.
4. **The write hook follows `write`.** It guards the preset's own built-in `write` and
   auto-reads after it; a composition without `write` has nothing to guard.
5. **Guidance follows the catalog.** `tool:edit` and `tool:undo_last_edit` are registered only
   when their tool is installed, so the prompt never advertises an absent tool. Sections are
   registered in the same `agent/created` turn as the tools, before the announce completes.
6. **The probe key is the agent's bound generation, never the definition's current one.** The
   optional `ctx.get("agentPresets")` service supplies `composedPreset(agentCtx)`, which walks
   `scopeOf(agentCtx)` → `scopeParentOf(key)` → the generation the agent joined. The agent object
   is that scope key, and at probe time its own layer is still empty, so
   `tools.get(name, agent)` resolves exactly the bound generation's layer. The read is
   synchronous. **No `acquireScope` / `standingKeyFor` lease is taken**, so there is no release
   path to fail open, and a reload or redeclaration cannot make the probe answer for a different
   tree.
7. **The fallback is today's install, and the policy is explicit.** `toolPolicy: shadow` (the
   default) installs only what the bound composition resolves; `toolPolicy: provide` installs all
   four tools without consulting the composition. `DSH_BETTER_EDIT_TOOL_POLICY` is the
   environment override for a profile a user cannot edit. Under `shadow`, a missing service, a
   preset-free composition, a missing registry, or a throwing read falls back to the
   unconditional set and warns; **an all-declined answer is a policy answer, not a probe
   failure**, and never falls back to the unconditional set.
8. **One predicate feeds install and self-heal.** The install passes the definitions it actually
   registered to `createSelfHealWatcher`; an absent definition is the watcher's "never heal this"
   signal. A `tools/change` on a read-only preset can therefore not resurrect `edit` or
   `str_replace_editor`, and the two sets cannot drift apart.
9. **There is no lease to fail open.** The pre-#292 probe took a scope lease and had to release
   it; the bound read takes none. A failed release can no longer change the probe's answer
   because there is no release.
10. **Decide before registering; register each admitted name exactly once.**
    `installAgentTools` resolves the complete tool set synchronously before the first
    `tools.register`, then registers `read` plus only the admitted mutating tools in the same
    `agent/created` turn. The listener returns the install promise, so the first composed schema
    is the final schema; guidance resolution may still be asynchronous but completes before
    announce. There is **no claim gate, no pending/declined execution refusal, and no reconcile
    step**: a declined tool is simply absent from the first schema.
11. **Identity-pinned step admission forbids post-resolve churn.** On 0.2.2 a step's
    `ResolvedToolSet` re-validates both the definition identity and the registration identity on
    every read; disposing or re-registering a name after the step resolved turns an advertised
    tool into `UNKNOWN_TOOL`. The claim-then-reconcile path was exactly that churn, so it is
    removed rather than repaired. After installation, every expected name is asserted against
    the agent layer; a missing `read` is retried once and then logged as an install failure.
12. **Self-heal replaces in the noticing turn, retries on a timer, and backs off instead of
    disabling.** A watched definition is restored with the host's in-place replace when the
    registry exposes one and the installed identity verifies, else with one synchronous
    `reclaimToolEntry` + `register` in the same `tools/change` turn; nested events coalesce. A
    refused registration restores the previous definition only when the name is otherwise empty.
    An admitted heal doubles a capped backoff and, while any watched name is still missing,
    schedules the next attempt with one timer; a suppressed attempt arms that same timer, and it
    is cleared on any admitted heal and on dispose. The backoff resets once a stable window has
    passed since the last heal attempt, and every transition or suppressed attempt emits one
    final-state line naming the active tool. The watched set is the installed set,
    `undo_last_edit` included.

## Consequences

- After the install, a read-only preset sees exactly the hashline `read`. A `read`+`write`
  preset sees only `read` plus the write hook. A `read`+`edit` preset sees `read`, `edit` and
  `undo_last_edit`. Preset-free compositions and hosts without the preset service keep all four
  tools under `shadow`.
- **The first composed schema is the final schema.** No name is claimed before the probe, so no
  admitted tool can be removed after a step resolved, and a read-only preset never advertises the
  hashline `edit`. This is the #292 fix: the prompt and dispatch cannot disagree.
- A broken or unreadable composition under `shadow` installs the full set and warns; `provide`
  (or `DSH_BETTER_EDIT_TOOL_POLICY=provide`) is the explicit escape hatch. The two are
  distinguishable: a fallback names its reason, an all-declined policy does not.
- One structured record per agent names the agent, preset id, bound-key presence, policy, probe
  answers, final tool set, fallback reason, and the post-install `read` check. The same record is
  retrievable in-process (`installDiagnosticFor`), so the desktop packaging path can surface it
  even when `logger.warn` is not visible.
- The probe reads the agent's resolved view, so an inherited restriction that hides a composed
  tool also declines the hashline shadow. That is a deliberate narrowing from #110's
  composition-only read: a tool the agent cannot resolve is not one the install should advertise.
- A host without the `agentPresets` service keeps the unconditional install and its original
  over-install under `shadow`; `provide` is the explicit override. That is the recorded
  compatibility floor, matching the plugin's existing `getSectionOrder` fallback pattern.
- Self-heal no longer stops after two restores. A takeover is healed inside the same
  `tools/change` turn when the backoff interval has elapsed; an earlier attempt is skipped with an
  explicit `gap: true` line whose `backoffMs` is the armed delay and whose `retryInMs` is what is
  left of it, and one timer for that deadline guarantees the retry even if no further
  `tools/change` arrives. The timer is cleared by an admitted heal and by dispose. Repeated
  takeovers restore every time; the backoff resets only after a stable window.
- The pinned host exposes no in-place replacement (`ToolRuntime` has no `replace`), so the
  non-destructive path is feature-detected, verifies the installed identity after a claimed
  success, and falls through to reclaim + register when it did not install. Until then a heal is
  one synchronous reclaim + register; a register failure restores the previous definition only
  when nothing else answers the name, and `active` is classified against the agent layer and then
  the inherited view (`plugin` / `builtin` / `unregistered`).
- A stale peer disposer can still delete a healed replacement afterwards, because `NamedEntries`
  deletes by name rather than by identity. The watcher absorbs that as one more takeover and backs
  off; the host replace seam is the follow-up that removes the residual window.
- **The probe must run before the first registration.** After the agent's first own-layer
  registration, `tools.get(name, agent)` self-satisfies, so a probe moved below the claim would
  silently install the full set. The bound-generation pin in
  `test/core/preset-tools-gate.test.ts` asserts the pre-registration answer, and the A-generation
  / B-generation fixture proves the joined revision wins over the definition's current one.
- Cost per install: one optional `ctx.get`, one synchronous `composedPreset` walk, three
  `tools.get` calls, one registration per admitted name, and one structured log line. No lease, no
  new injected service, and no new hard dependency.

## Alternatives considered

- **Probe the definition's current generation with `acquireScope(id)`.** This was the pre-#292
  design. Rejected: it answers for whichever revision the definition points at now, so a preset
  reload or profile redeclaration can make it read a different tree than the agent joined, and it
  needs a lease whose release path must fail open.
- **Keep the synchronous claim + reconcile gate.** Rejected: on 0.2.2 removing or re-registering
  a claimed name after a step resolved turns a schema-advertised tool into `UNKNOWN_TOOL`. The
  #292 admission pin in `test/integration/step-admission-identity.test.ts` demonstrates the
  failure against the real registry.
- **Let the registry enforce the preset policy.** Impossible for this plugin: scope restrictions
  filter inherited tools only (see Context). Rejected as unavailable, not as undesired.
- **Gate only at install time.** Rejected: the watcher re-registers on every `tools/change`, so a
  gate applied only once would be defeated (Decision 8). The heal set is the installed set.
- **Gate `read` too.** Rejected: the plugin's anchors come from `read`; hiding it leaves the
  deployment with no hashline capability at all, and the brief makes `read` unconditional.
