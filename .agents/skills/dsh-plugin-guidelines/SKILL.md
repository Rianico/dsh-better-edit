---
name: dsh-plugin-guidelines
description: >-
  Authoring DeepSeek Harness (dsh) plugins. Use when writing a plugin with
  defineTool or Schemastery, shadowing built-in tools, probing preset policy, or
  debugging FS_NOT_OBSERVED, FS_STALE_VERSION, UNKNOWN_TOOL, or stuck edits. Do
  not use for hash-store rollback or schema migration.
---

# dsh plugin guidelines

Reference for writing a DeepSeek Harness (`dsh`) plugin — the parts of the
model that the official tutorials assume you know. Two mental models carry the
whole surface: the **two planes** (where your code runs) and **own layer wins**
(how tools and prompt sections shadow each other). Every rule below is checkable against the running deployment. If a tool fails to appear, fails to shadow, or breaks the next built-in tool, one of these rules was missed.

**Baseline:** repo baseline `@deepseek-ai/dsh-*@0.2.x` (`0.2.1-rc.2`–`0.2.2-rc.5` + `cordis@4.0.5`–`4.1.x`; step admission is 0.2.2+). Current release surface: `0.4.x` (`0.4.0-rc.1`, `cordis ~4.3.0`) — see [0.4.x surface delta](#04x-surface-delta). Scope/generation invariants are shared. Re-read source declarations when the baseline moves. Deep source map: [reference/preset-tool-runtime.md](reference/preset-tool-runtime.md).
Official documentation and guides:
- [Your first plugin](https://deepseek-harness.github.io/deepseek-harness/en/develop/basic/index.md)
- [Build a tool](https://deepseek-harness.github.io/deepseek-harness/en/develop/basic/tool.md)
- [Plugin configuration](https://deepseek-harness.github.io/deepseek-harness/en/develop/basic/config.md)
- [Package and install](https://deepseek-harness.github.io/deepseek-harness/en/develop/basic/publish.md)
- [Plugin lifecycle & framework](https://deepseek-harness.github.io/deepseek-harness/en/develop/framework/index.md)
- [Services and dependencies](https://deepseek-harness.github.io/deepseek-harness/en/develop/framework/service.md)
- [Event system](https://deepseek-harness.github.io/deepseek-harness/en/develop/framework/events.md)
- [Agent lifecycle](https://deepseek-harness.github.io/deepseek-harness/en/reference/agent-lifecycle.md)
- [Tool execution pipeline](https://deepseek-harness.github.io/deepseek-harness/en/reference/tool-execution-pipeline.md)

This skill owns the underlying runtime invariants, scope mechanics, failure modes,
and registration isolation patterns they do not confess.

---

## 1. The two planes

A plugin row runs on one of two planes, and the plane decides what it can do:

- **Host plane** — the deployment composition built from bundle patches. Owns
  the core services and registries: `tools`, `fs`, `systemPrompt`, `sessions`,
  `agents`, `llm`. A bundle's `cordis.patch.yml` inserts host-plane rows only.
- **Agent plane** — per-session compositions (the **presets**), mounted once
  under a standing scope. Every session that names a preset joins it by scope
  parentage. The model-facing tools (`edit`, `read`, `write`, `bash`, …) live
  **here**, not on the host. A preset is declared by a `@deepseek-ai/dsh-agent-preset`
  host row (id + child rows) or by the profile's preset roster. The 0.2.2 registry
  and the 0.1.5 roster are different services with different APIs, but they share
  one mechanism: standing mount + scope-parent bind. Probe the bound key so the
  plugin tolerates both (see §2a). The roster is profile-defined (the legacy roster
  ships `standard`, `ptc`, `minimal`, `cordis`).

A preset has two identities. The **definition** is the id plus its child rows. Each
registration **activates** it into a **generation** — an opaque scope key with the
mounted tree. An agent joins exactly one generation by parenting its own scope to
that key. "Which preset is this agent on?" is therefore a scope-parent question,
not a lookup by id (see §2a).

**Consequence:** A bundle patch applies to the **host tree**. It can insert a host
row that *defines* a preset (`@deepseek-ai/dsh-agent-preset`), but it cannot insert
rows into another preset's mounted child tree. To change an existing preset, edit
its definition (profile file or row) and restart. The registry activates a new
generation. Then either patch that definition or shadow per-agent on `agent.ctx`
(see [Shadowing a built-in](#5-shadowing-a-built-in-the-pattern)).

---

## 2. Own layer wins

The tool registry and the system-prompt registry are both **scope-layered**. Each scope owns a layer, and a scope's view resolves `agent → preset → global` with the **nearest** layer shadowing the farther ones. A scope's **own** registrations shadow every ancestor, regardless of order. A child scope never
sees into a sibling.

- The registry's global layer is deliberately **empty of model tools**, because they all live on the agent plane. So "register globally to replace X" cannot work — the preset's X shadows it.
- Registering a name twice **in the same layer throws**. The global layer throws
  `tool "X" is already registered` plus a per-agent `agent.ctx` hint. A scoped
  layer throws `tool "X" is already registered in this scope`. In DSH's
  `@deepseek-ai/dsh-scope` (`NamedEntries`), the scope layer rejects collisions
  unconditionally.
- **`run_code` is reserved** and can neither be registered nor shadowed.
- Prompt sections shadow exactly the same way. A duplicate name in the same layer
  throws when you call `ctx.systemPrompt.section({ name, order, text })`. A
  same-name section on a nearer scope replaces the farther one (this is how a
  preset shadows the deployment persona).

- **Restrictions intersect down the chain and never bind your own layer.** A
  `tools.restrict({ allow, deny })` at any layer removes an *inherited* name.
  An own-layer restriction also removes inherited names. Only the viewing scope's
  own registrations bypass every restriction. That is why a plugin that registers
  on `agent.ctx` must police its own policy (§10).
- **Sections shadow. Tool providers concatenate.** Same-name prompt *sections* shadow nearest-wins. Every registered `systemPrompt.tools()` provider runs, and its schemas are concatenated (`orderTools` then places unlisted names). A
  second provider cannot "replace" the catalog. It can only add its own schemas
  (and should filter them by `toolSet`).

## 2a. Generations, not presets

- **`composedPreset(agentCtx)` is a bound-revision read.** It resolves the agent's
  scope parent and returns that generation's preset id. The exact bound key is
  `scopeParentOf(scopeOf(agent.ctx))` (`@deepseek-ai/dsh-scope`).
- **`acquireScope(id)` is not the agent's revision.** It retains the *definition's
  current* generation (`record.generation`) and refcounts it. After a profile
  redeclaration, reload, or preset replacement, the id points at a new generation
  while an existing agent stays parented to the old one. Probing by id then answers
  for a different tree than the agent runs.
- **Probe the bound key, synchronously.** `tools.get(name, boundKey)` reads the
  generation's own layer. No lease, no release, no skew. Keep `acquireScope(id)` for
  host-plane rendering (cold transcripts), which is what it documents.
- **A preset switch rebinds the same agent key.** `select`/`recompose` is turn-locked
  (only before the first turn), so no step has resolved. That is the one place
  reconciliation is safe. It emits both `tools/change` and `agent-preset/selected`.
  Listen for both, re-probe the new bound key, and update tools + guidance atomically.
  (Timing against the UI switch is unverified. Confirm in a live profile.)

## 2b. ToolSet admission is identity-pinned (0.2.2+)

A model step is a three-beat sequence, and the sequence is not a frozen snapshot:

1. `tools.resolve({ agent })` admits each visible name after evaluating its `when`
   condition. It records the **definition object and the registration object**.
2. `systemPrompt.assemble({ agent, scope: agent, toolSet })` renders the catalog
   through `tools.definitions(scope, toolSet)`.
3. Dispatch calls `tools.executable(name, agent, toolSet)`, which asks
   `toolSet.view(agent)` again.

`toolSet.view` re-checks the live registry: a name survives only while its current
definition *and* registration are the exact objects captured at `resolve`. Any unregister or re-register mints a new registration object, so the name disappears from the step's admission. The model sees it in the schema, and dispatch answers `UNKNOWN_TOOL`.

**Consequences:**

- **Never unregister or replace a tool name after a step may have resolved.** A guard on `execute` cannot save you. Dispatch never resolves the definition, so the guard never runs.
- "Claim synchronously, then reconcile declined names" is the anti-pattern. It
  advertises the claimed tool in the first schema, then removes it under dispatch.
- The safe order is **probe → register exactly once → never remove** (except an
  atomic preset-change before the first turn).
- If you must reclaim a peer's name, do it *before* the step (or accept that the
  current step's admission is already invalid) and expect `tools/change`-driven
  re-assembly on the next step.

### The layer value is a registration record, not the definition (0.2.2+)

`tools.register()` stores a registration record so per-step `when` conditions can be
evaluated. The 0.2.1 baseline stored the definition itself; that shape is the
fallback every unwrap must preserve.

| host | `register()` stores | `layer.get(name)` returns |
| ---- | ------------------- | ------------------------- |
| 0.2.1 (fallback) | the definition | the definition |
| 0.2.2+ | `{ definition, when }` | the record |

So `layer.get(name) === myDefinition` — the natural ownership probe — is always
false on 0.2.2. A watcher built on it classifies *every* `tools/change` (a delegated
child's `agent/created` install, a sibling registration, a peer tool) as a takeover,
deletes and re-registers its own names, and §2b's identity-pinned admission silently
empties every in-flight step for the rest of that turn (`UNKNOWN_TOOL`, nothing
logged). The install-side collision check in `registerWithReclaim` has the identical
probe, so a repeat install reclaims and re-registers instead of returning the
existing registration.

Unwrap at the boundary, and treat "ours" as an *unconditional* record of the owned
definition: `register(def, options)` always writes a `when` property — `undefined`
when unconditional — so a conditional record wrapping your definition is a peer's
activation policy and still a takeover.

```ts
interface RegistrationRecord { definition: unknown; when?: unknown }

// literal form of src/reclaim.ts:isRegistrationRecord (note the ||)
const isRecord = (v: unknown): v is RegistrationRecord =>
  typeof v === 'object' && v !== null && 'definition' in v
  && (typeof (v as { name?: unknown }).name !== 'string'
    || typeof (v as { execute?: unknown }).execute !== 'function')

function currentDefinition(stored: unknown): unknown {
  if (!isRecord(stored) || stored.when !== undefined) return stored
  return stored.definition
}

const ours = (stored: unknown, myDef: object): boolean =>
  isRecord(stored) ? stored.definition === myDef && stored.when === undefined
                   : stored === myDef
```

- Use `tools.get(name, agent)` when the question is "what does this agent see": it
  unwraps. Reserve the raw layer read for ownership and reclaim.
- Never mutate when the current definition is already yours: a re-register is a
  step-invalidating write, not a no-op.
- The record object is **not** an identity key: every `register` mints a fresh one,
  so a re-minted record for the same definition is not a change to repair.
- Restore-on-throw writes the **raw** stored value back. An unwrapped definition in
  `layer.data` makes `view()` read `registration.definition === undefined`, and the
  name vanishes from the visible map with no warning.
- Test-double drift: a mock whose `get` returns definitions models 0.2.1 and hides
  this entirely. Store `{ definition, when }`, make `layer.get` return the raw stored
  value, make `register` write a record and its disposer remove only its own
  insertion, and make the `tools.get` equivalent unwrap — plus one integration pin
  against the real service (`dsh-tools-next` alias) that holds a resolved step across
  an unrelated `tools/change`.

---

## 3. Plugin forms & configuration

### Three plugin forms

A plugin is a `{ name, inject?, apply }` object. The function form is the standard:

```ts
import type { Context } from '@deepseek-ai/cordis'

export const name = 'my-tool-plugin'
export const inject = ['tools']
export function apply(ctx: Context, config: Config) {
  // ctx.tools is ready here
}
```

Object form exports that literal. Service-class form extends `Service` when the
plugin provides a new service. Declare the added `ctx` property with
`declare module '@deepseek-ai/cordis'`.

### Configuration with Schemastery

Accept configuration from `cordis.yml` via Schemastery (`@deepseek-ai/schemastery`). Export both a TypeScript `interface Config` and a same-named `Config` schema. Cordis requires a Standard Schema implementation:

```ts
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'

export const name = 'my-plugin'

export interface Config {
  greeting: string
  timeoutMs: number
  mode?: 'fast' | 'accurate'
}

export const Config: Schema<Config> = Schema.object({
  greeting: Schema.string().default('Hello'),
  timeoutMs: Schema.number().default(30000),
  mode: Schema.union(['fast', 'accurate']).default('fast'),
})

export function apply(ctx: Context, config: Config) {
  // config is validated at load time; invalid values fail the load loudly
}
```

- **No hardcoded tunables:** Anything two deployments might set differently must be a configuration field.
- **HMR aware:** Configuration edits reload the plugin via `@deepseek-ai/dsh-hmr`. Old effects and event listeners are automatically disposed before the new configuration applies.

---

## 4. The event system & modes

Events communicate across plugins. Cordis supports four execution modes on `ctx`:

1. **`ctx.emit(event, ...args)` — broadcast:** Every listener runs synchronously. Return values are ignored.
2. **`ctx.bail(event, ...args)` — short-circuit:** Listeners run in order. The first value other than `null`, `false`, or `undefined` stops execution and becomes the return value.
3. **`ctx.serial(event, ...args)` — ordered async execution:** Listeners run sequentially in registration order, awaiting promises. The first value other than `null`, `false`, or `undefined` stops execution.
4. **`ctx.waterfall(event, ...args, fallback)` — pipeline transformation:** Each listener receives a `next()` callback wrapping downstream handlers. **Calling `next()` is mandatory** to delegate downstream. Omitting it intentionally short-circuits the pipeline:
   ```ts
   ctx.on('my-plugin/transform', async (input, next) => {
     const downstream = await next()
     return downstream.trim()
   })
   ```

### Cordis events vs Session events

- **Cordis events** (`namespace/action`) live on `ctx`: `agent/created` (serial); `agent/disposed`/`agent/status`/`agent/paused`/`agent/resumed` (emit); `agent/pre-step`/`agent/request`/`agent/request-finish`/`agent/turn-stopping`; `session/created`/`session/disposed`/`session/event` (emit) and `session/flush` (parallel); `tools/pre-execute`/`tools/execute`/`tools/post-execute` (waterfall) and `tools/result`/`tools/change` (emit).
- **Durable session records** (`turn/*`, `step/*`, `tool/call`, `tool/result`, `compaction/*`) are not Cordis events. Observe them by listening to `session/event` and inspecting `event.type`.

### 0.4.x surface delta

- **Unload:** `Fiber.signal` aborts when unloading starts; `fiber.task()` delays effect disposal until the task settles; async effect disposers are awaited. Keep cleanup baseline-compatible when the repo still pins 0.2.x.
- **Events:** 0.4 renames `agent/request-error` → `agent/request-finish` and adds `agent/paused`/`agent/resumed`; `ctx.on`/`ctx.once` options take an `EventOptions` object (boolean `prepend` shorthand removed).
- **Services:** associated service keys use `:`; timer service is `std:timer` (`ctx.std.timer`; helpers require inject `std:timer`), while 0.2's base mounts the same timer plugin as `timer`.
- **Agent:** `Agent.runMaintenance(task)` runs a non-turn task from true idle; status stays `idle`, `whenIdle()` waits for it, nested/busy calls throw synchronously, and cancel/disposal aborts its signal.
- **Lifecycle truth:** `ctx.effect` cleanup runs before `agent/disposed`; `agent/disposed`/`session/disposed` are fire-and-forget notifications, not pre-detach seams. Sequence teardown work inside the effect before detach. `session/event` and `agent/status` are `emit` too.
- **HMR:** `dsh-hmr` serializes unload → load → apply; old listeners/effects are removed before the new `apply`, so in-memory throttles reset across reloads — persist them or guard single-flight.
- **FS writes:** `ctx.fs.writeText`/`writeBytes` take a required `FsWriteOptions` third argument (`{ createMode, expected? }`, integer `0o000`–`0o777`); a bare `FsWriteIntent` fails with `FS_INVALID_ARGUMENT`. Pre-0.4.1 hosts take the bare intent, so keep both shapes.

---

## 5. Shadowing a built-in (the pattern)

To replace `edit`/`read`/`write` for a session, register on the **agent's own scope** via its scoped context (`agent.ctx`).

### The five trapdoors & best practices (derived from Issue #123)

1. **The Async Effect Trap (Cordis Disposer Race):**
   Cordis *does* unwrap a promise returned from `effect` (`effect.then(safeCollect)`),
   but `collect` pushes into `_disposables` with no epoch check. If the fiber disposes
   while the promise is still in flight, the resolved disposer is stranded — a leak,
   not a failed unwrap.
   *Fix:* Keep the outer `agent.ctx.effect` synchronous and return an immediate
   cleanup closure that drains a shared `disposers` array and sets a `disposed` flag.
   Run asynchronous setup in a detached task that registers through that list.
2. **Probe before you claim. Let `agent/created` await you:**
   `agent/created` is dispatched with `ctx.serial`, which awaits listener promises
   before the agent is announced ready. Returning the probe promise is the one
   first-schema fix that works: the first turn cannot resolve a tool set until the
   policy is known.
   *Fix:* `rootCtx.on('agent/created', ({ agent }) => install(agent))`.
   Resolve the bound preset key (§2a), then register exactly once. Do **not**
   register-then-reconcile (§2b). On a pre-0.2.2 host that forces a synchronous
   claim, keep the claim stable for the session and never remove it. A permanent
   refusal beats `UNKNOWN_TOOL`. Race the probe with a timeout and fail open to
   the unconditional set, so a hung scope read cannot wedge agent creation.
3. **Per-Step Fault Isolation:**
   `NamedEntries.insert` throws when a name collision occurs in the same scope layer. If registrations run in an unhandled linear chain, a collision on `edit` will abort all downstream tools (`str_replace_editor`, `undo_last_edit`, `writeHook`, self-heal watcher, and prompt guidance).
   *Fix:* Wrap every tool registration and guidance mount in an isolated `try/catch` block.
4. **Guarded Reclaim (`reclaimToolEntry`):**
   `NamedEntries` deletes by name. Its insertion undo is the sanctioned removal
   path. Deleting `layer.data` bypasses effect ownership and emits no `tools/change`,
   and a stale peer disposer can later delete your healed entry by the same name.
   *Fix:* Prefer the host's in-place replace seam when it exists (the pinned
   0.2.2-rc.5 host has none). Otherwise reclaim
   only on a proven collision, verify identity after the write, and accept that a
   name-based disposer is a time bomb. Never delete a name you do not own just
   because it is occupied.
   The `installed` WeakSet is per-`apply`. An HMR re-apply only dedups the new epoch.
5. **Heal absence, not disagreement:**
   Self-heal watchers must anchor to owned definition references, never a late
   `layer.get(name)` snapshot. But when a *different* definition answers the name,
   a same-turn replace invalidates every step that already resolved (§2b). Heal
   `undefined` eagerly. For a live foreign definition, log `builtin` and wait for a
   step boundary unless you own the name.
   A heal decision compares the *definition* — a 0.2.2 registration record unwrapped —
   against the owned definition, and skips the write when the visible definition is
   already ours (§2b shape rule).

### The Canonical Installation Pattern

Sketch, not copy-paste: helper symbols resolve in reference §11. Completion
criterion: your listener returns a promise and the first turn resolves only
admitted names.

```ts
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeOf, scopeParentOf } from '@deepseek-ai/dsh-scope'

// agent/created is serial: the first turn waits for this promise.
export async function installAgentTools(rootCtx: Context, agent: Agent): Promise<void> {
  const presetKey = scopeParentOf(scopeOf(agent.ctx))
  const toolset = await withTimeout(
    presetKey === undefined ? UNCONDITIONAL_TOOLSET : resolveToolset(rootCtx, presetKey),
    2_000,
    UNCONDITIONAL_TOOLSET, // fail open; never wedge announce
  )

  agent.ctx.effect(() => {          // synchronous effect (trapdoor 1)
    registerOnce(agent, toolset)    // read + admitted mutating tools; no reconcile
    mountGuidance(agent, toolset)   // same turn; conditional text
    return teardown
  })
}
```

The full pattern — imports, `INACTIVE_EFFECT` handling, `renderDefault()`, the timeout
helper, and the teardown list — is in
[reference/preset-tool-runtime.md §11](reference/preset-tool-runtime.md#11-canonical-installation-pattern-full).
The order is the point: probe the bound key → await → install effect → register once
→ guidance in the same turn.

The listener must return the promise: `rootCtx.on('agent/created', ({ agent }) => installAgentTools(rootCtx, agent))`
(the dispatcher awaits it). The full pattern wraps `agent.ctx.fiber.assertActive()` in
a try/catch. If the agent disposed during the probe, do not install.

### Probing and Context Resolution

- **Three different questions, three different keys:**
  - `tools.get(name, agent)` — what this agent sees now (own layer + inherited,
    restrictions applied). It includes your own claims. It is not a composition query.
  - `tools.get(name, presetKey)` — what the agent's **bound preset generation**
    registers. This is the policy query. `presetKey = scopeParentOf(scopeOf(agent.ctx))`.
  - `tools.schemas(scope, toolSet)` / `systemPrompt.assemble(assembleContextFor(agent))`
    — the model-facing step view. Pass `{ agent, scope: agent, toolSet }`. Without
    `scope`, assembly is the global view.
- **`get` takes the step `toolSet` third:** `tools.get(name, scope, toolSet)` answers
  the step's admitted view. Omit it only to inspect registered definitions.
- **Render guidance conditionally:** `text: ({ scope, toolSet }) => tools.get(name, scope, toolSet) ? ... : ''`.
  A static string outlives the tool it describes.
- **Declare `inject` for every service touched:** Cordis refuses property access to undeclared services (`cannot get property "fs" without inject`). List `tools`, `systemPrompt`, and `fs` in the plugin's `inject` export.
- **Resolve host-plane services on `rootCtx`, not `agent.ctx`:** The agent's fiber chain does not inherit your plugin's `inject` declarations. `agent.ctx.fs` throws even when declared. Use `rootCtx.fs` and pass per-call session state (`exec.agent.session.header.cwd` or `workingDirectory.get(session)`) through tool arguments.

---

## 6. System prompt section order

Assembly merges every layer's sections and concatenates them in ascending `order`:

- **The bands are convention, not enforcement.** Harness identity is `-1000`, persona prefix `0`, plan policy `500`, team policy `600`, PTC-only `800`, file reference `900`. Tool guidance spans `1000–3100`, SDK `5000`, structured output `9900`.
- **Do not hard-code band numbers:** Call `ctx.systemPrompt.getSectionOrder('TOOL_READ')` to get the installed build's slot (`TOOL_BASH` 1000, `TOOL_READ` 1100, `TOOL_WRITE` 1200, `TOOL_EDIT` 1300, `TOOL_GLOB` 1400, `TOOL_GREP` 1500, … in `0.2.x`). Always provide a static fallback for registries predating the API.
- **Tie-breaks:** Equal `order` values tie-break deterministically by section name.

### Prompt/dispatch co-atomicity

- Register sections in the **same synchronous turn** as their tools, from the same
  `toolset` decision. A section that outlives its tool advertises a call that
  dispatch will reject.
- Use conditional text (`text: ({ scope, toolSet }) => ...`) even when the tool is
  installed. A preset switch or a peer takeover can remove it later.
- Tool **providers** concatenate. A second provider cannot replace the catalog.
  If you contribute schemas, filter by `toolSet` and `knownNames`, or you will
  advertise duplicates.
- `tool:undo_last_edit` has no central band. Use `TOOL_EDIT + 10` or a static
  fallback. Always `getSectionOrder` inside a try/fallback.

---

## 7. The fs event gate & sandbox policy

`ctx.fs` is the only sanctioned mutation seam (sandboxed and remote backends implement it. Raw `node:fs` bypasses them). Calling `fs.writeText` alone is **not enough** — the `fs-observation-policy` derives write/edit guards from two events:

- **`fs/write-intent`** — single-slot waterfall. Answers `createIfAbsent` / `replaceIfVersion` at the observed version.
- **`fs/observed`** — fire-and-forget emit recording the version just read or written, keyed by session.

A mutating tool MUST execute: **resolve → waterfall → mutate → emit**:

```ts
const target = await ctx.fs.resolve(path, { cwd, signal })
const intent = await ctx.waterfall('fs/write-intent', target, exec, () => undefined)
const outcome = await ctx.fs.writeText(target, content, intent, signal, sandboxPolicy)
ctx.emit('fs/observed', target, { kind: 'present', version: outcome.version }, exec)
```

### The sandbox policy

In confined deployments (`@deepseek-ai/dsh-fs-sandbox`, reported by `ctx.fs.sandboxMode`), mutations are fenced by policy:

1. **Resolve per-call policy with the session:** `sandboxPolicy.resolve({ session: exec.agent.session })`. Omitting it falls back to the deployment default root, denying edits inside session workspaces under `workspace-write`.
2. **Pass policy as 5th argument:** Pass to `ctx.fs.writeText(..., sandboxPolicy)`.
3. **Advertise escalation fields in tool schema:** When `ctx.fs.sandboxMode` is defined, expose `sandbox_permissions` (enum of `ESCALATION_TARGETS`) + `justification` in parameters so denials can escalate through `ctx.approval`.
4. **Map `FS_SANDBOX_DENIED`:** Map onto `[sandbox: file access denied under <mode> mode]` with same-turn escalation hints.

---

## 8. Tools DSL & content blocks

Register tools with `ctx.tools.register(defineTool({ ... }))`.

- **Parameters Schema:** Uses unified value-schema DSL (string, number, integer, boolean, array, object, oneOf). Array nodes support `items` only (**no `minItems`/`maxItems`**. Validate cardinality in `execute`). In objects, each property specifies `required: true|false` and top-level `additionalProperties: false` is required.
- **`execute(args, exec)`:** `exec.signal` is cancellation. Live directory is read via `ctx.workingDirectory.get(session)` (with fallback to `exec.agent.session.header.cwd`).
- **Canonical Output & Render:** `output.schema` declares the canonical JSON structure returned by `execute`. `output.render(_args, value)` maps it to model-facing `ContentBlock[]`:
  ```ts
  output: {
    schema: {
      type: 'object',
      properties: {
        text: { type: 'string', required: true },
        warning: { type: 'string' },
      },
      additionalProperties: false,
    },
    render: (_args, value) => [
      { type: 'text', text: value.text },
      ...(value.warning ? [{ type: 'text', text: value.warning }] : []),
    ],
  }
  ```
- **File Content vs Warnings:** **Never concatenate warnings/footers into normalized file text.** A warning inside hash-anchored lines becomes editable file content and breaks line-identity tracking. Return warnings out-of-band and split them in `render`.

---

## 9. Bundles, packaging & installation

- **Bundle:** An npm package declaring `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`. The patch is a YAML array of plugin rows (`- insert: [{ id, name }]`).
- **Compatibility range:** Declare supported DSH versions in `package.json` under `"engines": { "dsh": ">=0.2.0 <0.3.0" }`.
- **Profile:** `$DSH_HOME/profiles/<name>/package.json` declares `"dsh": { "profile": { "bundles": [...] } }`. Managed via `dsh plugin --profile <name> add <pkg>`.
- **Loading Order:**
  1. Bundle patches in `bundles` list order (`@deepseek-ai/dsh-base` first).
  2. Profile's own `cordis.patch.yml`.
  3. Machine-level `$DSH_HOME/cordis.patch.yml`.
  4. `--patch <path>` command-line overlays.
- **Git-hosted packages:** Ship a `prepare` script that compiles `src/` → `lib/`. On pnpm ≥10, grant `allowBuilds` approval.

### Local verification gotcha

pnpm's content store keys by `package@version`. Running `dsh plugin add <same-version.tgz>` reports "added 0" and serves **stale** cached bytes if only file contents changed. When testing locally:
- Either bump the version between iterations (`0.2.0-rc.0` → `0.2.0-rc.1`), or
- Force re-extraction: `rm -rf node_modules/<pkg> && pnpm install --force`.
- Note: `--dump-config` only displays host-plane rows. It does not boot agents or run `agent/created` hooks. Always test in a live throwaway profile.

---

## 10. Preset tool policy: declare, don't infer

Presence probing answers "what does this preset register", not "should I install".
Two presets are indistinguishable to `tools.get`:

- a **read-only** preset (`tool-fs` with `edit: false`) — keep the mutating tool out.
- an **adopter** preset that removed the built-in edit so this plugin owns editing.

Both present as "edit absent". `read` being unconditional makes the asymmetry worse.
Do not tune the probe (e.g. "all-declined means failure"). That flips which preset
breaks. Provide an explicit channel: plugin config
`toolPolicy: 'shadow' | 'provide'`, a preset-level opt-in field, or a
user-facing "let this plugin provide edit" switch. Default to `shadow` (current
ADR-0032 behavior). `provide` is the deliberate adoption path. Record the decision
in an ADR, not in a probe heuristic.

## Pre-flight checklist

- [ ] I probed the **bound generation key** (`scopeParentOf(scopeOf(agent.ctx))`), not the preset id.
- [ ] My `agent/created` listener **returns the probe promise**, so the first schema is final.
- [ ] I register each name **exactly once** and never reconcile it mid-session.
- [ ] I never rely on an execution guard for a name dispatch may not resolve.
- [ ] Self-heal restores **absence**, not a live foreign definition.
- [ ] Guidance is conditional and registered in the same turn as its tool.
- [ ] A preset switch (`agent-preset/selected`) re-probes before the first turn.
- [ ] My policy is explicit (`shadow`/`provide`), not inferred from presence.
- [ ] Host services come from `rootCtx`. Agent registrations from `agent.ctx`.
