---
name: verify-store-recovery
description: >-
  Live verification skill for corrupt-store open-time recovery in
  dsh-better-edit. Drives the built plugin in a throwaway dsh web profile,
  corrupts the matched central store on disk while the server is stopped,
  restarts the same profile, and proves a fresh read quarantines the corrupt
  DB beside a rebuilt store. Use when proving hash-store open/quarantine/
  rebuild or store-lifecycle changes (#394/#397) end to end, before release.
  Do not use for unit tests.
---

# Verify store recovery

Drive the real built plugin in the repo's throwaway `dsh` web profile
([../verify-dsh-better-edit/SKILL.md](../verify-dsh-better-edit/SKILL.md)),
let a normal `read` create the central store for `/tmp/dsh-e2e-live-ws`,
stop the server **without** deleting the profile or workspace, corrupt the
matched store DB on disk, restart the same profile, and read `notes.txt`
again in a new session. Pass means all four agree: the post-recovery read
succeeds with `read` toolview markers and the seeded content, a
`hash-store-v13.sqlite.corrupt-<suffix>` artifact (with at least one
sidecar sibling in the same `.corrupt-<suffix>` group) sits beside a fresh
healthy `hash-store-v13.sqlite`, the server log shows the rebuild path,
and no `did not activate`/`ValidationError` appears. This is the runtime
counterpart of `src/hash-store.ts:openStore` (`isCorruptionError` →
`quarantineStore` → reopen; `isHealthy` → quarantine → reopen) and
`src/store-corruption.ts`, which the unit suite covers only with mocked
SQLite errors.

Typical wall time: about 1–3 minutes total (rig `up` dominates startup;
two short model turns and one restart). Trigger it on hash-store open,
quarantine, rebuild, or store-lifecycle changes — not on every change.
Feature recipe: [features/store-recovery.md](features/store-recovery.md).
`$SKILL_DIR` means `.agents/skills/verify-store-recovery` from the repo
root. All work stays in the throwaway profile `dsh-e2e-live` and workspace
`/tmp/dsh-e2e-live-ws`; never drive or corrupt the user's own profile or
stores. The helper never guesses a store: it matches
`$DSH_HOME/plugins/dsh-better-edit/runtime/*/.wsPath` against the realpath
of `/tmp/dsh-e2e-live-ws` and refuses anything else.

## Launch

Phase (a) — rig up, from the repo root:

```bash
scripts/e2e-live.sh up
```

`scripts/e2e-live.sh up` builds the package, recreates throwaway profile
`dsh-e2e-live`, installs the local plugin, seeds `/tmp/dsh-e2e-live-ws`
(`notes.txt` = `alpha`/`beta`/`gamma`), and serves the web UI on port
`18761`. Readiness: exit `0`, `e2e-live: rig up` printed, `.tmp/e2e-live/url`
exists. Do not modify `scripts/e2e-live.sh`. The server is the script's
`nohup npx` child (pid in `.tmp/e2e-live/pid`), which phase (b) restarts
with the identical launch shape.

Phase (b) happens mid-drive via the helper (see [Drive](#drive)): `stop`
kills only the tracked pid and the listener it owns, `corrupt` overwrites
the matched DB (keeping natural sidecars, or creating a garbage `-shm`
fixture sidecar when none is present (a `-wal` fixture is deleted by
SQLite when the failed-open handle closes, before quarantine — see
Gotchas in the feature recipe)), `restart` relaunches the same
profile/port with a fresh server log, pid, and url. The preserved profile
still holds the installed plugin, dump-config, and seeded workspace, so no
reinstall is needed. Readiness after restart is **not** an unconditional
`doctor: OK` (see [Doctor](#doctor)): the pre-turn-1 `doctor: OK` is
mandatory, but post-restart doctor can fail spuriously on lingering ego
client fds — then record its exact output and prove ownership via the
helper `status` fields. One ordering constraint: finish the turn-1 browser
task and poll until the browser's client sockets drain (see
[Doctor](#doctor)) before the post-restart doctor run, and drive turn 2 in
a new task space.

Evidence dir: pick a run id and record it before launching — every
later step derives `$EV` from it, and the browser snippet reads it back
from disk:

```bash
mkdir -p .tmp/verify-store-recovery
RUN_ID=$(date +%Y%m%d%H%M%S)
printf '%s\n' "$RUN_ID" > .tmp/verify-store-recovery/current-run-id
mkdir -p ".tmp/verify-store-recovery/$RUN_ID"
EV="$PWD/.tmp/verify-store-recovery/$RUN_ID"
```

`down` never removes the evidence dir.

## Doctor

Run the existing rig doctor (read-only) before turn 1 and again after
`restart`:

```bash
.agents/skills/verify-dsh-better-edit/scripts/doctor.sh
```

Completion before turn 1 (mandatory): exit `0` and `doctor: OK` with url,
workspace, profile, and log. It checks the build, `.tmp/e2e-live/url`, the
server pid owning port `18761`, no `did not activate`/`ValidationError` in
`.tmp/e2e-live/server.log`, the `# == dsh-better-edit` config layer,
seeded files, and the installed client bundle hash. Run it first whenever
anything looks off. Do not edit that script; this skill reuses it as-is.
Post-restart rule: run doctor again after restart, but its `doctor: OK` is
**not** unconditional there. Doctor picks its listener with an unfiltered
`lsof -ti tcp:18761 | head -n 1`, so while the ego browser process still
holds client sockets to the port — including `CLOSED` fds lingering
minutes past `task.finish` — it can report `port 18761 is held by the ego
helper's pid, not this run's tracked pid` even though the restarted
server is healthy. Finish/close the turn-1 task first, then poll
`lsof -ti tcp:18761` until only the listener pid remains, and run doctor
when drained: accept `doctor: OK` then. If the fds outlast the poll,
record the exact doctor output (never transcribe a pass doctor did not
print) and prove ownership with the helper `status` payload:
`tracked_pid_alive: true`, `listener_owned_by_tracked: true`, and
`listen_pids` naming the tracked-owned listener (see [Helpers](#helpers)).

## Drive

Use `ego-browser nodejs` (run `ego-browser skill` once if the guide is not
in context). The Node runner does not inherit shell env or cwd: read the
URL from disk with an absolute path (replace `<repo-root>` in the snippets
with the repo root absolute path; the run id is read from
`.tmp/verify-store-recovery/current-run-id`, written at Launch). The full
feature recipe is [features/store-recovery.md](features/store-recovery.md);
the shape is two turns with a stop/corrupt/restart between them.

Round 1 — create the space, dismiss the Preview Notice, new session,
turn 1 (this read creates the central store):

```js
const fs = await import("node:fs/promises");
const root = "<repo-root>";
const runId = (
  await fs.readFile(root + "/.tmp/verify-store-recovery/current-run-id", "utf8")
).trim();
const ev = root + "/.tmp/verify-store-recovery/" + runId;
const url = (await fs.readFile(root + "/.tmp/e2e-live/url", "utf8")).trim();
const task = await createTaskSpace("verify store recovery");
const page = task.page("p1");
const textbox = '[role=textbox][contenteditable="true"]';
const prompt =
  "Read /tmp/dsh-e2e-live-ws/notes.txt with the read tool and report the exact lines you see.";
const dismissDialog = async () => {
  if (await page.evaluate(() => !!document.querySelector("[role=dialog]"))) {
    await page.click('loc=role:button[name="Continue"]');
    await page.waitForSelector("[role=dialog]", { state: "hidden" });
  }
};
await page.goto(url);
await page.waitForLoadState();
try {
  await page.waitForFunction(() => !!document.querySelector("[role=dialog]"), undefined, {
    timeout: 20000,
  });
} catch {}
await dismissDialog();
const wsKey = await page.evaluate(() =>
  [...document.querySelectorAll('div[role=treeitem][data-row-key^="workspace:"]')]
    .find((el) => el.textContent.includes("dsh-e2e-live-ws"))
    ?.getAttribute("data-row-key"),
);
const expanded = await page.evaluate(
  (sel) => document.querySelector(sel)?.getAttribute("aria-expanded"),
  `div[role=treeitem][data-row-key="${wsKey}"]`,
);
if (expanded === "false") await page.click(`div[role=treeitem][data-row-key="${wsKey}"]`);
await page.hover(`div[role=treeitem][data-row-key="${wsKey}"]`);
await page.waitForFunction(
  () => {
    const b = document.querySelector('button[aria-label="New session in dsh-e2e-live-ws"]');
    return b && b.getBoundingClientRect().width > 0;
  },
  undefined,
  { timeout: 10000 },
);
await page.click('button[aria-label="New session in dsh-e2e-live-ws"]');
let sent = false;
for (let attempt = 0; attempt < 3 && !sent; attempt++) {
  await dismissDialog();
  await page.waitForFunction(
    (sel) => {
      const t = document.querySelector(sel);
      return t && t.checkVisibility() && t.closest("[inert]") === null;
    },
    textbox,
    { timeout: 15000 },
  );
  await page.click(textbox);
  await page.fill(textbox, prompt);
  await page
    .waitForFunction(
      (args) => {
        const t = document.querySelector(args.sel);
        const b = document.querySelector('button[aria-label="Send message"]');
        return (
          t &&
          t.innerText.includes("notes.txt") &&
          t.closest("[inert]") === null &&
          b &&
          !b.disabled
        );
      },
      { sel: textbox },
      { timeout: 10000 },
    )
    .catch(() => {});
  await dismissDialog();
  try {
    await page.click('button[aria-label="Send message"]', { timeout: 3000 });
    sent = true;
  } catch {}
}
if (!sent) throw new Error("send never succeeded");
await page.waitForFunction(
  () => document.querySelectorAll("[data-dsh-better-edit-view]").length > 0,
  undefined,
  { timeout: 120000 },
);
```

Completion: at least one `[data-dsh-better-edit-view]` node mounts and the
session text shows the three seeded lines. Then finish the turn-1 task
space (`task.finish({ keep: [] })` in a new round) so its client sockets
can drain, and, from the shell, confirm the store exists and
stop/corrupt/restart it (exact commands in [Helpers](#helpers)):
`status` must locate the `.wsPath`-matched DB, then `stop`, `corrupt`,
`restart`, the socket-drain poll, and the post-restart [Doctor](#doctor)
rule (OK when drained, else exact output plus `status` ownership proof).

Round 2 — new task space (`createTaskSpace("verify store recovery 2")`),
fresh session, read again. Re-read the URL from `.tmp/e2e-live/url` (the
restart minted a new token), `goto` it, and run the same 20s dialog poll,
`dismissDialog()` before each interaction, workspace hover + nonzero-width
`New session` click, and 3-attempt fill/send loop from Round 1 (the dialog
can mount more than 10s after load, the button is zero-sized until hovered,
and the composer is `inert` while the dialog is up). The full runnable
snippet:

```js
const fs = await import("node:fs/promises");
const root = "<repo-root>";
const runId = (
  await fs.readFile(root + "/.tmp/verify-store-recovery/current-run-id", "utf8")
).trim();
const ev = root + "/.tmp/verify-store-recovery/" + runId;
const url = (await fs.readFile(root + "/.tmp/e2e-live/url", "utf8")).trim();
const task = await createTaskSpace("verify store recovery 2");
const page = task.page("p1");
const textbox = '[role=textbox][contenteditable="true"]';
const prompt =
  "Read /tmp/dsh-e2e-live-ws/notes.txt with the read tool and report the exact lines you see.";
const dismissDialog = async () => {
  if (await page.evaluate(() => !!document.querySelector("[role=dialog]"))) {
    await page.click('loc=role:button[name="Continue"]');
    await page.waitForSelector("[role=dialog]", { state: "hidden" });
  }
};
await page.goto(url);
await page.waitForLoadState();
try {
  await page.waitForFunction(() => !!document.querySelector("[role=dialog]"), undefined, {
    timeout: 20000,
  });
} catch {}
await dismissDialog();
const wsKey = await page.evaluate(() =>
  [...document.querySelectorAll('div[role=treeitem][data-row-key^="workspace:"]')]
    .find((el) => el.textContent.includes("dsh-e2e-live-ws"))
    ?.getAttribute("data-row-key"),
);
const expanded = await page.evaluate(
  (sel) => document.querySelector(sel)?.getAttribute("aria-expanded"),
  `div[role=treeitem][data-row-key="${wsKey}"]`,
);
if (expanded === "false") await page.click(`div[role=treeitem][data-row-key="${wsKey}"]`);
await page.hover(`div[role=treeitem][data-row-key="${wsKey}"]`);
await page.waitForFunction(
  () => {
    const b = document.querySelector('button[aria-label="New session in dsh-e2e-live-ws"]');
    return b && b.getBoundingClientRect().width > 0;
  },
  undefined,
  { timeout: 10000 },
);
await page.click('button[aria-label="New session in dsh-e2e-live-ws"]');
let sent = false;
for (let attempt = 0; attempt < 3 && !sent; attempt++) {
  await dismissDialog();
  await page.waitForFunction(
    (sel) => {
      const t = document.querySelector(sel);
      return t && t.checkVisibility() && t.closest("[inert]") === null;
    },
    textbox,
    { timeout: 15000 },
  );
  await page.click(textbox);
  await page.fill(textbox, prompt);
  await page
    .waitForFunction(
      (args) => {
        const t = document.querySelector(args.sel);
        const b = document.querySelector('button[aria-label="Send message"]');
        return (
          t &&
          t.innerText.includes("notes.txt") &&
          t.closest("[inert]") === null &&
          b &&
          !b.disabled
        );
      },
      { sel: textbox },
      { timeout: 10000 },
    )
    .catch(() => {});
  await dismissDialog();
  try {
    await page.click('button[aria-label="Send message"]', { timeout: 3000 });
    sent = true;
  } catch {}
}
if (!sent) throw new Error("send never succeeded");
await page.waitForFunction(
  () => document.querySelectorAll("[data-dsh-better-edit-view]").length > 0,
  undefined,
  { timeout: 120000 },
);
await page
  .waitForFunction(
    () => !document.querySelector('button[aria-label="Stop generating"]'),
    undefined,
    { timeout: 180000 },
  )
  .catch(() => {});
await page.click('button[data-turn-process][aria-expanded="false"]').catch(() => {});
await page.evaluate(() => {
  const buttons = [...document.querySelectorAll('button[aria-expanded="false"]')].filter((b) =>
    b.getAttribute("data-process-activity"),
  );
  for (const b of buttons) b.click();
});
const cards = await page.evaluate(() =>
  [...document.querySelectorAll("[data-dsh-better-edit-view]")].map((el) => ({
    view: el.getAttribute("data-dsh-better-edit-view"),
    visible: el.checkVisibility(),
    text: el.textContent.replace(/\s+/g, " ").slice(0, 300),
  })),
);
await fs.writeFile(ev + "/dom-markers-turn2.json", JSON.stringify(cards, null, 2));
await fs.writeFile(ev + "/snapshot-turn2.txt", await page.snapshot());
await page.screenshot({ path: ev + "/read-after-recovery.png" });
console.log(JSON.stringify(cards, null, 2));
```

The Round 2 read reopens the corrupt
store: `openStore` quarantines it and rebuilds fresh, so the read must
still succeed.

Completion: a visible `read` card whose text carries `alpha`, `beta`,
`gamma`, and the session text shows `HASH│content` rows. Finally run the
helper `check` (see [Helpers](#helpers)): it must report a
`hash-store-v13.sqlite.corrupt-<suffix>` main artifact with at least one
sidecar sharing the SAME `.corrupt-<suffix>` suffix, no stale fixture
sidecar left at the original sidecar name, a fresh DB whose
header is `SQLite format 3` and whose `PRAGMA quick_check` is `ok`, no
activation failure in the log, and it records whether the
`Hash store failed to open, rebuilding:` line fired (the `isHealthy`
path quarantines silently, so the line is reported, not required — see
[features/store-recovery.md](features/store-recovery.md) Gotchas).

## Evidence

Capture under `$EV` (`.tmp/verify-store-recovery/<run-id-from-launch>/`; survives cleanup):

- **Launch/doctor:** `up` output, the mandatory pre-turn-1 `doctor: OK`
  output, and the post-restart doctor output — `doctor: OK` when client
  fds drained, or its exact pid-mismatch output plus the helper
  `status-post-recovery.json` ownership proof (`tracked_pid_alive`,
  `listener_owned_by_tracked`, `listen_pids`) when ego client fds outlast
  the drain poll (see [Doctor](#doctor)).
- **Turn 1:** `dom-markers-turn1.json`, `snapshot-turn1.txt`,
  `read-before-corruption.png`, and the helper `status.json` (DB located,
  SQLite header, listing) proving the read created the store.
- **Stop/corrupt/restart:** helper snapshots `stop.json`,
  `pre-corrupt.json` (pre-state listing + hashes/sizes and
  `natural_sidecars_present` / `sidecar_fixture` mode), `post-corrupt.json`
  (garbage bytes recorded; `sidecar_fixture` records whether the sidecar
  beside the corrupt DB was natural or a created garbage `-shm` fixture,
  and no sidecar was removed before restart), `restart.json`
  (new pid/url), and `server-before-restart.log` (the pre-restart log the
  helper preserved before truncating to a fresh one).
- **Post-recovery read:** `dom-markers-turn2.json`, `snapshot-turn2.txt`,
  `read-after-recovery.png`, plus the read model-facing text.
- **Recovery verdict:** helper `post-recovery.json` (quarantine group,
  fresh DB info + quick_check, log flags) and a `server.log` excerpt
  showing the rebuild line when present.
- **Side-effect proof:** `notes.txt` copied out of the workspace after
  turn 2 (`notes.after.txt`) with its `shasum -a 256`; it still matches
  the seed.

Pass means the DOM marker, the model-facing text, the on-disk quarantine
(main DB plus its same-suffix sidecar), the fresh DB, and the server log
agree. Completion: every artifact above exists after [Cleanup](#cleanup).

## Cleanup

In order: `task.finish({ keep: [] })` for the turn-2 task space in a new
ego-browser round (the turn-1 space was already finished between the
turns), then:

```bash
scripts/e2e-live.sh down
$SKILL_DIR/scripts/store_recovery.py cleanup-store --evidence-dir "$EV" --yes
```

`down` stops only the server this run started (tracked pid + port
listener), removes the throwaway profile `dsh-e2e-live` and the seeded
workspace `/tmp/dsh-e2e-live-ws`, and drops both workspace registry
spellings. It does **not** remove the central runtime store under
`$DSH_HOME/plugins/dsh-better-edit/runtime/` — the helper's
`cleanup-store` removes only the `.wsPath`-matched throwaway runtime dir
(and refuses while anything listens on port `18761` or the evidence dir
is empty). Confirm afterwards: port `18761` free (`lsof -ti tcp:18761`
empty), profile and workspace gone, matched runtime dir gone, no other
runtime store touched, and the evidence dir still present. If a run
fails mid-drive, still run `down` (and `cleanup-store` once evidence is
copied) before retrying so the port and profile are not stranded.

## Maintenance

Keep this feature map and harness honest as the app evolves via the `verification-skill` skill's app upkeep loop (`references/app-maintain.md`).

## Helpers

One stdlib-only python3 helper: `$SKILL_DIR/scripts/store_recovery.py`
(executable). It prints exactly one JSON object per invocation. All
subcommands accept `--workspace` (default `/tmp/dsh-e2e-live-ws`, or
`$DSH_E2E_WORKSPACE`), `--dsh-home` (default `$DSH_HOME` or `~/.dsh`),
`--state` (default `$DSH_E2E_STATE` or `<repo>/.tmp/e2e-live`), and
`--port` (default `$DSH_E2E_PORT` or `18761`). `$EV` below means
`$EV` as defined at Launch.

- **Locate** the matched store (read-only):
  `python3 $SKILL_DIR/scripts/store_recovery.py locate`
  Pass: `ok: true` with `runtime_dir` and the `hash-store-v13.sqlite` path
  whose sibling `.wsPath` equals the workspace realpath.
- **Status** snapshot (read-only; DB opened `mode=ro` only for
  `quick_check`). Ownership proof fields: `tracked_pid`,
  `tracked_pid_alive`, `listen_pids` (`LISTEN`-filtered), and
  `listener_owned_by_tracked` — the machine-checkable fallback when
  post-restart doctor cannot print `doctor: OK` (see [Doctor](#doctor)):
  `python3 $SKILL_DIR/scripts/store_recovery.py status --evidence-dir $EV`
- **Stop** the tracked server, preserving profile and workspace (kills
  only the pid in `$STATE/pid` and a listener it owns; refuses an
  untracked or foreign listener; verifies port `18761` free):
  `python3 $SKILL_DIR/scripts/store_recovery.py stop --evidence-dir $EV`
- **Corrupt** the matched DB (refuses while anything listens on the port
  or the tracked pid lives, or when the match is missing/ambiguous;
  records pre-state including `natural_sidecars_present`, keeps natural
  `-wal`/`-shm`/`-journal` sidecars or creates a garbage `-shm` fixture
  sidecar when none is present — recorded in `sidecar_fixture` as fixture
  vs natural — removes no sidecar before restart, and writes non-SQLite
  bytes to the main DB):
  `python3 $SKILL_DIR/scripts/store_recovery.py corrupt --evidence-dir $EV`
- **Restart** the SAME throwaway profile on the same port with a fresh
  log/url/pid, launched exactly as `scripts/e2e-live.sh up` launches it
  (cwd `/tmp`, `npx --yes @deepseek-ai/dsh@0.2.1-rc.2` unless
  `--dsh-spec`/`$DSH_E2E_DSH` overrides); the old log is preserved to
  `$EV/server-before-restart.log`:
  `python3 $SKILL_DIR/scripts/store_recovery.py restart --evidence-dir $EV`
  Pass: `ok: true` with the new pid and tokenized url; then run the rig
  [Doctor](#doctor) script under its post-restart rule (`doctor: OK` when
  drained, else exact output plus `status` ownership proof — never an
  unconditional claim).
- **Check** post-recovery invariants (quarantined main DB plus a sidecar
  in the same `.corrupt-<suffix>` group, no stale fixture sidecar at the
  original sidecar name — a fresh DB's own new sidecar there is not stale —
  fresh DB `quick_check` `ok`, log flags; exit `1` with `problems` when
  any fail):
  `python3 $SKILL_DIR/scripts/store_recovery.py check --evidence-dir $EV`
- **Cleanup-store** after `down`, removes only the matched runtime dir:
  `python3 $SKILL_DIR/scripts/store_recovery.py cleanup-store --evidence-dir $EV --yes`
