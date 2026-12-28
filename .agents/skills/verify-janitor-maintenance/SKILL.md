---
name: verify-janitor-maintenance
description: >-
  Live verification skill for the dsh-better-edit idle store janitor. Drives the
  built plugin in a throwaway dsh web profile, seeds one expired file_undo row
  in the throwaway store, and proves the agent/status idle maintenance pass
  deletes it and emits exactly one notice. Use when proving janitor behavior
  (#390/#391/#392) end to end, before a release touching store-janitor,
  janitor-lifecycle, notice-channel, or store-config. Do not use for unit tests.
---

# Verify janitor maintenance

Drive the real built plugin in the repo's throwaway `dsh` web profile
([../verify-dsh-better-edit/SKILL.md](../verify-dsh-better-edit/SKILL.md)),
let a normal `read` open the central store, seed one expired `file_undo` row
outside the browser, then let the next turn's idle boundary run the janitor.
Pass means all four agree: the seeded row is gone, the `janitor_last_run_ms`
stamp moved, exactly one `janitor pass deleted expiredUndo=1; …` line is in
the server log, and the `read` toolview cards rendered in the DOM.

Typical wall time: about 1–3 minutes total (rig `up` measured 7s; two short
model turns dominate). One browser session, two turns, no other steps.
Feature recipe: [features/janitor-maintenance.md](features/janitor-maintenance.md).
`$SKILL_DIR` means `.agents/skills/verify-janitor-maintenance` from the repo
root. All work stays in the throwaway profile/workspace; never drive the
user's own profile. The helper never guesses a store: it matches
`$DSH_HOME/plugins/dsh-better-edit/runtime/*/.wsPath` against the realpath of
`/tmp/dsh-e2e-live-ws` and refuses anything else.

## Launch

From the repo root:

```bash
DSH_BETTER_EDIT_STORE_JANITOR=on DSH_BETTER_EDIT_STORE_JANITOR_INTERVAL_MS=1 scripts/e2e-live.sh up
```

`scripts/e2e-live.sh up` builds the package, recreates throwaway profile
`dsh-e2e-live`, installs the local plugin, seeds `/tmp/dsh-e2e-live-ws`
(`notes.txt` = `alpha`/`beta`/`gamma`), and serves the web UI. The server is
the script's `nohup npx` child, so the two env vars above are inherited by
the server process (the script does not unset them);
`DSH_BETTER_EDIT_STORE_JANITOR_INTERVAL_MS=1` makes every pass due
(`src/store-config.ts`, `src/store-janitor.ts:isJanitorDue`: absent, stale,
or ≥ interval stamp → due). Readiness: exit `0`, `e2e-live: rig up` printed,
`.tmp/e2e-live/url` exists. Do not modify `scripts/e2e-live.sh`.

Env-inheritance proof is behavioral, not `ps` (macOS `ps` does not show the
child's env): before turn 1 run the helper `status` (below) and record
`janitor_last_run_ms`; after turn 1's idle pass the stamp must have changed
within seconds. The default interval is 24h (`86400000` ms), so a stamp that
moves seconds after a previous stamp can only come from the `=1` override
reaching the server. On a fresh store the stamp is absent before and present
after — equally conclusive.

## Doctor

Run the existing rig doctor (read-only):

```bash
.agents/skills/verify-dsh-better-edit/scripts/doctor.sh
```

Completion: exit `0` and `doctor: OK` with url, workspace, profile, and log.
It checks the build, `.tmp/e2e-live/url`, the server pid owning port `18761`,
no `did not activate`/`ValidationError` in `.tmp/e2e-live/server.log`, the
`# == dsh-better-edit` config layer, seeded files, and the installed client
bundle hash. Run it first whenever anything looks off. Do not edit that
script; this skill reuses it as-is.

## Drive

Use `ego-browser nodejs` (run `ego-browser skill` once if the guide is not
in context). The Node runner does not inherit shell env or cwd: read the URL
from disk with an absolute path. Replace `<repo-root>` with the repo root
absolute path. Evidence dir: `.tmp/verify-janitor-maintenance/<run-id>/`
(create it before launching; `down` never removes it).

Round 1 — create the space, dismiss the Preview Notice, new session, turn 1:

```js
const fs = await import("node:fs/promises");
const root = "<repo-root>";
const ev = root + "/.tmp/verify-janitor-maintenance/<run-id>";
const url = (await fs.readFile(root + "/.tmp/e2e-live/url", "utf8")).trim();
const task = await createTaskSpace("verify janitor maintenance");
const page = task.page("p1");
const textbox = '[role=textbox][contenteditable="true"]';
const prompt =
  "Read /tmp/dsh-e2e-live-ws/notes.txt with the read tool and tell me the first line you see.";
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

The Preview Notice can mount more than 10s after load (our proving run
missed a 10s poll) and the composer is `inert` while it is up; the New
session button is zero-sized until its workspace row is hovered; and a
fill/send can land during a route settle and silently reset. Hence the
20s first poll, `dismissDialog()` before each interaction, the hover +
nonzero-width wait, and the 3-attempt fill/send loop (observed failures
without them: `page.click timed out ... hidden or inert`, disabled Send,
and an empty composer). Completion:
≥1 `[data-dsh-better-edit-view]` node; expand `button[data-turn-process]`
and the `data-process-activity` disclosure, then read the cards (below,
Evidence). Then, **outside the browser**, wait for turn 1's idle pass and
seed (Helpers): `wait-stamp`, then `seed`. Seeding only after the stamp
moves guarantees the seeded row lands after that pass, so the next idle
boundary is the one that sweeps it.

Round 2 — same space/page, no new session:

```js
const task = await useTaskSpace("verify janitor maintenance");
const page = task.page("p1");
const textbox = '[role=textbox][contenteditable="true"]';
const before = await page.evaluate(
  () => document.querySelectorAll("[data-dsh-better-edit-view]").length,
);
const dismissDialog = async () => {
  if (await page.evaluate(() => !!document.querySelector("[role=dialog]"))) {
    await page.click('loc=role:button[name="Continue"]');
    await page.waitForSelector("[role=dialog]", { state: "hidden" });
  }
};
const prompt =
  "Read /tmp/dsh-e2e-live-ws/notes.txt again with the read tool and tell me the first line you see.";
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
  (n) => document.querySelectorAll("[data-dsh-better-edit-view]").length > n,
  before,
  { timeout: 120000 },
);
```

Completion: a second `read` card mounts (`cardsBeforeTurn2` was 1, final
count 2 in the proving run). The idle janitor pass runs when the agent goes
idle after this reply (`agent/status` → `runMaintenance`, never on the tool
hot path); do not wait for it in the browser — poll it outside (Helpers
`wait-notice`). Finish the space in a final round:
`await (await useTaskSpace("verify janitor maintenance")).finish({ keep: [] })`.

## Evidence

Capture under `.tmp/verify-janitor-maintenance/<run-id>/` (survives cleanup):

- `up.log`, `doctor.log` — launch output and `doctor: OK`.
- `status-before-turn1.json` — helper `status` before seeding:
  `seeded_count: 0`, `other_expired_undo_count: 0`, pre-seed stamp.
- `status-after-turn1.json` — after `wait-stamp`: stamp changed, and
  **no** janitor notice yet (a clean no-op pass stays silent,
  `src/notice-channel.ts:janitorNoticeMessage`).
- `seed.json`, `status-seeded.json` — `seed` printed the upsert
  (`session_id=janitor-e2e-seed`, `updated_at=0`), totals `1 → 2`,
  `seeded_count: 1`.
- `turn1-dom-markers.json`, `turn1-snapshot.txt`, `turn1.png` (and `turn2-*`):
  cards from the `data-dsh-better-edit-view` evaluate, e.g.
  `{"view":"read","visible":true,"text":"text/tmp/dsh-e2e-live-ws/notes.txt1alpha2beta3gamma"}`,
  plus `page.snapshot()` and a screenshot with the card visible.
- `status-after-turn2.json` / `status-final.json` — `wait-notice` result:
  `seeded_count: 0`, `file_undo_total` back to the pre-seed value, stamp
  different from `status-seeded.json`, `notice_count: 1` with the line
  `dsh-better-edit: janitor pass deleted expiredUndo=1; compaction=below-threshold bytesBefore=<n>`
  (`bytesBefore` varies; `compaction=` reason varies with store size).
- `janitor-notice.lines` — `grep -n "janitor pass" .tmp/e2e-live/server.log`
  showing exactly that one line; `status-final-recheck.json` after a few
  seconds still `notice_count: 1` (no duplicate notice from later passes:
  a repeat pass with nothing to delete is silent).
- `server.log` — a copy of `.tmp/e2e-live/server.log` taken before `down`.

Pass criteria (all required): seeded row deleted by the pass (not by the
helper), stamp moved, exactly one `expiredUndo=1` notice line, both turns'
`read` cards visible. Anything else is a fail — report it, do not weaken it.

## Cleanup

Always, including after a failed drive (so the port/profile are not stranded):

1. Finish the ego task space (`task.finish({ keep: [] })`, Drive above).
2. Copy `.tmp/e2e-live/server.log` into the evidence dir (Evidence list).
3. `scripts/e2e-live.sh down` — stops only this run's server, removes the
   throwaway profile and `/tmp/dsh-e2e-live-ws`, drops both workspace
   registry spellings. Completion: `.tmp/e2e-live/url` is gone. It never
   deletes `.tmp/verify-janitor-maintenance/<run-id>/`.
4. Remove the throwaway store the rig leaves behind (`down` does not touch
   `$DSH_HOME/plugins/dsh-better-edit/runtime/`): run
   `python3 $SKILL_DIR/scripts/janitor_e2e.py cleanup-store --evidence-dir <abs-evidence-dir> --yes`.
   It refuses unless the evidence dir exists and is non-empty, `--yes` is
   passed, no process LISTENS on the rig port (`--port`, default
   `$DSH_E2E_PORT` or `18761`, via `lsof -ti tcp:<port> -sTCP:LISTEN`), and
   the dir's `.wsPath` still matches `/tmp/dsh-e2e-live-ws`;
   it removes only that one runtime dir, never evidence. Store DBs are
   disposable caches rebuilt on the next `read`.
5. Confirm: evidence dir still listed, `.tmp/e2e-live/url` absent, and
   `python3 $SKILL_DIR/scripts/janitor_e2e.py locate` now fails (store gone).

## Maintenance

Keep this feature map and harness honest as the app evolves via the `verification-skill` skill's app upkeep loop (`references/app-maintain.md`).

## Helpers

One executable stdlib-only script:
`python3 $SKILL_DIR/scripts/janitor_e2e.py <command> [options]`
(`$SKILL_DIR` = `.agents/skills/verify-janitor-maintenance`). Defaults:
`--workspace /tmp/dsh-e2e-live-ws`, `--dsh-home` = `$DSH_HOME` or `~/.dsh`,
`--server-log` = repo `.tmp/e2e-live/server.log`. Every command prints one
JSON object. `status`/`locate`/`wait-*` reads are sqlite `mode=ro`; only
`seed` writes, and only the one marked row.

- `locate` — print the `.wsPath`-matched runtime dir and DB
  (`hash-store-v13.sqlite`, highest `hash-store*.sqlite` generation present).
  Fails unless exactly one runtime dir's `.wsPath` equals the workspace
  realpath; before the first browser `read` there may be none — that is the
  expected pre-turn-1 state on a fresh home.
- `status` — read-only snapshot: `file_undo_total`, `seeded_count`,
  `seeded_rows`, `janitor_last_run_ms`, `other_expired_undo_count`
  (non-marker rows already past the default 7-day undo TTL),
  `notice_count`/`notice_lines` from the server log.
- `wait-stamp --timeout 30` — poll `status` until `janitor_last_run_ms` is
  present (turn 1's idle pass has run). Exit `1` on timeout.
- `seed` — upsert one `file_undo` row: `session_id=janitor-e2e-seed`,
  `path=<realpath(ws)>/notes.txt`, `updated_at=0` (expired under any TTL),
  other NOT NULL columns filled with inert values; prints before/after
  counts and the current stamp (pass it later as `--since-stamp`).
- `wait-notice --timeout 60 --since-stamp <value>` — poll until
  `seeded_count=0`, stamp differs from `--since-stamp`, and ≥1 notice line
  exists; print the final `status` JSON. The caller asserts
  `notice_count == 1` (Evidence).
- `cleanup-store --evidence-dir <dir> --yes` — see Cleanup step 4. Listener guard: refuses (one JSON object, exit 1) while any pid LISTENs on `--port` (default `$DSH_E2E_PORT` or `18761`).

Exact proving-run sequence (repo root): `… status > status-before-turn1.json`
→ browser turn 1 → `… wait-stamp --timeout 30` → `… seed` →
`… status > status-seeded.json` → browser turn 2 →
`… wait-notice --timeout 60 --since-stamp <stamp-from-seed>` →
`grep -n "janitor pass" .tmp/e2e-live/server.log` → Cleanup.
