# Install activation and health

The built package installs into a real throwaway `dsh` profile, activates its plugin row, and reports its per-agent tool set.

## Sub-features

- `install-rig` builds the package and adds it to a fresh `web` profile.
- `install-config` lists the `# == dsh-better-edit` layer in `--dump-config`.
- `install-health` leaves no `did not activate` or `ValidationError` line in the server log.
- `install-tools` logs the per-agent tool set with the hashline tools installed.

## How to get to it (user POV)

- Run `scripts/e2e-live.sh up` from the repo root to install the local package into a throwaway profile and serve the web UI.
- Inspect the printed URL, `.tmp/e2e-live/dump-config.txt`, and `.tmp/e2e-live/server.log`.

## Driving it with ego-browser

Preconditions:

- No rig is running (`.tmp/e2e-live/url` absent); port `18761` is free.
- `pnpm`, `npx`, `python3`, and `ego-browser` are on `PATH`; a dsh model credential exists.

- **Launch.** Run `scripts/e2e-live.sh up`; pass when the [Launch](../SKILL.md) criteria hold.
- **Config layer.** Run `grep -n "# == dsh-better-edit" .tmp/e2e-live/dump-config.txt` and `grep -n "id: dsh-better-edit" .tmp/e2e-live/dump-config.txt`. Pass: the layer heading and both rows (`dsh-better-edit`, `dsh-better-edit-health`) are present.
- **Activation.** Run `grep -E "did not activate|ValidationError" .tmp/e2e-live/server.log`. Pass: no matches.
- **Tool set.** Run `grep "dsh-better-edit: tool set" .tmp/e2e-live/server.log | tail -n 1`. Pass: one JSON object names `"preset":"standard"`, `"policy":"shadow"`, and `"tools":["edit","read","undo_last_edit"]` (after the first session is created).
- **Doctor.** Run the [Health check](../SKILL.md) doctor script. Pass: prints `doctor: OK` with the URL, workspace, profile, and log.
- **Proof.** Save the `up` output, the matching config and server-log lines, and the `doctor: OK` output under `.tmp/verify-dsh-better-edit/<run-id>/install.log`.

## Gotchas

- `--dump-config` only shows host-plane rows; it does not boot agents. The server log tool-set line is the agent-plane proof.
- `pnpm`'s content store keys by `package@version`; a same-version tgz with changed bytes can serve stale cache. The rig installs the local directory and recreates the profile on every `up`, so rerun `scripts/e2e-live.sh down && scripts/e2e-live.sh up` after rebuilding.
- The two rows in `cordis.patch.yml` mount in order: the health row is mounted second so it logs an inactive main row after the main listener settles.
- A guidance warning about preserved custom files under `$DSH_HOME/plugins/dsh-better-edit/` is not an activation failure.
