---
name: verify-dsh-better-edit
description: >-
  Live verification skill for dsh-better-edit. Drives the built plugin in a dsh
  web profile via ego-browser, checks read/edit/undo, refusals, toolview cards;
  saves evidence. Use when proving behavior end to end, before release, or when
  a live host renders tools differently. Do not use for unit tests.
---

# Verify dsh-better-edit

Install the built plugin into a throwaway `dsh` web profile, send prompts in a
fresh session, and prove behavior from the DOM and on-disk files. The unit suite
cannot see a cordis row that fails validation, a `dsh plugin add` that installs
nothing, or a toolview that never renders. Feature recipes:
[features/README.md](features/README.md). `$SKILL_DIR` means
`.agents/skills/verify-dsh-better-edit` from the repo root. All work stays in the
throwaway profile; never drive the user's own profile.

## Proof standard

Pass means the DOM marker, the model-facing text, and the on-disk state agree.
A dry-run claim is proved by observing files, not by trusting the name. Capture
the user action and the resulting state, not only the final screen. Compare
on-disk files with the seed after every mutation. Write artifacts to
`.tmp/verify-dsh-better-edit/<run-id>/` (`down` never removes it); durable
evidence goes under `docs/evidence/`.

## 1. Launch the rig

From the repo root, `scripts/e2e-live.sh up` builds the package, creates the
throwaway `web` profile `dsh-e2e-live`, installs the local plugin, seeds the
workspace, and serves the web UI. It prints the tokenized
`http://127.0.0.1:18761/` URL, workspace, profile, and log. Completion: exit `0`,
`e2e-live: rig up` printed, and `.tmp/e2e-live/url` exists. `up` fails loud when
the row does not activate (`did not activate` / `ValidationError` in the server
log) or no URL appears within 40s.

Defaults: port `18761`, workspace `/tmp/dsh-e2e-live-ws`, state `.tmp/e2e-live`,
host `@deepseek-ai/dsh@0.2.1-rc.2`. `DSH_E2E_*` overrides:
[docs/e2e-live-verification.md](../../../docs/e2e-live-verification.md#rig).
Seeded files: `notes.txt` (`alpha`, `beta`, `gamma`) and `codepoints.txt`
(`alpha`, `beta` + U+00A0 + `gamma`).

## 2. Health check

Run `$SKILL_DIR/scripts/doctor.sh` (read-only). Completion: exit `0` and
`doctor: OK` with url, workspace, profile, and log. It checks the build, state
files, live server pid owning port `18761`, no activation failure, the
`# == dsh-better-edit` config layer, seeded files, the installed client bundle
hash, and `ego-browser`/`pnpm` on `PATH`. Run it first whenever anything looks
off.

## 3. Drive a session

Use `ego-browser nodejs`. The Node.js runner does not inherit shell environment
variables or cwd, so read the URL inside the script with absolute paths. Replace
`<repo-root>` with the repo root and `<prompt>` with the exact prompt from the
feature file; send it verbatim.

```js
const fs = await import("node:fs/promises");
const root = "<repo-root>";
const url = (await fs.readFile(root + "/.tmp/e2e-live/url", "utf8")).trim();
const task = await taskSpace("verify dsh-better-edit");
const page = task.page("p1");
await page.goto(url);
await page.waitForLoadState();
// First load only: dismiss the Preview Notice that makes the composer inert.
const dialog = await page.evaluate(() => !!document.querySelector("[role=dialog]"));
if (dialog) await page.click('loc=role:button[name="Continue"]');
// Expand the seeded workspace only when collapsed; re-clicking collapses it.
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
await page.click('button[aria-label="New session in dsh-e2e-live-ws"]');
await page.waitForSelector('[role=textbox][contenteditable="true"]');
await page.fill('[role=textbox][contenteditable="true"]', "<prompt>");
await page.click('button[aria-label="Send message"]');
await page.waitForFunction(
  () => document.querySelectorAll("[data-dsh-better-edit-view]").length > 0,
  undefined,
  { timeout: 120000 },
);
```

Completion: at least one `[data-dsh-better-edit-view]` node mounts. Then reveal
the tool rows and read the cards: expand the turn process first, then the
activity group:

```js
await page.click('button[data-turn-process][aria-expanded="false"]');
await page.evaluate(() => {
  const button = [...document.querySelectorAll('button[aria-expanded="false"]')].find((b) =>
    b.getAttribute("data-process-activity"),
  );
  if (button) button.click();
});
const cards = await page.evaluate(() =>
  [...document.querySelectorAll("[data-dsh-better-edit-view]")].map((el) => ({
    view: el.getAttribute("data-dsh-better-edit-view"),
    visible: el.checkVisibility(),
    text: el.textContent.replace(/\s+/g, " ").slice(0, 300),
  })),
);
```

Completion: every expected card reports `visible: true`. For a follow-up prompt
in the same session, fill the composer and click Send again without clicking New
session; use a fresh session for each independent recipe.

Stable handles beyond the snippet:

- Session row: `div[role=treeitem][data-row-key="session:<id>"]`.
- The composer placeholder text changes; ignore it.
- Cards inside a collapsed disclosure are in the DOM with `checkVisibility()`
  `false`. Prefer the `data-process-activity` attribute over host-generated
  class names.
- Toolview marker: `[data-dsh-better-edit-view]` with values `read`, `diff`, or
  `generic`. A refused edit is a `diff` card carrying `refused [E_*]`; there is
  no separate `refused` marker. `undo_last_edit` uses the host `generic` row.
  Zero marker nodes mean the card never mounted or the wrong session is open.

## 4. Evidence

Capture all four proofs under `.tmp/verify-dsh-better-edit/<run-id>/`:

- **Model-facing result:** the session text shows `HASH│content` rows
  (`Mlbn│alpha`-style) or the exact refusal/error text.
- **DOM proof:** `dom-markers.json` from the `evaluate` above plus `snapshot.txt`
  from `page.snapshot()`.
- **Visual proof:** `page.screenshot({ path: "<abs>/<name>.png" })` with the card
  visible.
- **Side-effect proof:** read the on-disk file outside the browser and save it
  (for example `cp /tmp/dsh-e2e-live-ws/notes.txt <dir>/notes.after.txt` and
  `shasum -a 256`).

Install proof (config layer and server-log lines) lives in
[features/install.md](features/install.md). Completion: the four proofs agree.

## 5. Cleanup

Run `scripts/e2e-live.sh down`. It stops only the server this run started,
removes the throwaway profile and seeded workspace, and drops both workspace
registry spellings. It never deletes `.tmp/verify-dsh-better-edit/`; confirm the
evidence still exists after `down`. If a run fails mid-drive, still run `down`
before retrying so the port and profile are not stranded. Completion:
`.tmp/e2e-live/url` is gone and evidence remains.
