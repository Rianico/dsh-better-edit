# Corrupt-store quarantine and rebuild

A central store corrupted on disk at open time is quarantined beside the
live DB and rebuilt fresh, so the user's next `read` succeeds instead of
failing on a dead database (`src/hash-store.ts:openStore`,
`src/store-corruption.ts:isCorruptionError`, `src/store-tenancy.ts`).

## Sub-features

- `recovery-read` — after corruption + restart, a fresh-session `read` of `notes.txt` succeeds and renders the `read` toolview card with the seeded lines.
- `recovery-quarantine` — the corrupt main DB survives as `hash-store-v13.sqlite.corrupt-<suffix>` beside the store, with at least one sidecar sibling (`-wal`/`-shm`/`-journal`) in the same `.corrupt-<suffix>` group; no stale fixture sidecar remains at the original sidecar name.
- `recovery-rebuild` — a fresh `hash-store-v13.sqlite` exists with a SQLite header and `PRAGMA quick_check` = `ok`, and the server log shows the rebuild path (`Hash store failed to open, rebuilding:`) with no `did not activate`/`ValidationError`.
- `recovery-restart` — the same throwaway profile (`dsh-e2e-live`) comes back on port `18761` with a fresh log/url/pid. Post-restart doctor truthfulness: accept `doctor: OK` only when it actually prints (client fds drained); otherwise record its exact output and prove ownership via helper `status` (`tracked_pid_alive`, `listener_owned_by_tracked`, `listen_pids`). The pre-turn-1 `doctor: OK` remains mandatory.

## How to get to it (user POV)

- A user with a live throwaway profile whose central store file is damaged on disk while the server is stopped, then restarts the server and opens a new session in `/tmp/dsh-e2e-live-ws`.
- From the chat, the user asks the agent to `read` `/tmp/dsh-e2e-live-ws/notes.txt`; the read goes through quarantine + rebuild transparently and returns the anchored rows.

Preconditions: rig up and `doctor: OK` ([SKILL.md](../SKILL.md) Launch/Doctor);
`notes.txt` holds the seed lines `alpha`, `beta`, `gamma`; a first read has
already created the central store.

## Driving it with ego-browser

Preconditions:

- No rig is running (`.tmp/e2e-live/url` absent); port `18761` is free.
- `pnpm`, `npx`, `python3`, `lsof`, and `ego-browser` are on `PATH`; a dsh model credential exists.
- Evidence dir `$EV` created and run id recorded, per [SKILL.md](../SKILL.md) Launch.

- **Launch.** Run `scripts/e2e-live.sh up`; pass when the [Launch](../SKILL.md) criteria hold. Save the output to `$EV/up.log`. Run `.agents/skills/verify-dsh-better-edit/scripts/doctor.sh`; save it to `$EV/doctor-before.log`. Pass: `doctor: OK`.
- **Turn 1 (creates the store).** Drive the round-1 snippet in [SKILL.md](../SKILL.md): poll up to 20s for the Preview Notice (`[role=dialog]`, it can mount more than 10s after load), dismiss it via `loc=role:button[name="Continue"]`, hover the `dsh-e2e-live-ws` row so `button[aria-label="New session in dsh-e2e-live-ws"]` has nonzero width, click it, then use the 3-attempt fill/send loop (composer visible and not `inert`, prompt text present, `button[aria-label="Send message"]` enabled) to send `Read /tmp/dsh-e2e-live-ws/notes.txt with the read tool and report the exact lines you see.` Pass: a visible `read` card, session text with the three seeded lines. Save `dom-markers-turn1.json`, `snapshot-turn1.txt`, `read-before-corruption.png`.
- **Locate.** Run `python3 $SKILL_DIR/scripts/store_recovery.py status --evidence-dir $EV`. Pass: `ok: true`, the DB is the `.wsPath`-matched `hash-store-v13.sqlite` with `is_sqlite_header: true` and `db_quick_check: "ok"`.
- **Stop.** Run `python3 $SKILL_DIR/scripts/store_recovery.py stop --evidence-dir $EV`. Pass: `ok: true`, `remaining_listeners: []`, `profile_preserved: true`, `workspace_preserved: true`. The port is now free; profile and workspace still exist.
- **Corrupt.** Run `python3 $SKILL_DIR/scripts/store_recovery.py corrupt --evidence-dir $EV`. Pass: `ok: true`, `post_db.is_sqlite_header: false`; `pre-corrupt.json` holds the pre-state listing/hashes plus `natural_sidecars_present`, and `post-corrupt.json`'s `sidecar_fixture` records fixture vs natural (natural sidecars kept, or a garbage `-shm` fixture created when none was present). No sidecar is removed before restart. The helper refuses to run while anything listens or the match is missing.
- **Restart.** Finish the turn-1 task space (`task.finish({ keep: [] })`), then run `python3 $SKILL_DIR/scripts/store_recovery.py restart --evidence-dir $EV`. Poll `lsof -ti tcp:18761` until only the listener pid remains, then run `.agents/skills/verify-dsh-better-edit/scripts/doctor.sh` (save to `$EV/doctor-after-restart.log`). Pass: restart `ok: true` with a new pid/url, and either `doctor: OK` printed once drained, or — if ego client fds outlast the poll and doctor prints its pid-mismatch line — that exact output plus a helper `status` snapshot proving ownership (`status-post-recovery.json`: `tracked_pid_alive: true`, `listener_owned_by_tracked: true`, `listen_pids` naming the tracked-owned `LISTEN`-filtered listener); rerun doctor once drained and record its output then too. Never claim an unconditional post-restart `doctor: OK`. The pre-restart log is preserved as `$EV/server-before-restart.log` — see Gotchas.
- **Turn 2 (reopens the store).** In a new task space (`createTaskSpace("verify store recovery 2")`), re-read `.tmp/e2e-live/url`, `goto` it, and run the same 20s dialog poll / `dismissDialog()` / hover / 3-attempt fill/send loop from the full round-2 snippet in [SKILL.md](../SKILL.md); wait up to 120s for `[data-dsh-better-edit-view]`, then reveal the cards and save artifacts. Pass: a visible `read` card carrying `alpha`, `beta`, `gamma`, and `HASH│content` rows in the session text. Save `dom-markers-turn2.json`, `snapshot-turn2.txt`, `read-after-recovery.png`, and copy `notes.txt` to `$EV/notes.after.txt` (still matches the seed by `shasum -a 256`).
- **Check.** Run `python3 $SKILL_DIR/scripts/store_recovery.py check --evidence-dir $EV`. Pass: exit `0`, `quarantined_main_present: true`, a `hash-store-v13.sqlite.corrupt-<suffix>` in `quarantine_groups` with at least one sidecar sharing the SAME `.corrupt-<suffix>` suffix (`quarantined_sidecar_present: true`, `quarantined_sidecars` non-empty), no stale fixture sidecar at the original sidecar name (`stale_sidecars_at_original_names: []`; a fresh DB's own new sidecar there is not stale), `fresh_db_info.is_sqlite_header: true`, `fresh_db_quick_check: "ok"`, `activation_failure_count: 0`. `rebuild_line_count` is recorded (see Gotchas).
- **Proof.** Confirm the four proofs agree: DOM markers + session text, quarantine artifact + fresh DB from `check`, the server-log rebuild line when present, and `notes.after.txt` matching the seed, all under `$EV`.
- **Cleanup.** New ego-browser round: `task.finish({ keep: [] })`. Then `scripts/e2e-live.sh down`, then `python3 $SKILL_DIR/scripts/store_recovery.py cleanup-store --evidence-dir $EV --yes`. Pass: port `18761` free, profile/workspace gone, matched runtime dir gone, `$EV` still present.

## Gotchas

- Two open paths quarantine: if `DatabaseSync` open itself throws a corruption error (errcode 11/24/26 or `NOTADB`/`CORRUPT`), `openStore` logs `Hash store failed to open, rebuilding:` before quarantining; if open succeeds but `PRAGMA quick_check` is not `ok`, `isHealthy` quarantines silently. The non-negotiable proof is the quarantine group + fresh healthy DB; treat the log line as reported evidence, not a hard gate, when the silent path fired.
- The corruption only bites on the next **open**. Restarting the server alone does not prove recovery — turn 2's fresh-session read is what reopens the store and triggers quarantine/rebuild.
- The helper overwrites only the `.wsPath`-matched throwaway DB. It does **not** remove sidecars before restart: natural `-wal`/`-shm`/`-journal` sidecars beside the DB are kept, and when none is present it creates a small garbage `-shm` fixture sidecar, so at least one sidecar sibling sits beside the corrupt main DB and quarantine-of-siblings (#397) is exercised. (A garbage `-wal` fixture was tried first and observed live to vanish before quarantine: `openDb`'s catch closes the failed handle, and SQLite deletes `-wal` on that close; a lone garbage `-shm` survives to quarantine time and is grouped — this is the real mechanism, not an assumption.) `sidecar_fixture` in `pre-corrupt.json`/`post-corrupt.json` records fixture vs natural; `check` asserts the quarantined group holds the main DB and that sidecar under the same `.corrupt-<suffix>`, no stale fixture sidecar remains at the original name, and the fresh DB reopens healthy (`quick_check: ok`).
- `scripts/e2e-live.sh down` does not remove the central runtime store under `$DSH_HOME/plugins/dsh-better-edit/runtime/`; skip the helper `cleanup-store` step and the corrupt DB + quarantine group leak into the user's real `DSH_HOME`.
- The Preview Notice dialog `[role=dialog]` may mount well after load (authoring run: >10s, so a 10s poll missed it and Send stayed inert); it can also remount during route changes. Poll up to 20s, dismiss before each interaction, and use the 3-attempt fill/send loop waiting for composer visible + not `inert` + prompt text present + `button[aria-label="Send message"]` enabled.
- The `New session in dsh-e2e-live-ws` button is zero-sized until its workspace row is hovered; hover the row and wait for a nonzero width before clicking (a direct click times out with a 0x0 rect on a restored session view).
- `doctor.sh` picks its listener via unfiltered `lsof -ti tcp:18761 | head -n 1`; ego's client sockets — even `CLOSED` fds lingering minutes after `task.finish` — sort ahead of the listener and make it report a pid mismatch against a healthy restarted server. Finish the browser task, poll until `lsof -ti tcp:18761` lists only the listener, then run doctor. The helper's `status`/`stop` use `lsof -sTCP:LISTEN` for exactly this reason and never treat browser client pids as listeners.
- Restart reuses the preserved profile, so `doctor.sh`'s installed-bundle hash and dump-config checks still describe the original `up`. If the profile was deleted between stop and restart, the helper refuses — rerun `scripts/e2e-live.sh down && scripts/e2e-live.sh up` instead of improvising a reinstall.
- Never point `--workspace`/`--dsh-home` at the user's own profile or stores; the recipe is only safe for the throwaway `dsh-e2e-live` profile and `/tmp/dsh-e2e-live-ws`.
