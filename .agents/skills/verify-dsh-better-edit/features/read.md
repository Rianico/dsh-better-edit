# Read anchored rows and modes

Read serves `HASH│content` rows from the seeded workspace file, with verbatim, windowed, and outline modes for different inspection needs.

## Sub-features

- `read-served` serves anchored rows for a whole file.
- `read-verbatim` returns plain text with no `HASH│` rows and serves nothing.
- `read-window` centers on an anchor or offset window; an unknown anchor warns and omits only its window.
- `read-outline` serves declaration rows for a source file when the grammar is available.
- `read-card` renders the `read` toolview card with its file banner and numbered gutter.

## How to get to it (user POV)

- Ask the agent in a chat session to call the `read` tool on a workspace file.
- Read the result as anchored rows in the chat, and as a `read` card in the toolview.

## Driving it with ego-browser

Preconditions: rig up and `doctor: OK` ([SKILL.md](../SKILL.md) steps 1-2); `notes.txt` holds the seed lines `alpha`, `beta`, `gamma`.

Each prompt below starts a fresh session: run the [Drive](../SKILL.md) snippet with the prompt, reveal the two disclosure levels, and save the [Evidence](../SKILL.md) artifacts under `.tmp/verify-dsh-better-edit/<run-id>/`.

- **Served read.** Send: `Use the read tool on /tmp/dsh-e2e-live-ws/notes.txt and report the exact output. Use only the read tool; do not use bash, write, or any other tool.` Pass: the session text contains three `HASH│content` rows (for example `Mlbn│alpha`, `rCyo│beta`, `BwgS│gamma`); the expanded read card shows the title `/tmp/dsh-e2e-live-ws/notes.txt` with `alpha`, `beta`, `gamma`.
- **Verbatim.** Send: `Call read on /tmp/dsh-e2e-live-ws/notes.txt with mode "verbatim" and report the exact output. Use only read.` Pass: plain numbered lines with no `HASH│` prefix and no served anchors.
- **Anchor window.** After a served read, reuse one 4-character anchor from the response and send both follow-ups in that same session: ask for `windows: [{ around_anchor: "<anchor>", radius: 1 }]`, then ask for `windows: [{ around_anchor: "0000" }]`. Pass: the first returns centered anchored rows; the second returns `[Window warning: Anchor '0000' not found; window omitted]` and the call still succeeds.
- **Outline.** Only for a code file whose grammar is available (seed one, for example `/tmp/dsh-e2e-live-ws/sample.ts` with declarations). Send a read with `mode: "outline"`. Pass: the `◤ outline · <path> · N symbols in M lines · K folded regions` banner and one anchored declaration row per symbol, with no per-row tick.
- **Proof.** Confirm `notes.txt` still matches the seed (`cat`, `shasum -a 256`).

## Gotchas

- `notes.txt` is plain text, so `mode: "outline"` answers `[No symbols found.]`; seed a supported source file to prove outline rows.
- The unknown-anchor warning still returns a successful read; a `generic` card is expected for that warning-only result.
