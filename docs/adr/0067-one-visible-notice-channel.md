# ADR-0067 — One visible notice channel for every plugin diagnostic

Date: 2026-12-13

## Status

Accepted (fix for #354). Related: [ADR-0032](0032-install-consults-preset-tool-policy.md) (the
per-agent install record whose line projects through the channel) and
[ADR-0066](0066-inactive-row-health-probe.md) (the inactive-row health warning, which now imports
the leaf directly).

## Context

A real 0.2.2 boot prints nothing for `ctx.logger.warn`. #341 and #353 moved two classes of notice —
the per-agent install record and the inactive-row health warning — to `console.warn` and left every
other plugin diagnostic on the host root logger. The operator therefore saw two kinds of line and
silence for the rest: the self-heal state, the write-hook faults, the preset-probe fallbacks, the
guidance lines, and the registration/reclaim lines never reached stderr at all.

The plugin also warned from both channels at once. Store, config, lease, snapshot, mutation, and
read modules called `console.warn` directly at scattered sites, so the visible channel had no single
owner: fixing one diagnostic's visibility said nothing about the next one, and a reviewer could not
tell from a module whether its line was reachable.

Two smaller defects followed from that split. Diagnostics carried the host logger through plumbing —
`SelfHealOptions.rootCtx`, a `rootCtx` parameter on `registerWriteHook`, a `logger` option and
`LoggerChannel` type on `reclaim.ts`, a `logger` field on `PresetProbeHost`, and five
`(message) => rootCtx.logger.warn(message)` reporters at the install sites — so every module that
wanted to speak needed a channel threaded through its signature. And nothing pinned the rule, so a
new site could quietly choose the silent logger again.

## Decision

1. **One leaf sink owns the visible warning channel.** `src/notice-channel.ts` exports
   `emitPluginNotice(...values: unknown[]): void`. Its body is `console.warn(...values)` inside a
   `try`/`catch` that swallows a throwing or absent console, so observability can never fail a
   caller. It imports nothing local, so any module may use it without an import cycle.
2. **Every plugin diagnostic routes through it.** The converted classes are the install record, the
   health row, the self-heal state line and its failure line, the write-hook pre-execute guard fault
   and the post-execute auto-read failure, the five preset-probe fallback notices
   (`probe-failed` twice, a missing `agentPresets` service, a preset-free composition, a missing
   tool registry), the guidance resolution and malformed-override lines, the guidance registration
   and its failure line, the per-tool registration and reclaim lines, store attach/detach, the
   janitor, the hasher warm-up, config and guidance materialization, and the dispose lines. The
   previously scattered direct `console.warn` sites in `store-lifecycle`, `store-config`,
   `store-adoption`, `store-tenancy`, `hash-store`, `snapshot-store/{vacuum,txn,lineage-store}`,
   `session-view`, `lease-source`, `mutation`, `cut-repair`, `tool-read`, and `agent-store` route
   through the leaf too.
3. **The host logger never carries a plugin diagnostic.** The plumbing that existed only to reach it
   is deleted: `rootCtx` from `SelfHealOptions`, the `rootCtx` parameter of `registerWriteHook`, the
   `logger` option and `LoggerChannel` type from `reclaim.ts`, the `logger` field from
   `PresetProbeHost`, and the five reporters at the install sites. `agent-store.ts` defaults its
   attach reporter to the sink, so a caller that wants a diagnostic gets the visible channel unless
   it says otherwise.
4. **Message text is byte-identical at every site.** One line per event, no merge and no split, so
   existing message pins and grep habits survive the move and a reader comparing a log line to the
   source finds the same words.
5. **The install record delegates; the health row imports the leaf.** `src/install-diagnostics.ts`
   keeps its install-record API and its `fallback` field, and `emitInstallNotice(message)` now calls
   `emitPluginNotice(message)`. `src/health.ts` imports the leaf directly so its own line does not
   route through `emitInstallNotice`, while it still reads the record from `install-diagnostics.ts`
   (`installDiagnosticFor` / `isInstallRowActivated`) — that read dependency is deliberate and pinned.
6. **The probe-fallback lines are kept.** The redundancy is deliberate: the record's `fallback`
   field is only a code (`"probe-failed"`, `"preset-free"`, …), the line explains the cause once per
   install rather than once per tool, and dropping it would leave the degradation with no
   human-readable explanation anywhere.
7. **The allowlist is empty.** `src/notice-channel.ts` is the only file allowed to call
   `console.warn` directly; every other site calls the leaf. There is no per-path exemption to keep
   in sync.
8. **`console.error` is out of scope.** The existing `console.error` sites are pre-existing internal
   crash traces, not the plugin notice channel. They are unchanged, and no new one may be added.

## Consequences

- Every plugin diagnostic is visible: on a real 0.2.2 boot a degraded install, a healed takeover, a
  guarded `write`, a guidance fallback, and a store failure all print to process stderr. Silence now
  means the plugin had nothing to report.
- One line per event stays one line. The channel changes the destination, not the text or the
  cardinality, so existing log expectations keep working.
- The leaf is import-cycle-free by construction: it has no local imports, so modules that sit below
  each other in the dependency graph can both use it without ordering concerns.
- The rule is grep-able. `rg "console\.warn" src/` returns one file; a second hit is a defect, not a
  style question.
- The rule is pinned. `test/arch/warning-channel.test.ts` fails if a site returns to a host logger or
  a second `console.warn` appears, and per-class console-capture pins assert that each diagnostic
  class actually reaches the captured channel.
- No tool, store, config, or guidance behavior changed. The machine-readable install record stays the
  in-process contract of record (ADR-0032); the channel carries its projection and nothing more.
- Two pre-existing shapes are now merely visible and stay unchanged. A reclaim `logger?.warn` used to
  throw into `installAgentTools`' register catch and produce a second line; the sink swallows the
  throw, so one reclaim event is one line. The self-heal state line can repeat per `tools/change`
  while backing off (`self-heal.ts`), one line per transition; that is the existing shape, not a new
  flood.

## Alternatives considered

- **Keep the sink inside `install-diagnostics.ts`.** Rejected: store, config, lease, and snapshot
  modules would then import an install-record module to emit an unrelated notice, and
  `install-diagnostics.ts` imports the probe-fallback type from `preset-toolset.ts`, so that type
  import would sit on the import graph of every store module. A leaf with no local imports avoids
  both the coupling and the cycle.
- **Fall back to the host logger, then `console.warn`.** Rejected: the host channel is silent on a
  real boot, so a fallback would produce no visible difference in the case that matters, and two
  paths cannot be pinned by one arch guard — a site could keep the silent branch and still pass.
- **Drop the redundant probe-fallback lines.** Rejected: the record carries a code, not a sentence.
  The line is the only human-readable explanation of a degraded install, and it fires once per
  install rather than once per tool, so it costs one line.

## Downstream records

- `src/notice-channel.ts` — the leaf: `emitPluginNotice`, the only direct `console.warn` in the tree.
- `src/install-diagnostics.ts` — the per-agent install record; `emitInstallNotice` delegates.
- `src/health.ts` — the inactive-row warning; imports the leaf directly.
- `src/self-heal.ts`, `src/write-hook.ts`, `src/reclaim.ts` — the host-logger plumbing deletion and
  the converted state, fault, and reclaim lines.
- `src/preset-toolset.ts` — the five probe-fallback notices; `PresetProbeHost` no longer carries a
  logger.
- `src/agent-store.ts`, `src/index.ts` — the install-site reporters, and the attach reporter that
  defaults to the sink.
- `test/arch/warning-channel.test.ts` — the source-level pin plus the per-class console-capture pins.
