# ADR-0066 — An inactive bundle row announces itself per agent

Date: 2026-12-11

## Status

Accepted (fix for #344, split out of #341). Amended 2026-12-13 for #341: decision 4 replaces the serial-order assumption with a deferred check, and both lines are process-stderr notices. Amended 2026-12-13 for #354: both lines route through the one leaf notice channel ([ADR-0067](0067-one-visible-notice-channel.md)), which the health row imports directly.

Related: [ADR-0032](0032-install-consults-preset-tool-policy.md) (the per-agent install record
this row reads), [ADR-0057](0057-session-scoped-per-workspace-store-lifecycle.md) (the row-owned
fiber lifetime the listener rides), [ADR-0067](0067-one-visible-notice-channel.md) (the one channel
both lines print on).

## Context

`cordis.patch.yml` mounts one plugin row. When a service that row injects is absent — the #341
reproduction disables the row providing `fs` — Cordis holds the row `pending` and never calls
`apply`. Nothing in the plugin runs: no `agent/created` listener, no install record, no
`dsh-better-edit:` line. The user sees every agent silently lose `read`/`edit`/`undo_last_edit`,
and the only evidence is the host's startup activation list (`pending (waiting for service: fs)`).

A healthy install emits one `dsh-better-edit: tool set {...}` line per agent. Silence therefore
cannot distinguish "nothing to report" from "the plugin is not running". The plugin also cannot
diagnose its own absence from inside the row that its missing service keeps from loading.

Both diagnostics were originally written through `ctx.logger.warn`, which prints nothing on a real
0.2.2 boot. #341 routed them through one `emitInstallNotice` sink (`console.warn`), the channel the
plugin's other visible notices already use; #354 then gave that channel a single owner. The sink now
**delegates to one leaf**, `emitPluginNotice` in `src/notice-channel.ts` ([ADR-0067](0067-one-visible-notice-channel.md)),
and this row imports that leaf directly so its own line does not route through `emitInstallNotice`;
it still reads the record from `install-diagnostics.ts`, which is the deliberate read dependency.

## Decision

1. **A second, fs-free bundle row observes the same event.** `dsh-better-edit/health` is its own
   subpath export and its own patch row. It declares an empty `inject`, so it activates while the
   main row is still `pending`. It registers no tool, guidance section, or self-heal watcher.
2. **Absence of the install record is the signal.** The health listener asks
   `installDiagnosticFor(agent.id)`. A record means the main row installed for that agent (even a
   #345-declined `read`, because the record is written either way), so health stays silent.
   Absence means the install never happened, so health warns once for that agent id.
3. **The warning names the agent and any determinable missing service.** It lists
   `REQUIRED_SERVICES.filter((service) => ctx.get(service) === undefined)`, using the same
   `src/required-services.ts` list the main row's `inject` is built from, so the two rows cannot
   disagree about what the install needs.
4. **The health row waits for the install to settle, bounded, and never relies on listener order.**
   `agent/created` is dispatched serially, but Cordis yields between listeners and activation follows
   service readiness, so the health listener can run before the main listener. A single deferred
   check was not enough: a slow install can write the record later than one macrotask. The main row
   therefore marks its activation synchronously (`markInstallRowActivated`), and the health listener
   re-checks every 10 ms for up to 2.5 s until the record appears. The record is written
   synchronously today; 2.5 s is headroom for a future asynchronous install, not a measured budget.
   An unactivated main row has no marker, so it warns on the first check; an activated row warns
   only after the deadline. `test/arch/install-surface.test.ts` still pins the bundle's row order,
   but correctness no longer depends on it.
5. **Both rows share one in-process module instance.** `install-diagnostics.ts` keeps the record in
   a module-level map; both rows import it as a package-relative module, so the loader's module
   graph gives them the same map. No IPC, no file, no new service.
6. **One line per agent id, and only while the row lives.** A row-local `Set<string>` dedupes
   repeated `agent/created`; every settle timer is owned by a `ctx.effect` cleanup, so disposing the
   row clears the timers and a freed context can never emit a false missing-service line.

## Consequences

- An inactive main row is loud: one `dsh-better-edit: plugin did not install for agent <id>:
the bundle row is mounted but inactive (missing service: fs)` line per created agent.
- A healthy profile is unchanged: the health row emits nothing and adds no listener-visible
  behavior; the one `tool set` line per agent is still the only install line, now on process stderr.
- Both lines are notice-channel diagnostics on the process warning channel: one line per agent, text
  unchanged. The install line reaches `src/notice-channel.ts` through `emitInstallNotice`; this row's
  line calls that leaf directly. Neither line is sent to the host root logger, so a host that later
  surfaces a logger cannot double it.
- A slow but successful install stays silent: the health row waits up to 2.5 s for the record and
  drops its timers on disposal, so neither a delayed install nor a dead row can produce a false
  "missing service" line.
- The row adds no tool surface, no prompt section, and no watcher, so it cannot change the
  admitted tool catalog or a step's identity pins.
- **Disabling only the main row now warns on every agent.** The #341 workaround
  (`- id: dsh-better-edit, disabled: true`) leaves the health row active. A profile that means to
  turn the plugin off must disable both rows; an operator who leaves only the main row disabled
  gets the truthful "did not install" signal. The host has no "disabled on purpose" marker.
- The dedupe map is not cleared on `agent/disposed`, matching `installDiagnostics` (which also
  retains the last record per id). A host that reused an id for a later agent would suppress the
  second warning; ids are per session today, so this is noted rather than widened in scope.
- A row that fails to resolve the `./health` subpath fails in the loader, which the unit suite
  cannot see. The `exports` and patch pins plus `pnpm run build` emitting `lib/health.js` and
  `lib/types/health.d.ts` are the local evidence; the live E2E rig remains the release gate.

## Alternatives considered

- **Read the host's activation list from the main row.** Unavailable: the main row never activates,
  and the plugin has no loader/activation service to query.
- **Retry the install without `fs`.** Rejected by the issue's out-of-scope line: the dependency is
  real. A read/edit tool without the fs bridge would fail every call.
- **Warn from `apply` itself.** Impossible: `apply` is what does not run.
- **Use a separate process or a file the main row writes.** Rejected: the two rows already share
  one module instance in the loader's graph; a file would add ordering, permission, and cleanup
  failure modes for a diagnostic.
- **Warn on every `agent/created`.** Rejected: a resumed or re-announced agent would repeat the
  line, and the issue asks for exactly one per agent.
- **Read the record synchronously in the same dispatch turn.** Rejected: serial dispatch awaits
  between listeners, so the main listener can run after the health listener; the health row would
  still see an absent record. A deferred check is the only ordering-independent way to read it.
