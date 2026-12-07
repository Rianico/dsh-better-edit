# dsh preset & tool runtime — exact mechanism (0.2.2-rc.5)

Deep companion to `../SKILL.md`. Symbols are stable. Line numbers are hints from the
published tarballs (`@deepseek-ai/dsh-tools@0.2.2-rc.5`, `dsh-agent-preset-registry@0.2.2-rc.5`,
`dsh-scope@0.2.2-rc.5`, `dsh-agent@0.2.2-rc.5`, `dsh-system-prompt@0.2.2-rc.5`,
`dsh-agent-loop@0.2.2-rc.5`, `cordis@4.1.0`). Re-read the symbols when the baseline moves.

## 1. Two planes, three objects

| Object | What it is | Where it lives |
| --- | --- | --- |
| Host composition | Bundle patches + profile patch + launcher overlays | `$DSH_HOME/profiles/<name>/`, loaded by `dsh-app-boot` |
| Preset **definition** | id + `plugins` row list | `@deepseek-ai/dsh-agent-preset` row, a profile file, or the roster |
| Preset **generation** | opaque scope key + mounted tree | `AgentPresetRegistry.activate()` |

`dsh-app-boot` composes the profile tree by applying each bundle's `cordis.patch.yml`
in `dsh.profile.bundles` order, then the profile's own patch, then launcher patches
(`composeEntries`, `applyPatches`). A patch **inserts host rows**. It cannot insert
rows into another preset's already-mounted child tree. A patch *can* insert a
`@deepseek-ai/dsh-agent-preset` row, which defines a new preset.

The 0.2.2 registry activates a definition eagerly:

- `register(definition)` stores a record and calls `activate(record)`.
- `activate` mints `key = {}`, `createScope(owner, key)`, mounts the child rows with
  `mountPreset(context, id, plugins)`, and stores
  `generation = { scope, key, mount, users, retired }` in `generations` under `key`.
- `mountPreset` returns `{ presetId, fiber, tree, key: scopeOf(context) }`. The
  generation's key is the scope the preset's tools/sections register on.

So preset tools are **scoped-layer registrations on the generation scope**, not
"global registrations" and not "fields on the agent". The agent sees them by scope
parentage.

### Two preset services

`@deepseek-ai/dsh-agent-preset-registry@0.2.2-rc.5` provides the `agentPresets`
service (`super(ctx, "agentPresets")`). It is the standing-generation design above.

`@deepseek-ai/dsh-agent-presets@0.1.5-rc.3` is the roster-file design: `mount` calls
`ensureStanding(preset)` then `bindScopeParent(agentKey, standing.key)`. `composeFrom`
binds a child to the parent's standing key. It is the same standing-mount +
scope-parent mechanism, differing in provenance (roster files vs registry rows) and
API. The plugin's feature detection must tolerate both shapes. Do not assume the registry.
## 2. Preset lifecycle and identity

```text
register(def) -> activate -> generation { key, scope, mount, users: 0, retired: false }
                                  |
retain(id) / acquireScope(id) ----+-- users++ ; returns the CURRENT record.generation
                                  |
bind(agentCtx, gen) / join ------+-- bindScopeParent(agentKey, gen.key)
                                  |
generationFor(agentCtx) ---------+-- generations.get(scopeParentOf(scopeOf(agentCtx)))
```

- **`composedPreset(agentCtx)`** is `generationFor(agentCtx)?.mount.presetId`. It reads the
  **bound** revision through the agent's scope parent.
- **`acquireScope(id)`** calls `retain(id)`, which resolves
  `definitions.get(id)?.generation` — the definition's **current** revision — and
  increments its `users`. It returns `{ key: generation.key, [Symbol.asyncDispose] }`.
- `retain` loops while `definitions.get(id) !== record`, because a definition can be
  replaced while a caller is resolving it.
- `bind` (blank agent) and `join` (child agent) parent the agent scope to the
  generation key. `select`/`recompose` rebind an existing blank agent to a new
  generation, emit `tools/change`, and log `agent-preset/selected`. `select` is
  turn-locked (only before the first turn).
- An existing binding's `rebind` increments the new generation and decrements/
  collects the old one. `composeFrom` throws if the child already joined. That is why
  `select` is turn-locked: a mid-session switch is the skew case above.
- `collect` disposes a retained generation only when `retired && users === 0`. An
  agent that joined an old generation keeps it alive until the agent is disposed.

**The skew:** after a profile redeclaration, reload, or preset replacement, the
definition id points at a new generation. The existing agent stays parented to the
old one. `composedPreset(agent)` and `acquireScope(sameId)` can therefore name
different trees. The exact bound key is:

```ts
const presetKey = scopeParentOf(scopeOf(agent.ctx)) // @deepseek-ai/dsh-scope
```

Probe `tools.get(name, presetKey)`. It is synchronous and needs no lease. Keep
`acquireScope(id)` for host-plane rendering (cold transcripts), which is its
documented use.

## 3. Scope layering and the view algorithm

`@deepseek-ai/dsh-scope` supplies `ScopedLayers`:

- `global` is the eager root layer.
- `scoped` is a `Map<scopeKey, Layer>`, created lazily by `effect`.
- `peek(scope)` is chain-blind (the exact layer only).
- `chainLayers(scope)` is farthest-ancestor-first, exact scope last.
- `merge(scope, pick)` overlays global then the chain (nearest wins).
- `effect(ctx, action)` resolves `scopeOf(ctx)`, mutates the layer, returns the exact
  Cordis disposer, and deletes the layer when its last entry is removed.

`ToolsService.view(scope)`:

```text
layers = chainLayers(scope)
own    = peek(scope)
inherited = global.tools + every layer in layers except own (nearest wins)
for each inherited name:
    visible only if layers.every(layer => layer.admits(name))   // restrictions intersect
for each own name:
    visible unconditionally                                     // own-layer exemption
```

`admits(name)` consults only that layer's compiled `restrictions`. `restrict({allow,deny})`
appends to the **calling** scope's restrictions and rejects an unscoped context, an
empty filter, unknown global names, and `run_code`. Therefore:

- A restriction at any layer in the chain removes an inherited tool, including an
  own-layer restriction.
- Only a viewing scope's own **registration** bypasses every restriction.
- `tools.get(name, agent)` is the agent's *view* (own + inherited + restrictions),
  not the preset's composition. At install time it includes your own claims.
- `tools.get(name, presetKey)` is the preset generation's *own* composition.

  The generation key has no scope parent, so `view(presetKey)` sees only the
  generation's chain. A restriction applied at the agent scope is invisible there:
  probe = composition, not dispatch.
`run_code` is reserved: it can be neither registered nor shadowed, and `restrict()`
cannot name it. `ToolsService.Config` rejects the legacy `mode` / `maxParallelSubCalls`
fields outright.

## 4. Registration lifecycle

`tools.register(definition, options?)` validates the definition and calls
`layers.effect(this.ctx, layer => layer.tools.insert(name, { definition, when }))`.
`NamedEntries.insert` throws on a duplicate name in the same layer and returns an
idempotent undo that deletes **by name**. `tools/change` is emitted by the layer
`onChange` after a registration or removal.

A registration object is `{ definition, when }`. Every unregister + re-register
mints a **new** registration object, even when the definition object is reused.

`tools/guard(guard)` and `tools.restrict(filter)` use the same effect ownership.
`checkGuards` evaluates the global guard layer **and** the agent's chain. A scoped
guard does not replace global guards. Guard-layer changes emit **no** `tools/change`
(the guard `ScopedLayers` has an empty `onChange`), unlike tool/section layers.

0.2.2-rc.5 exposes no in-place `replace` on `ToolsService`. The only sanctioned
removal is the registration disposer. `layer.data.delete(name)` is off-contract:
it bypasses effect ownership and emits no `tools/change`. A stale peer disposer
can later delete a healed entry by the same name. Treat name-based reclaim as a
time bomb and verify identity after any reclaim.

## 5. Step admission is identity-pinned

The agent loop performs a three-beat step:

1. `tools.resolve({ agent, modelSelection, signal })`:
   - reads `view(agent)`.
   - awaits each `registration.when(context)` (a throw becomes `ToolActivationError`).
   - records `admitted: Map<name, definition>` plus the resolve-time
     `view.registrations: Map<name, registration>`.
2. `systemPrompt.assemble({ agent, scope: agent, modelSelection, toolSet })`:
   - the `ToolsService` catalog provider calls
     `this.definitions(scope, toolSet)` → `[...toolSet.view(scope).values()]`.
3. Dispatch calls `tools.executable(name, agent, toolSet)`:

```ts
view(scope) {
  if (closed || scope !== agent) return empty
  const current = this.view(agent)
  for (const [name, definition] of admitted)
    if (current.visible.get(name) === definition &&
        current.registrations.get(name) === captured.registrations.get(name))
      visible.set(name, definition)
  return visible
}
```

`toolSet.view` is **not** a frozen snapshot. It re-checks the live registry. Any
unregister or re-register between `resolve` and dispatch changes the registration
object, so the name drops out of the step's admission. `tools.executable` returns
`undefined`. The pipeline throws `ToolNotFoundError` (`UNKNOWN_TOOL`) before the
definition's `execute` runs. An execution guard is therefore unreachable for a
removed definition.

**Corollary:** "claim synchronously, then reconcile declined names" is unsafe. The
claimed tool appears in the first schema, then reconcile removes it under dispatch.
The safe order is probe → register exactly once → never remove, except an atomic
preset change before the first turn (when no step has resolved).

`toolsChanged(assembly.tools)` compares the assembled tool header with the logged
request header and can re-commit the system prompt. It does not retroactively
repair an already-resolved step.

A peer-induced `tools/change` between your `resolve` and dispatch still breaks the
step. `toolsChanged` only re-commits the **next** prompt. Treat self-heal as
next-step repair, not as rescue of the current step.

## 6. System prompt assembly

`SystemPrompt` uses the same `ScopedLayers` pattern:

- `section`, `context`, and `variable` are **named** entries: nearest scope wins,
  duplicates in one layer throw.
- `tools(provider)` is an **anonymous** list: every global and chain provider runs
  and its schemas are concatenated. `orderTools(collected, toolOrder, knownNames)`
  places unlisted names. `knownNames` is the union of provider-reported names.
  `TOOL_ORDER_REST` is required in a configured `toolOrder`. A provider returning it
  fails assembly.
- `assemble({ scope, toolSet })` merges sections/contexts (nearest wins), runs the
  tool providers, then calls the `system-prompt/assemble` waterfall through
  `scopeTarget(this, scope)`. A complete section is restored as the sole section.
- `refreshContext` keeps the accepted assembly for sections/tools/variables and
  re-resolves only runtime contexts. A policy change that does not trigger a new
  assembly leaves the old guidance in place.
- `getSectionOrder(name)` reads the central `SECTION_ORDERS` table (`TOOL_READ`
  1100, `TOOL_WRITE` 1200, `TOOL_EDIT` 1300, `TOOL_APPLY_PATCH` 1350, `TOOL_GLOB`
  1400, `TOOL_GREP` 1500, …). There is no `TOOL_UNDO_LAST_EDIT` slot.
- `assemble({ agent })` without `scope` is the global view. Use
  `assembleContextFor(agent)` (or `{ agent, scope: agent }`) for the agent view.
- Executor sections are registered by `setExecutor` and render empty when
  `selectExecutor(scope)` selects a different executor.
- `setExecutor`/`selectExecutor` walk the scope chain nearest-first. An agent-scope
  executor replaces the preset's for that agent and changes the catalog `describe()`.

**Guidance/dispatch divergence:** a static section text survives tool removal. The
built-ins use `text: ({ scope }) => ctx.tools.get('read', scope) === undefined ? '' : ...`.
Use the conditional form with the step `toolSet`:
`text: ({ scope, toolSet }) => ctx.tools.get(name, scope, toolSet) ? text : ''`.

## 7. Agent creation timing

`dsh-agent-loop` creates the agent in a maintenance phase:

1. `setup(agent.ctx, agent)` runs first. The preset binding happens here (the
   registry's `mount`/`bind` or the roster's `composeFrom`. The caller is the
   profile's preset bundle).
2. `agents.enter(agent)` inserts the unpublished agent.
3. `agents.announce(agent, source, signal)` dispatches `agent/created` with
   `ctx.serial`, which **awaits each listener's promise** before returning.
4. The first turn calls `tools.resolve` → `systemPrompt.assemble` → dispatch.

So an async `agent/created` listener that returns the probe promise blocks the first
turn until the policy is known. That is the one first-schema fix that does not rely
on later reconciliation. If the probe can hang, race it with a timeout and fail open
to the unconditional set with a warning (ADR-0032 decision 7). Agent creation is then
not wedged forever.

## 8. Failure matrix

| Symptom | Mechanism | Fix |
| --- | --- | --- |
| Schema lists `edit`, dispatch says `UNKNOWN_TOOL` | `toolSet.view` identity re-check after a mid-step unregister/re-register | Register once after the probe. Never reconcile mid-session |
| Call returns the policy refusal instead of `UNKNOWN_TOOL` | Definition is still registered. The guard's `pending`/`declined` claim decided it | Keep the definition stable and let the probe settle before the first turn |
| Probe declines a preset that visibly composes `tool-fs` | `acquireScope(id)` read the current definition generation, not the agent's bound generation | Probe `scopeParentOf(scopeOf(agent.ctx))` |
| Probe declines an "adopter" preset | Presence inference cannot distinguish a read-only preset from one that removed the built-in edit | Add an explicit `toolPolicy` / opt-in. Do not tune the probe |
| `read` unknown for a whole session | Claim failed (peer collision), or identity churn in the step's admission. The warning log has the cause | Inspect `registerWithReclaim` warnings. Keep `read` stable. Await the probe |
| Tool silently reverts to the built-in | Peer disposer / HMR removed the agent-layer entry. Self-heal restored it late | Heal absence, verify identity, prefer the replace seam |
| Guidance advertises a tool dispatch rejects | Static section text outlived the tool. Tool providers concatenate | Conditional text + co-atomic registration |
| Tools/guidance describe the old preset after a switch | `select`/`recompose` rebinds the agent. The plugin never re-probed | Listen for `agent-preset/selected` (blank agent) and re-probe before the first turn |

## 9. Version deltas

- **0.2.1-rc.2 → 0.2.2-rc.5:** `cordis` peer moves `~4.0.5` → `~4.1.0`. `dsh-tools`
  drops the `dsh-ptc-runtime` / `dsh-sandbox` / `dsh-sandbox-policy` / `dsh-working-directory` peers and
  gains **step admission**: `tools.resolve`, the identity-pinned `toolSet.view`,
  `get(name, scope, toolSet)`, and provider `{ scope, toolSet }`. `restrict()` and
  `guard()` already exist in 0.2.1-rc.2. `restrict()` is no longer tied to the
  removed PTC `mode` config. Scope/generation semantics are unchanged. **Admission
  semantics are new**.
- **The skill's old "synchronous `read`" advice** was a 0.2.1-era workaround for
  losing the name to a peer listener. On 0.2.1 there is no step admission, so
  claim-then-reconcile was survivable. On 0.2.2 the identity re-check makes it the
  bug shape: anything registered before the probe and removed after poisons every
  already-resolved step. Await the probe instead. Use guarded reclaim for the peer
  case.

## 10. Unverified / open

- No live 0.2.2-rc.5 host was run. Desktop `setup` → `announce` interleaving is read
  from `dsh-agent-loop` source, not observed.
- `agent-preset/selected` re-probe timing against the UI's preset switch was not
  exercised.
- Whether host code may pass an `acquireScope(id)` key into `assemble({ scope })`
  is shape-compatible but no caller was found. Treat it as inference.
- Executor-selection interplay with preset-scoped executors and peer
  `tools/pre-execute` waterfall ordering were not mapped.
- `fs`/sandbox (§7), HMR reload, `--dump-config`, and the Schemastery Standard
  Schema claim rest on packages absent from the source review. Treat them as
  unverified until a live probe.

## 11. Canonical installation pattern (full)

The sketch in `../SKILL.md` §5 elides helpers. This is the full shape: probe the
bound generation, await it inside the serial `agent/created` turn, then install one
synchronous effect and never reconcile. Illustrative names (`buildReadTool`,
`UNCONDITIONAL_TOOLSET`, `registerWithReclaim`, `sectionsForToolset`) come from the
repo. Adapt to your plugin.

```ts
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeOf, scopeParentOf } from '@deepseek-ai/dsh-scope'

const installed = new WeakSet<Agent>() // per apply() epoch; see the HMR note below

function withTimeout<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([
    work,
    new Promise<T>((resolve) => {
      const timer = setTimeout(() => resolve(fallback), ms)
      ;(timer as { unref?: () => void }).unref?.()
    }),
  ])
}

export async function installAgentTools(rootCtx: Context, agent: Agent): Promise<void> {
  if (installed.has(agent)) return
  installed.add(agent)

  const presetKey = scopeParentOf(scopeOf(agent.ctx))
  const toolset = await withTimeout(
    presetKey === undefined
      ? Promise.resolve(UNCONDITIONAL_TOOLSET)
      : resolveToolset(rootCtx, presetKey), // tools.get(name, presetKey)
    2_000,
    UNCONDITIONAL_TOOLSET, // fail open; do not wedge announce
  )

  try {
    agent.ctx.fiber.assertActive()
  } catch {
    return // the agent disposed while the probe was in flight
  }

  agent.ctx.effect(() => {
    let disposed = false
    const disposers: Array<() => void> = []
    const add = (dispose?: () => void) => {
      if (!dispose) return
      if (disposed) { try { dispose() } catch {} } else disposers.push(dispose)
    }
    const toolsSvc = rootCtx.get('tools')

    // Register exactly once, after the probe. No reconcile.
    const defs = [
      ['read', buildReadTool()],
      ...(toolset.edit ? [['edit', buildEditTool()]] : []),
      ...(toolset.strReplaceEditor ? [['str_replace_editor', buildStrReplace()]] : []),
      ...(toolset.undo ? [['undo_last_edit', buildUndoTool()]] : []),
    ] as const
    for (const [name, def] of defs) {
      try {
        add(registerWithReclaim({ toolsSvc, agent, agentCtx: agent.ctx, name, def }))
      } catch (err) {
        rootCtx.logger.warn(`failed to install ${name}: ${err}`)
      }
    }

    // Guidance in the same turn; conditional on the live step view.
    const toolFor: Record<string, string> = {
      'tool:read': 'read',
      'tool:edit': 'edit',
      'tool:undo_last_edit': 'undo_last_edit',
    }
    for (const section of sectionsForToolset(GUIDANCE_SECTIONS, toolset)) {
      try {
        add(agent.ctx.systemPrompt.section({
          name: section.name,
          order: sectionOrderFor(rootCtx)(section),
          text: ({ scope, toolSet }) =>
            toolsSvc.get(toolFor[section.name], scope, toolSet)
              ? section.renderDefault()
              : '',
        }))
      } catch (err) {
        rootCtx.logger.warn(`failed to mount ${section.name}: ${err}`)
      }
    }

    return () => {
      disposed = true
      while (disposers.length) { try { disposers.pop()!() } catch {} }
    }
  })
}
```

Register the listener so it returns the promise:

```ts
rootCtx.on('agent/created', ({ agent }) => installAgentTools(rootCtx, agent))
```

`cordis`'s `serial` awaits it. A rejection fails `agents.announce` and aborts agent
creation, so catch probe failures inside `resolveToolset` (it already falls back to
`UNCONDITIONAL_TOOLSET`) and keep the `assertActive` guard.

**HMR note.** `installed` is per-`apply` closure. A hot re-apply gives the new epoch
an empty WeakSet while pre-existing agents still run the old epoch's registrations.
Do not treat the WeakSet as cross-epoch dedup. Rely on Cordis effect disposal for the
old epoch and on `registerWithReclaim` for the new one.
