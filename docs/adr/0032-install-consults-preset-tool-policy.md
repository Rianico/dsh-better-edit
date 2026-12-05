# ADR-0032 — The install consults the composed preset's own tool policy

Status: Accepted (fix for #110, lane `i110`). Renumbered from 0031 to 0032 after #117 landed a different ADR-0031 while this branch was in flight. Amended 2026-12-05 for #276 (decisions 10-12).
Downstream records: `src/preset-toolset.ts` (`HashlineToolset`, `toolsetFor`,
`sectionsForToolset`, `resolveToolset`), `src/index.ts` (`installAgentTools`), `src/self-heal.ts`
(the heal set is the installed set), `src/preset-guard.ts` (the claim gate), `src/reclaim.ts`
(the host replace seam), `test/core/preset-tools-gate.test.ts` (the install pins),
`test/core/preset-guard.test.ts` (the gate and the real-host dispatch pin).
Upstream: none — `pi-better-edit` has no preset layer, so this decision is downstream-only and
moves no sync cursor.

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

## Decision

1. **`read` is unconditional.** It is the plugin's core capability and the source of every
   anchor; no preset policy removes it. A preset that disables `read` while enabling `edit`
   therefore cannot orphan `edit` — the catalog always pairs them, with `read` present.
2. **Every mutating tool is gated on the preset's own layer.** `edit` is installed only when the
   composed preset resolves `edit`; `str_replace_editor` only when the preset resolves
   `str_replace_editor` — the plugin shadows only what the preset actually composed.
3. **`undo_last_edit` follows `edit`.** It reverts only hashline edits, so installing it beside no
   `edit` would advertise a history that can never exist.
4. **The write hook follows `write`.** It guards the preset's own built-in `write` and
   auto-reads after it; a composition without `write` has nothing to guard.
5. **Guidance follows the catalog.** `tool:edit` and `tool:undo_last_edit` are registered only
   when their tool is installed, so the prompt never advertises an absent tool.
6. **The probe is an optional-service seam, never an injected dependency.**
   `ctx.get("agentPresets")` supplies `composedPreset(agentCtx)`; the preset's scope key comes
   from the feature-detected scope read — `acquireScope(id)` (0.2.x, a `{ key }` lease that must
   be released) first, `standingKeyFor(id)` (older, unleased) next. **Both reads are asynchronous
   on every supported host:** `acquireScope` returns `Promise<{ key } & AsyncDisposable>` on
   `dsh-agent-preset-registry@0.2.1-rc.2` and `0.2.2-rc.1`, and `standingKeyFor` returns
   `Promise<ScopeKey>` on `dsh-agent-presets@0.1.5-rc.3`. The seam awaits each value before use
   and still accepts a synchronous service shape; inspecting an unresolved promise is never
   allowed. `tools.get(name, scopeKey)` then answers what that preset layer registers.
7. **The fallback is today's install, not a smaller set.** No `agentPresets` service, no composed
   preset (preset-free composition), no scope-read API (pre-0.2.1), or any error during the probe
   installs all four tools and warns. The gate may only remove a tool it has positively seen the
   preset decline; a broken probe must never silently disable `edit`.
8. **One predicate feeds install and self-heal.** The index handler passes the definitions it
   actually registered to `createSelfHealWatcher`; an absent definition is the watcher's
   "never heal this" signal. A `tools/change` on a read-only preset can therefore not resurrect
   `edit` or `str_replace_editor`, and the two sets cannot drift apart.
9. **Fail-open on the lease.** A failed `acquireScope` release warns and does not change the
   probe's answer — the scope read has already happened.
10. **Mutating tools are claimed synchronously, then reconciled.** `installAgentTools` builds and
    registers `read`, `edit`, `str_replace_editor` and `undo_last_edit` before it awaits the probe,
    because the first composed schema must describe the dispatch target. The `agent/created` turn
    owns that registration; the probe then settles each claim.
11. **Each claimed mutating definition carries a fail-closed execution guard.** The guard's `execute` throws
    the policy refusal the host materializes as a tool error. A `pending` claim refuses until the
    probe settles, and only then is a retry meaningful — the guard arms no timer, so a scope read
    that never settles keeps refusing. A **declined claim refuses for the session**: the message is
    terminal, not retryable, and reconcile removes the definition. The guard wraps only the owned
    definition the install registered, so a declined name resolves the preset's built-in untouched.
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

- After the probe settles, a read-only preset sees exactly the hashline `read`. A `read`+`write`
  preset sees only `read` plus the write hook. A `read`+`edit` preset sees `read`, `edit` and
  `undo_last_edit`. Preset-free compositions and hosts without the preset service keep all four
  tools.
- A read-only preset may transiently see the hashline `edit` in a schema composed inside the probe
  window. The guard refuses that call (`pending`) and reconcile removes the registration when the
  probe answers, so the built-in is what executes. This is accepted over asynchronous registration,
  which described the common composed case wrong and could dispatch a tool the schema omitted. A
  synchronous `tools.schemas(agent)` snapshot inside the window is expected to name the claimed
  tool; the refusal, not the absence, is the containment.
- A legitimate `edit` that races the probe is denied with the pending text, never bypassed, and
  works once the probe settles. The pending refusal promises no bounded retry: the probe keeps no
  timeout of its own, so a scope read that never settles keeps the mutating tools refused for that
  agent with no timer to rescue them. A settled probe that falls back to
  `UNCONDITIONAL_TOOLSET` claims them at once. Removing the timeout is deliberate — a fail-open
  timer would grant a read-only preset a working `edit`, which decision 11 forbids.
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
- The gate honours **composition**, not agent-scope `ToolRestriction`. A preset that composes
  `edit` while a child scope restricts `edit` away still receives the hashline `edit` on the
  agent's own layer, for the same registry reason the defect existed: own-layer registrations are
  restriction-exempt. Making restrictions bind would need a registry-level answer, not a plugin
  one; this ADR does not claim it.
- A pre-0.2.1 host (no scope-read API) keeps the unconditional install, and with it the original
  over-install. That is the recorded compatibility floor, matching the plugin's existing
  `getSectionOrder` fallback pattern.
- Cost per install: one optional `ctx.get`, one awaited scope read, three `tools.get` calls, and
  one lease release. No new injected service and no new hard dependency.
- **A synchronous read of either scope API is a defect, not an optimization.** `acquireScope`
  resolves a promise, so `lease.key` on the promise is `undefined`; the probe then falls through
  to the unconditional set while every synchronous stub stays green. The pins in
  `test/core/preset-tools-gate.test.ts` use the production promise shapes for exactly this reason
  (removing either `await` fails 7 / 2 cases respectively).

## Alternatives considered

- **Let the registry enforce the preset policy.** Impossible for this plugin: scope restrictions
  filter inherited tools only (see Context). Rejected as unavailable, not as undesired.
- **Probe with the agent's own scope key (the agent object).** A viable registry call, but it
  answers with the agent's own layer (empty at install time) and applies agent restrictions to
  inherited tools in the same view — a narrower question than the preset's composition. The
  decision above adopts the preset scope the ticket specifies and records the restriction gap
  under Consequences rather than half-implementing it.
- **Gate only at install time.** Rejected: the watcher re-registers a fixed set on every
  `tools/change`, so the gate would be defeated (Decision 8).
- **Gate `read` too.** Rejected: the plugin's anchors come from `read`; hiding it leaves the
  deployment with no hashline capability at all, and the brief makes `read` unconditional.
