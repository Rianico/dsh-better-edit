# Janitor maintenance pass and notice

A `read` opens the throwaway workspace's central store; when the agent next
goes idle, the per-store janitor pass (`src/janitor-lifecycle.ts`,
`src/store-janitor.ts`) sweeps expired rows in bounded batches, stamps
`meta.janitor_last_run_ms`, and — only when it did observable work — writes
one notice to the server log via `console.warn`
(`src/notice-channel.ts:emitPluginNotice`). The user never calls it
directly; the observable surface is the store state plus that one line.
Coverage source: release range #394/#397 (janitor pass #390/#391, lifecycle
wiring #392, contained notice #367/#391); unit pinning lives in
`test/core/janitor-lifecycle-392.test.ts` — this recipe proves the wiring in
the real built plugin instead.

## Sub-features

- `janitor-idle-pass` — after a turn ends (agent/status → idle, claimed
  through `Agent.runMaintenance()`), a due pass runs off the tool hot path.
- `janitor-expired-undo` — `file_undo` rows with `updated_at` older than
  `now − undo_ttl_s` (default 604800s) are deleted in batches of
  `janitorBatchSize` (default 64).
- `janitor-stamp` — a completed pass writes `janitor_last_run_ms` to the
  store `meta` map before the deep check; the stamp is the throttle and the
  dedupe across reloads. Off/throttled/in-flight/failed runs never stamp.
- `janitor-notice` — exactly one line when observable work happened, e.g.
  `dsh-better-edit: janitor pass deleted expiredUndo=1; compaction=below-threshold bytesBefore=208896`.
  A clean no-op pass is silent (no line at all).

## How to get to it (user POV)

- Launch the rig with the janitor due immediately, from the repo root:
  `DSH_BETTER_EDIT_STORE_JANITOR=on DSH_BETTER_EDIT_STORE_JANITOR_INTERVAL_MS=1 scripts/e2e-live.sh up`
  (see [SKILL.md](../SKILL.md) Launch; readiness is the printed rig URL plus
  `doctor: OK` from `.agents/skills/verify-dsh-better-edit/scripts/doctor.sh`).
- In the web UI, open a new session in workspace `dsh-e2e-live-ws` and send:
  "Read /tmp/dsh-e2e-live-ws/notes.txt with the read tool and tell me the
  first line you see." The `read` opens/creates the central store under
  `$DSH_HOME/plugins/dsh-better-edit/runtime/<name>-<hash8>/`.
- Between turns, outside the browser, seed one expired row with the helper
  (SKILL.md Helpers, `seed` subcommand) and record before/after `status`.
- Send a second turn in the same session: "Read
  /tmp/dsh-e2e-live-ws/notes.txt again with the read tool and tell me the
  first line you see." When that turn ends the agent goes idle and the pass
  runs; poll with the helper `wait-notice` subcommand.
- Preconditions: no rig already up (`.tmp/e2e-live/url` absent), port `18761`
  free, `pnpm`/`python3`/`ego-browser` on `PATH`, a dsh model credential
  exists, and the helper `status` before seeding shows `seeded_count: 0`
  and `other_expired_undo_count: 0`.

## Driving it with ego-browser

Exact snippets are in [SKILL.md](../SKILL.md) Drive (round 1 creates task
space `verify janitor maintenance`, round 2 reuses it with
`useTaskSpace`). Selectors used, all observed live: Preview Notice dialog
`[role=dialog]` dismissed via `loc=role:button[name="Continue"]` (poll up to
20s — it can mount more than 10s after `waitForLoadState` and re-check before
each interaction; while present the composer is `inert` and Send is `disabled`);
workspace row `div[role=treeitem][data-row-key^="workspace:"]` containing
`dsh-e2e-live-ws`; hover that row before clicking
`button[aria-label="New session in dsh-e2e-live-ws"]` (zero-sized until hover);
composer `[role=textbox][contenteditable="true"]`; toolview marker
`[data-dsh-better-edit-view]`; expansions `button[data-turn-process]` and
`[data-process-activity]`.

- **Turn 1.** Wait for ≥1 `[data-dsh-better-edit-view]`. Pass: one card
  `{"view":"read","visible":true,"text":"text/tmp/dsh-e2e-live-ws/notes.txt1alpha2beta3gamma"}`.
  Save `turn1-dom-markers.json`, `turn1-snapshot.txt`, `turn1.png`.
- **Idle pass 1 (outside browser).** Run
  `python3 $SKILL_DIR/scripts/janitor_e2e.py wait-stamp --timeout 30`.
  Pass: exit 0, `janitor_last_run_ms` present and different from the
  pre-turn-1 `status` stamp (proves `INTERVAL_MS=1` reached the server;
  default would throttle for 24h), and `grep "janitor pass" .tmp/e2e-live/server.log`
  finds nothing (silent no-op).
- **Seed (outside browser).** Run `…/janitor_e2e.py seed`, then `… status`.
  Pass: one upsert printed (`session_id=janitor-e2e-seed`, `path=<realpath>/notes.txt`,
  `updated_at=0`), `seeded_count` 0 → 1, `file_undo_total` +1, stamp
  unchanged from the seed output. Side effect is confined to the
  `.wsPath`-matched throwaway DB (`hash-store-v13.sqlite`).
- **Turn 2.** Same session; record the card count first, send the second
  prompt, wait for the count to increase (1 → 2 in the proving run). Save
  `turn2-dom-markers.json`, `turn2-snapshot.txt`, `turn2.png`.
- **Idle pass 2 (outside browser).** Run
  `…/janitor_e2e.py wait-notice --timeout 60 --since-stamp <stamp-from-seed-output>`.
  Pass: exit 0 with `seeded_count: 0`, `file_undo_total` back to the
  pre-seed value, stamp changed, `notice_count: 1`, and the single notice
  line matches
  `dsh-better-edit: janitor pass deleted expiredUndo=1; compaction=<reason> bytesBefore=<n>`
  (proving run: `compaction=below-threshold bytesBefore=208896`; reason and
  byte count vary with store size). Cross-check with
  `grep -n "janitor pass" .tmp/e2e-live/server.log` (exactly one line) and a
  `status` re-run a few seconds later (still `notice_count: 1` — later
  passes delete nothing and stay silent).
- **Proof set.** `up.log`, `doctor.log`, `status-before-turn1.json`,
  `status-after-turn1.json`, `seed.json`, `status-seeded.json`,
  `turn1-*`, `turn2-*`, `status-after-turn2.json`, `status-final.json`,
  `status-final-recheck.json`, `janitor-notice.lines`, `server.log` — all
  under `.tmp/verify-janitor-maintenance/<run-id>/`, then Cleanup in
  SKILL.md (`task.finish`, `scripts/e2e-live.sh down`, helper
  `cleanup-store --evidence-dir <dir> --yes`); evidence must survive and
  `locate` must fail afterwards.

## Gotchas

- **Seeding races the first idle pass.** Seed only after `wait-stamp`
  reports turn 1's pass done; seeding earlier lets that pass delete the row
  before the "before" evidence exists, and the second turn then proves
  nothing.
- **Dialog timing.** Checking for `[role=dialog]` once right after load
  races the mount: observed `Send message` click failing with "none can
  receive input; element is hidden or inert" and an empty composer even
  after a 10s poll. Poll up to 20s, dismiss again before each interaction,
  and use the 3-attempt fill/send loop (wait for composer visible + not
  inert + prompt text present + `!b.disabled` before clicking Send).
- **Marker count is not completion.** A `[data-dsh-better-edit-view]` card
  appears before the reply finishes; the pass runs at the following idle
  boundary. Always poll `wait-stamp`/`wait-notice` outside the browser
  instead of sleeping in-page.
- **The central store persists across rig runs.** `scripts/e2e-live.sh down`
  removes the profile and workspace but not
  `$DSH_HOME/plugins/dsh-better-edit/runtime/`. A stale row from an older
  run that is already past the 7-day TTL would make the notice
  `expiredUndo=N` with N > 1 through no fault of this run — hence the
  `other_expired_undo_count: 0` precondition, and the helper
  `cleanup-store` step in Cleanup (refuses without `--yes` and a non-empty
  evidence dir; refuses while any process LISTENs on the rig port —
  `--port`, default `$DSH_E2E_PORT` or `18761`, via
  `lsof -ti tcp:<port> -sTCP:LISTEN` — so a still-live server's store is
  never removed under it; always re-checks `.wsPath` before removing).
- **`bytesBefore` and the compaction reason are not fixed.** Small stores
  report `compaction=below-threshold`; assert only the
  `deleted expiredUndo=1; compaction=` prefix and the counts around it.
- **Store DBs are disposable caches.** Deleting the matched runtime dir is
  safe by design (rebuilt on next `read`); the helper never touches any
  other runtime dir, profile, or the evidence artifacts.
- **Env vars do not survive into the ego Node runner.** Read
  `.tmp/e2e-live/url` from disk with an absolute repo path, and export the
  janitor vars for the `e2e-live.sh up` shell invocation (the server child
  inherits them from the script process).
