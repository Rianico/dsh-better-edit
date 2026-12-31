# Divergence from upstream — evidence ledger

Snapshot date: 2026-11-25. This file records where `dsh-better-edit` differs from
`pi-better-edit`, and why. It is evidence, not a plan. Update it at every upstream sync.

| Side       | Version | Commit                                     | Package entry                 |
| ---------- | ------- | ------------------------------------------ | ----------------------------- |
| Downstream | 1.4.0   | `1018480ff797c16ba464caaf079a656f11a56307` | Cordis host-plane plugin      |
| Upstream   | 2.21.1  | `ca29e6499de8479e990bcb6320829ecb581c26fc` | pi `ExtensionAPI` entry point |

Absorption cursor: `0b1934ccd39dbabcb97ea9957e84b08d730391e7` (upstream `v2.5.0`).
As of this snapshot, `0b1934c..ca29e64` is **162 commits** of unabsorbed backlog. Per-fix
ports outside the cursor are listed in `docs/absorption-plan.md`.

## How to reproduce every claim

Run from this repository root. The upstream checkout is expected at `../pi-better-edit`.

```bash
# Pins
git log -1 --format='%H %ad %s' --date=short
git -C ../pi-better-edit log -1 --format='%H %ad %s' --date=short
git -C ../pi-better-edit rev-list --count 0b1934c..HEAD

# Surface counts
find src -name '*.ts' | wc -l            # 61
find test -name '*.test.ts' | wc -l      # 208
find ../pi-better-edit/src -name '*.ts' | wc -l    # 117
find ../pi-better-edit/test -name '*.test.ts' | wc -l  # 295

# Anchor model
rg -n 'HASH_LEN|ANCHOR_GENERATION|CANON_VERSION' src/hashline/hash-assign.ts
rg -n 'HASH_LEN|ANCHOR_GENERATION|CANON_VERSION' ../pi-better-edit/src/hashline/alphabet.ts ../pi-better-edit/src/hashline/hash-identity.ts

# Tool wire shapes
rg -n 'READ_KS|ROOT_INPUT_KS|EDIT_KS' src/contract.ts
rg -n 'readToolSchema|readWindowSchema|text_ref|dry_run' ../pi-better-edit/src/read.ts ../pi-better-edit/src/payload-contract.ts

# Config surfaces
rg -n 'configYamlPath|DEFAULT_CONFIG_YAML|EOL_ENV_VAR|SPAN_MODE_ENV_VAR' src/store-config.ts src/span-mode.ts
rg -n 'settingsRoot|stateRoot|PROJECT_SETTINGS_REL|span_mode|selectionRange' ../pi-better-edit/src/config-dir.ts ../pi-better-edit/src/span-mode-config.ts

# Store schemas
rg -o 'CREATE TABLE IF NOT EXISTS [a-z_]+' src | sort -u
rg -o 'CREATE TABLE IF NOT EXISTS [a-z_]+' ../pi-better-edit/src | sort -u
```

## Classification legend

| Class           | Meaning                                                                  |
| --------------- | ------------------------------------------------------------------------ |
| `PLATFORM`      | Forced by the host: dsh tool registry, services, fs policy, bundle mount |
| `DESIGN`        | Deliberate downstream choice, recorded in a local ADR                    |
| `ADAPTED-PORT`  | Upstream behavior intended to match, with a downstream spelling change   |
| `UPSTREAM-ONLY` | Upstream capability with no carrier here (not a defect by itself)        |
| `DEBT`          | Unabsorbed upstream change; no decision recorded yet                     |

## 1. Identity and install surface

| Aspect           | Downstream (`dsh-better-edit`)                                                                                    | Upstream (`pi-better-edit`)                                                             | Class      |
| ---------------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ---------- |
| Host contract    | Cordis plugin, `apply(rootCtx)`; `inject = ["tools","systemPrompt","fs"]`                                         | `ExtensionAPI` `default export`; `pi.on(...)` hooks                                     | `PLATFORM` |
| Install artifact | `lib/` from `tsc`; `main` and `exports` point at one built entry; `dsh.bundle.patch` points at `cordis.patch.yml` | esbuild `dist/index.js`; prebuilt bundle is the extension entry (`pi.extensions`)       | `PLATFORM` |
| Mount point      | Bundle patch inserts the plugin row; tools register per agent on `agent/created`                                  | Extension loads once per host process                                                   | `PLATFORM` |
| Scope of a tool  | Agent's own scope layer shadows the preset's built-in; unwinds on agent dispose                                   | Process-global tool replacement                                                         | `PLATFORM` |
| Tool names owned | `read`, `edit`, `undo_last_edit`, `str_replace_editor` (only if preset composed it)                               | `read`, `edit`, `undo_last_edit` plus bash/search interception                          | `PLATFORM` |
| Config roots     | One `$DSH_HOME/plugins/dsh-better-edit/` (config + runtime + guidance)                                            | Two roots: settings under the agent dir, state under `XDG_STATE_HOME` (`config-dir.ts`) | `PLATFORM` |
| Config format    | YAML `config.yaml` + `DSH_BETTER_EDIT_*` env                                                                      | JSON `settings.json` (global + project) + `PI_BETTER_EDIT_*` env                        | `PLATFORM` |
| Guidance         | Per-preset markdown override files with seed provenance                                                           | No guidance-override system; prompts are package files                                  | `DESIGN`   |

Evidence (downstream): `src/index.ts` (`apply`, `installAgentTools`, `inject`), `cordis.patch.yml`,
`test/arch/install-surface.test.ts`, `src/store-config.ts` (`configYamlPath`).
Evidence (upstream): `index.ts`, `src/config-dir.ts` (`settingsRoot`, `stateRoot`,
`PROJECT_SETTINGS_REL`), `package.json` (`pi.extensions`, `dist`).

## 2. Anchor and line-identity model

| Aspect              | Downstream                                                                                                                                                                               | Upstream                                                                                      | Class          |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | -------------- |
| Anchor width        | **4 chars**, base62; all-digit spellings reserved, `62⁴ − 10⁴ = 14,766,336` usable                                                                                                       | **4 chars**, base62; all-digit spellings reserved, `62⁴ − 10⁴ = 14,766,336` usable            | `ADAPTED-PORT` |
| Anchor seeding      | File-scoped: `xxh32(rawLine, xxh32(canonicalAbsolutePath))`; content-only `xxh32(line)` only as the documented pathless fallback                                                         | File-scoped: `fileBaseIndex(line, pathSeed)` over bare `resolve(path)`; content-only fallback | `ADAPTED-PORT` |
| Cross-file identity | Same text derives different anchors per file; a cross-file paste fails `E_STALE_ANCHOR`, and `E_FOREIGN_ANCHOR` needs the anchor to resolve in the target yet be leased elsewhere        | Same text derives different anchors per file                                                  | `ADAPTED-PORT` |
| Canon version       | `CANON_VERSION = 4`, trim-only over the frozen 28-code-point class                                                                                                                       | `CANON_VERSION = 4`, same trim-only rule                                                      | `ADAPTED-PORT` |
| Anchor generation   | `ANCHOR_GENERATION = 3` — the raw-byte base, the path seed, the width/space/reservation and the stride                                                                                   | `ANCHOR_GENERATION = 2` — the same axis                                                       | `DESIGN`       |
| Snapshot key        | `${CANON_VERSION}:${ANCHOR_GENERATION}:${checksum}`, live prefix `4:3:`                                                                                                                  | Same key shape, live prefix `4:2:`                                                            | `ADAPTED-PORT` |
| Probe stride        | `62² + 62 + 1 = 3,907` over a bitset that starts with the digit indices reserved                                                                                                         | Same stride over a bitset that also reserves digit anchors                                    | `ADAPTED-PORT` |
| Exhaustion handling | Retired-anchor promotion, then `E_LARGE_FILE` (`limitKind: "hash-space"`, `MAX_HASH_LINES`); read and edit admission is the separate `SERVED_MAX_LINES = 200,000` (`limitKind: "lines"`) | Same refusal family; capacity is the 4-char space                                             | `ADAPTED-PORT` |

Downstream ADRs: `docs/adr/0058-anchor-model-4-char-digit-reserved-file-scoped.md`,
`docs/adr/0040-canon-v4-trim-only.md`, `docs/adr/0041-anchor-identity-from-raw-bytes.md`,
`docs/adr/0017-content-addressed-line-identity.md`.
Upstream references: `docs/adr/0002-tokenizer-stable-4-character-anchors-canon-v3.md`,
`docs/adr/0013-anchor-identity-derives-from-raw-bytes.md`.

Consequence to keep in mind: the model is the 4-char, digit-reserved, file-scoped one on both
sides, so a port that hard-codes a `4-character` width, a content-only derivation, or the
`62³ = 238,328` space must be re-derived for it. The downstream space is no longer ~62x
smaller — 14,766,336 allocatable spellings per file — and the admission bound is a separate
fact: `SERVED_MAX_LINES = 200,000` lines, independent of the allocator's ceiling.

## 3. Tool wire contracts

### 3.1 `read`

| Aspect       | Downstream                                                             | Upstream                                                                   | Class           |
| ------------ | ---------------------------------------------------------------------- | -------------------------------------------------------------------------- | --------------- |
| Target key   | `path` (only; unknown fields rejected)                                 | `file`                                                                     | `PLATFORM`      |
| Paging       | Top-level `offset` + `limit`; `windows: [{offset,limit}]`              | `windows: [{offset,limit} \| {around_anchor,radius}]`; no top-level paging | `DESIGN`        |
| Modes        | `served` (default), `verbatim`, `outline` (leased declaration rows)    | `mode: "served" \| "verbatim" \| "outline"`                                | `ADAPTED-PORT`  |
| Encoding     | `encoding` reopens bytes under a named codec                           | None                                                                       | `DESIGN`        |
| Window cap   | 16, enforced in `normWindows` (dsh value-schema has no `maxItems`)     | 16, enforced in schema + admission + preview                               | `ADAPTED-PORT`  |
| Window merge | Overlapping windows merge into the union; disjoint keep a section each | Windows are projected; no downstream-style merge contract                  | `DESIGN`        |
| Result shape | `{ text, warning? }`                                                   | Content blocks; codemode projection mirrors the built-in                   | `PLATFORM`      |
| Line cap     | `MAX_READ_LINE_BYTES = 200 KB` per line                                | Per-line placeholder at the host default (50 KB)                           | `DESIGN`        |

Evidence: `src/tool-read.ts`, `src/contract.ts` (`READ_KS`), `src/file-view.ts`
(`MAX_READ_WINDOWS`, `normWindows`), `docs/adr/0029-windowed-read-projection.md`.
Upstream: `src/read.ts` (`readToolSchema`, `OUTLINE_MODE_DESCRIPTION`).

### 3.2 `edit`

| Aspect       | Downstream                                                                                                                                                 | Upstream                                                             | Class          |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | -------------- |
| Span payload | `text_ref: { anchor_from, anchor_to, file?, mode: "copy" \| "cut" }` — same-file copy (E2) plus foreign copy/cut under one ordered-commit transaction (E3) | `text_ref: { anchor_from, anchor_to, file?, mode: "copy" \| "cut" }` | `ADAPTED-PORT` |
| Cut path     | Ordered-commit cut transaction under one `transaction_id`: durable `cut_intent` + live-apply repair, correlated undo                                       | Correlated multi-file cut transaction with recovery                  | `ADAPTED-PORT` |
| Legacy folds | Tuples `[from,to,text]`; `remove_from`/`remove_to`/`replacement_text` fold; `replace_with` refused; `file`/`path`/`file_path`                              | Flat wire items, retired shapes tolerated for history only           | `ADAPTED-PORT` |
| Dry run      | `dry_run: boolean`; validates anchors/leases, computes diff, writes nothing                                                                                | `dry_run: boolean`                                                   | `ADAPTED-PORT` |
| Encoding     | `allow_encoding_migration: "refuse" \| "utf8" \| "utf8bom"`                                                                                                | No encoding-migration payload                                        | `DESIGN`       |
| Sandbox      | `sandbox_permissions` + `justification` added when the backend is confining                                                                                | No equivalent (pi host sandbox is outside the extension)             | `PLATFORM`     |
| Mode         | `general` vs `literal` served-echo policy                                                                                                                  | Same two values                                                      | `ADAPTED-PORT` |

Evidence: `src/tool-edit.ts`, `src/contract.ts` (`ROOT_INPUT_KS`, `editRequestFrom`,
`editAtSchema`, `dryRunSchema`), `docs/adr/0003-merged-edit-payload-hoisted-path.md` (2026-12-03
amendment), `docs/adr/0049-dry-run-previews-an-edit-without-writing.md`, `docs/adr/0061-foreign-text-ref-cut-as-correlated-transaction.md`.
Upstream: `src/payload-contract.ts` (`text_ref`, `at`, `dry_run`, `EDIT_DESCRIPTION`).

### 3.3 `undo_last_edit`

Both sides take `{ path }`, key the undo entry by `(session_id, path)`, keep the entry when a
stale refusal fires, and compare exact bytes before reverting (`E_UNDO_STALE`).
Downstream adds its own behaviors:

- The undo is one transaction: if the write fails, the undo row is restored
  (`docs/adr/0034-undo-transaction-restores-unwritten-rows.md`).
- Undo restores at the edit's effective EOL and names a lost pre-edit mixture
  (`docs/adr/0047`); an abandoned legacy codec is named too
  (`docs/adr/0051-undo-names-the-abandoned-codec.md`).
- Upstream has a correlated cut undo (`E_UNDO_REVERT_FAILED`); downstream now carries the same refusal as an adapted port (ADR-0061, D-32).
- Upstream also clears the caller's entry from its `write` hook; there is no write hook here, so
  a peer's write cannot clear this session's entry — the stale gate refuses and keeps it.
- Expiry keeps the documented `undo_ttl_s` knob (`-1` = forever); upstream deletes
  unconditionally at `SERVED_TTL_MS`.

## 4. Config and settings vocabulary

| Setting        | Downstream                                                                             | Upstream                                           |
| -------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Store location | `storeDir: central \| workspace \| /abs`                                               | `store` settings + two-root relocation             |
| Span policy    | top-level `spanMode: hint \| strict`                                                   | `edit.span_mode`                                   |
| EOL            | top-level `eol: AUTO \| LF \| CRLF \| CR`                                              | top-level `eol`                                    |
| Encoding       | `autoGuessEncoding`, `normalizeToUtf8`, `allowEncodingMigration`, `supportedEncodings` | None                                               |
| Undo retention | `undo_ttl_s` (default 7d, `-1` forever)                                                | Unconditional `SERVED_TTL_MS` delete               |
| Janitor        | central `storeMaxAgeS`, `storeMaxTotalBytes` + per-store `janitor`, `janitorIntervalMs`, `janitorBatchSize` (top-level YAML; env `DSH_BETTER_EDIT_STORE_JANITOR[_INTERVAL_MS/_BATCH_SIZE]`) | nested JSON `store.janitor`, `store.janitorIntervalMs`, `store.janitorBatchSize` (env `PI_BETTER_EDIT_STORE_JANITOR[_INTERVAL_MS/_BATCH_SIZE]`) |
| Read expansion | top-level `selectionRange: true` (env `DSH_BETTER_EDIT_SELECTION_RANGE`); outline is independent of it | `read.selectionRange`                              |
| Env prefix     | `DSH_BETTER_EDIT_`                                                                     | `PI_BETTER_EDIT_`                                  |

Evidence: `src/store-config.ts` (`StoreConfigSchema`, `DEFAULT_CONFIG_YAML`),
`src/span-mode.ts` (`SPAN_MODE_ENV_VAR`), `src/eol-config.ts` (`EOL_ENV_VAR`).
Upstream: `src/span-mode-config.ts`, `src/store-kernel/settings.ts`, `src/eol-config.ts`.

Config ladder differences are behavioral, not cosmetic:

- Downstream resolves `env > config.yaml > file > system` for EOL; there is no project
  settings file and no `.editorconfig`.
- Upstream resolves global and project `settings.json` per key and reports the winning
  rung.
- Downstream seeds a `config.yaml` with comments on first boot; upstream relocates and
  adopts retired settings files.

## 5. Persistence and state

| Aspect            | Downstream                                                                                                                                                         | Upstream                                                                                                                        | Class          |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| Schema version    | `HASH_STORE_VERSION = 16`                                                                                                                                          | `HASH_STORE_VERSION = 12`                                                                                                       | `DESIGN`       |
| Tables            | `meta`, `snapshots` (legacy), `served` (legacy), `undo` (legacy), `file_undo`, `cut_intent`, `file_snapshots` (`lineage` manifest or legacy packed blob, `lineage_mode`, `stat_key`), `line_id_counters`, `served_leases`, `lineage_chunks`, `snapshot_committed_bytes`, `snapshot_chunk_bytes` | `meta`, `file_snapshots`, `line_lineage`, `line_id_counters`, `served_leases`, `served_session_meta`, `file_undo`, `cut_intent` | `DESIGN`       |
| Tenancy           | `central` default (`runtime/<name>-<hash8>/`), `workspace` legacy, or absolute custom root; `.wsPath` sidecar detects hash collision                               | Two-root layout; state under `XDG_STATE_HOME`; retirement/adoption of old roots                                                 | `PLATFORM`     |
| Vacuum            | LRU vacuum on fresh snapshot commits + store open, with the covering lease pin index; per-store janitor pass absorbed (#362, #389–#392): throttled batched GC, deep check, gated post-sweep `VACUUM` — off the tool path only (`Agent.runMaintenance()` at idle, effect teardown before detach, never opening a cold store) | Janitor lifecycle hooks (`session_start`/`session_shutdown`) + compaction settings | `ADAPTED-PORT` |
| Retired anchors   | Per `(session, path)` retired-anchor column; single writer (`docs/adr/0036`)                                                                                       | Blocked-hash vocabulary; no `retired` spelling                                                                                  | `DESIGN`       |
| Session isolation | Served rows keyed by session; sub-agent serves never validate main edits                                                                                           | `served_leases` keyed `(session_id, file_path, anchor)`                                                                         | `ADAPTED-PORT` |
| Migration         | Forward-only, schema-version gate, quarantines an unreadable store, legacy JSON import                                                                             | Forward migration + epoch/canon fencing + store kernel                                                                          | `ADAPTED-PORT` |

Evidence: `src/constants.ts` (`HASH_STORE_VERSION`), `src/hash-store.ts`,
`src/snapshot-store/*`, `src/store-tenancy.ts`, `docs/adr/0016`, `0020`, `0021`.
Upstream: `src/store-kernel/constants.ts`, `src/hash-store.ts`, `src/snapshot-store/*`,
`src/config-dir.ts`.

Note: downstream keeps the legacy `snapshots` and `undo` tables beside the lineage family. That is a migration seam, not a second live authority. Upstream has already retired them and pairs `cut_intent` with `served_session_meta`; downstream now carries `cut_intent` too as an adapted port (per-member endings, no `raw_pre`, correlation on session-scoped `file_undo` per ADR-0061 and ADR-0060).

## 6. Capabilities only upstream has (no carrier here)

These are not automatically defects. Each needs a decision before a port. Read expansion
(`mode: "outline"` and the selection-range note) is **no longer** on this list: it is an
adapted port under D-18/D-23 and ADR-0065; the bash-view half stays absent below.
Invisible-codepoint disclosure is **no longer** on this list either: it is an adapted port
under D-22 and ADR-0067 — a frozen classifier whose sets derive from the trim-only canon
(NEL-only control overlap, VT/FF control-only), caret sub-rows on both diff surfaces, and
muted card chrome with honest decline on older builds; the read-side bidi notice stays
rejected by reference (upstream ADR-0011).

| Capability                     | What it does                                                                                                            | Evidence (upstream)                                                   | State here                          |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------- |
| Bash view interception         | `cat`/`head`/`tail`/`sed -n`/`grep`/`rg` stdout becomes served rows                                                     | `docs/adr/0006`, archive `0033`, `0039`, `0048`, `0049`; `src/bash-*` | Absent                              |
| Search hook                    | Search results can be anchored and served                                                                               | `src/search-hook.ts`                                                  | Absent                              |
| pi-lens integration            | IO bridge feeds pi-lens read-before-edit state; `/lens` command                                                         | `src/integrations/pi-lens/*`, archive `0038`                          | Absent                              |
| TUI preview                    | Debounced edit preview and TUI presenter                                                                                | `src/preview-controller.ts`, `src/tui-presenter.ts`                   | Absent                              |
| 4-char anchors                 | Tokenizer-stable wider anchors, digit spellings reserved                                                                | `docs/adr/0002`; `src/hashline/alphabet.ts`                           | Diverged (`DESIGN`)                 |
| Two-root settings/state        | Settings in agent dir, state in XDG state home; retired-root adoption                                                   | `docs/adr/0050`; `src/config-dir.ts`                                  | Not applicable (dsh home owns both) |

## 7. Capabilities only downstream has

| Capability                   | Purpose                                                                                                                                                                 | Evidence                                                             | Class          |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | -------------- |
| Per-agent shadow install     | Shadow preset built-ins on the agent layer; auto-unwind on dispose                                                                                                      | `src/index.ts` (`installAgentTools`), ADR-0015                       | `PLATFORM`     |
| Contested-name reclaim       | Win back a tool name claimed by a peer, without ratifying an intruder                                                                                                   | `src/reclaim.ts`, ADR-0032, `docs/specs/issue-123-*`                 | `PLATFORM`     |
| Self-heal watcher            | Restore only the definitions this install actually registered                                                                                                           | `src/self-heal.ts`, ADR-0032                                         | `PLATFORM`     |
| Preset tool-policy gate      | Install mutating tools only when the composed preset resolves them                                                                                                      | `src/preset-toolset.ts`, ADR-0032                                    | `PLATFORM`     |
| Guidance override system     | Per-preset `tool:read`/`tool:edit`/`tool:undo_last_edit` sections; seed provenance and upgrade refresh                                                                  | `src/guidance/*`, ADR-0001, ADR-0052                                 | `DESIGN`       |
| `str_replace_editor` shadow  | Same contract as the built-in, routed through the encoding seam                                                                                                         | `src/tool-str-replace-editor.ts`, ADR-0015                           | `PLATFORM`     |
| dsh fs bridge                | All IO through `ctx.fs`; emits `fs/write-intent` and `fs/observed`                                                                                                      | `src/fs-bridge.ts`, ADR-0030                                         | `PLATFORM`     |
| Sandbox escalation parity    | `edit`/`undo`/`str_replace_editor` escalate exactly like built-in `write`                                                                                               | `src/sandbox.ts`                                                     | `PLATFORM`     |
| Encoding model               | BOM/UTF-8 admission, codec reopen, memo by file, migration consent, undo names codec                                                                                    | `src/file-encoding-state.ts`, `src/encoding.ts`, ADR-0012, ADR-0052  | `DESIGN`       |
| Store tenancy                | central/workspace/custom roots, `.wsPath` collision guard, janitor                                                                                                      | `src/store-tenancy.ts`, ADR-0026, `docs/specs/issue-24-*`            | `DESIGN`       |
| Multi-window merge           | Overlapping read windows merge into their union                                                                                                                         | `src/file-view.ts`, ADR-0029                                         | `DESIGN`       |
| EOL ladder + normalized undo | One effective EOL per write; mixed-EOL read notice; undo restores at that EOL                                                                                           | `src/eol-config.ts`, ADR-0047                                        | `DESIGN`       |
| Rejection serves             | Region-scoped refusals echo fresh rows as a fresh read                                                                                                                  | `src/mutation/rejection-serve.ts`, ADR-0022, ADR-0042, ADR-0043      | `ADAPTED-PORT` |
| Served-evidence seam         | One owner for what the session was shown; full-read authority                                                                                                           | `src/hashline/served-evidence.ts`, ADR-0037, ADR-0035                | `ADAPTED-PORT` |
| Dry-run preview              | Validate anchors/leases and compute the diff without writing                                                                                                            | `src/mutation/engine.ts`, ADR-0049                                   | `ADAPTED-PORT` |
| Composed toolview card       | Collapsed `edit` row with a path chip, per-file `+N −M` sections, anchored rows, dry-run/warning state chips, and a typed `[E_*]` refusal row; `read` stays `ReadBlock` | `src/client/toolview.ts`, `src/client/index.ts`, ADR-0059, #279–#282 | `DESIGN`       |
| Model-facing diff cap        | `edit` and both `undo` shapes bound the answer's diff to 400 lines / 80 KiB through one seam and name the truncation; upstream emits it unbounded | `src/edit-response.ts` (`capDiffBody`), `test/tools/undo-diff-cap.test.ts`, #366, upstream #390 | `DESIGN`       |

## 8. Internal seam map

The two codebases do not share a module layout. Ports must land on downstream seams, never by
copying upstream directory shape.

| Concern              | Downstream owner                                               | Upstream owner                                             |
| -------------------- | -------------------------------------------------------------- | ---------------------------------------------------------- |
| Request admission    | `src/contract.ts`                                              | `src/payload-contract.ts`                                  |
| Anchor allocation    | `src/hashline/hash-assign.ts` (pure) + `hash.ts` (persistence) | `src/hashline/hash-identity.ts`                            |
| Served evidence      | `src/hashline/served-evidence.ts`, `src/session-view.ts`       | `src/served-session/*`                                     |
| Read projection      | `src/file-view.ts`, `src/read-and-serve.ts`                    | `src/file-content/*`, `src/read.ts`                        |
| Mutation lifecycle   | `src/mutation.ts` + `src/mutation/engine.ts`                   | `src/mutation-engine/pipeline.ts`                          |
| Store plumbing       | `src/hash-store.ts`, `src/snapshot-store/*`                    | `src/hash-store.ts`, `src/store-kernel/*`                  |
| Undo                 | `src/undo-edit.ts`, `src/tool-undo.ts`                         | `src/undo-store.ts`, `src/edit-undo.ts`                    |
| Diff rendering       | `src/edit-diff.ts`, `src/edit-response.ts`                     | `src/edit-diff.ts`, `src/edit-render.ts`                   |
| Capability extension | `src/guidance/*`, `src/preset-toolset.ts`, `src/self-heal.ts`  | `src/read-expansion/*`, `src/bash-*`, `src/search-hook.ts` |

Deep seams named in `AGENTS.md` — HashAssign, SessionView, FileView, Mutation, AnchorPipeline —
are downstream-only names. An upstream commit that edits `lease-resolve`, `apply`, or
`serve-render` maps to those seams; it does not map file-for-file.

## 9. Governance and verification divergence

| Gate                   | Downstream                                                                                                      | Upstream                                                                                                     |
| ---------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Unit/integration tests | `vitest run` (208 test files)                                                                                   | `vitest run` (295 test files)                                                                                |
| Coverage thresholds    | None in `test` script; `test:coverage` exists                                                                   | Lines/statements/functions 85, branches 80                                                                   |
| Dead-code gate         | None                                                                                                            | `knip --max-issues 0`                                                                                        |
| Build                  | `tsc -p tsconfig.json` → `lib/`                                                                                 | esbuild `dist/` + `verify-dist` + mutation check                                                             |
| Architecture tests     | `test/arch/*` pins install surface, error registry, warning audience, rejection region, blocked-hash vocabulary | `test/arch/*` pins ADR numbering, anchor width, payload seam, read-expansion boundary, config ladder         |
| CI extra               | Windows smoke job (ADR-0044), changelog gate at both PR and `main`                                              | Changelog gate, dist verification + mutation guards, import-ratio gate, install-surface check, install smoke |
| ADR numbering          | `docs/adr/0001..0069` (two `0052`, `0064`, `0067` and `0069` files) plus `0070`–`0073`                                                   | `docs/adr/0001..0019` + archived `docs/.archive_adrs/0001..0050`                                             |
| Upstream-sync ledger   | `docs/absorption-plan.md`, `docs/agents/upstream-sync.md`                                                       | `docs/articles/absorption-plan.md`                                                                           |

Implication: a port cannot use "upstream tests pass" as proof. Downstream arch tests encode
different invariants (for example, `blocked-hash-vocabulary.test.ts` keeps the local
`retired` spelling after ADR-0028).

## 10. Divergence register (one line each)

Use this table as the port checklist. `D-*` ids are stable; add rows, do not renumber. Rows `D-40`–`D-44` record the completed 2026-12-30 perf absorption (spec #402, T0–T4, cursor unchanged `0b1934c`); those entries are final for the lane. `D-45` records the 2026-12-31 #418 follow-up for upstream `#457`; `D-46` records the #419 windowed-anchor-output follow-up for upstream `#463`.

| ID   | Divergence                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Class               | Decision / evidence                                                                                                 |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------- | ------------------------------------------------------------------------------------------------------------------- |
| D-01 | Cordis plugin vs pi `ExtensionAPI`                                                                                                                                                                                                                                                                                                                                                                                                                                 | `PLATFORM`          | `src/index.ts`, `cordis.patch.yml`                                                                                  |
| D-02 | Agent-scope shadow vs process-global replacement                                                                                                                                                                                                                                                                                                                                                                                                                   | `PLATFORM`          | ADR-0015, ADR-0032                                                                                                  |
| D-03 | Contested-name reclaim + self-heal                                                                                                                                                                                                                                                                                                                                                                                                                                 | `PLATFORM`          | `src/reclaim.ts`, `src/self-heal.ts`                                                                                |
| D-04 | Preset tool-policy gate                                                                                                                                                                                                                                                                                                                                                                                                                                            | `PLATFORM`          | ADR-0032                                                                                                            |
| D-05 | Per-preset guidance override files                                                                                                                                                                                                                                                                                                                                                                                                                                 | `DESIGN`            | ADR-0001, ADR-0052                                                                                                  |
| D-06 | `ctx.fs` bridge + `fs/*` event participation                                                                                                                                                                                                                                                                                                                                                                                                                       | `PLATFORM`          | `src/fs-bridge.ts`, ADR-0030                                                                                        |
| D-07 | Sandbox escalation parity                                                                                                                                                                                                                                                                                                                                                                                                                                          | `PLATFORM`          | `src/sandbox.ts`                                                                                                    |
| D-08 | `str_replace_editor` governed shadow                                                                                                                                                                                                                                                                                                                                                                                                                               | `PLATFORM`          | ADR-0015                                                                                                            |
| D-09 | 4-char file-scoped anchors with digit spellings reserved (the upstream rule, adopted); the remaining deviation is the canonical-path seed                                                                                                                                                                                                                                                                                                                          | `ADAPTED-PORT`      | `src/hashline/geometry.ts`, `src/hashline/hash-assign.ts`, ADR-0058                                                 |
| D-10 | Canon v4 shared; anchor generation 3 downstream vs 2 upstream                                                                                                                                                                                                                                                                                                                                                                                                      | `ADAPTED-PORT`      | ADR-0040, ADR-0041, ADR-0058                                                                                        |
| D-11 | Read payload: `path`/paging/`encoding`/`mode`(`served`\|`verbatim`\|`outline`)/`windows` (line + `around_anchor`); top-level paging and `encoding` are host keeps | `PLATFORM`+`DESIGN` | `src/contract.ts`, `src/tool-read.ts`, ADR-0064/0065 |
| D-12 | Edit payload: `replace_with` vs `text`/`text_ref`/`at`                                                                                                                                                                                                                                                                                                                                                                                                             | `DESIGN`            | `src/contract.ts`                                                                                                   |
| D-13 | Foreign `text_ref` copy/cut as one ordered-commit transaction (E3): target insert renamed before source retirement under a shared `transaction_id`, durable `cut_intent` + repair on live apply, correlated undo                                                                                                                                                                                                                                                   | `ADAPTED-PORT`      | `src/cut-repair.ts`, `src/hash-store.ts`, ADR-0061                                                                  |
| D-14 | Encoding admission + migration consent + codec-aware undo                                                                                                                                                                                                                                                                                                                                                                                                          | `DESIGN`            | ADR-0012, ADR-0052                                                                                                  |
| D-15 | YAML + `DSH_BETTER_EDIT_*` vs JSON + `PI_BETTER_EDIT_*`                                                                                                                                                                                                                                                                                                                                                                                                            | `PLATFORM`          | `src/store-config.ts`, upstream `src/config-dir.ts`                                                                 |
| D-16 | Store tenancy: central/workspace/custom + `.wsPath`                                                                                                                                                                                                                                                                                                                                                                                                                | `DESIGN`            | `src/store-tenancy.ts`                                                                                              |
| D-17 | Store schema: v12 at the cut-transaction port (now v16; see §5 and D-41–D-44), `cut_intent` carries the cut transaction, `file_undo` the correlation, and `served_session_meta.outline_folds` the outline fold record; legacy tables retained                                                                                                                                                                                                                                                                                    | `DESIGN`            | `src/constants.ts`, `src/hash-store.ts`, ADR-0061/0065                                                              |
| D-18 | Read expansion: outline mode, the selection-range note and the AST provider seam are absorbed (#336–#340) as host-native leading chrome, an optional grammar host and leased outline rows; the bash-view half stays upstream-only (D-19) | `ADAPTED-PORT` | `src/selection-note/*`, `src/file-view.ts`, ADR-0065 |
| D-19 | Bash view interception + search hook                                                                                                                                                                                                                                                                                                                                                                                                                               | `UPSTREAM-ONLY`     | Upstream `src/bash-*`, `src/search-hook.ts`                                                                         |
| D-20 | pi-lens IO bridge                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `UPSTREAM-ONLY`     | Upstream `src/integrations/pi-lens/*`                                                                               |
| D-21 | TUI preview / presenter                                                                                                                                                                                                                                                                                                                                                                                                                                            | `UPSTREAM-ONLY`     | Upstream `src/preview-controller.ts`                                                                                |
| D-22 | Invisible-codepoint disclosure: row-intrinsic caret sub-rows from a frozen classifier whose sets derive from the trim-only canon (NEL U+0085 the only control/stripped overlap, VT/FF control-only, upstream's three-overlap comment corrected), on both diff surfaces plus the card with honest decline; the read-side bidi notice stays rejected by reference | `ADAPTED-PORT` | `src/invisible.ts`, `src/edit-diff.ts`, `src/client/toolview.ts`, ADR-0067 |
| D-23 | Selection-range note: one leading `◤` line per annotated block (no page header), ≤3 levels, `in`/`starts in`, sanitized names; silent for whole-file/equal-span/no-provider reads | `ADAPTED-PORT` | `src/selection-note/selection-range-note.ts`, ADR-0065 |
| D-24 | Multi-window merge contract: the union runs after anchor resolution, anchor-miss warnings are one leading block, and past-EOF keeps its caller slot; no cross-call dedupe | `DESIGN` | ADR-0029 (Amendment 2026-12-08), ADR-0064 |
| D-25 | EOL ladder + normalized undo                                                                                                                                                                                                                                                                                                                                                                                                                                       | `DESIGN`            | ADR-0047                                                                                                            |
| D-26 | Rejection rows are a fresh read                                                                                                                                                                                                                                                                                                                                                                                                                                    | `ADAPTED-PORT`      | ADR-0022/0042/0043                                                                                                  |
| D-27 | Prebuilt `dist` bundle vs `tsc lib/` + bundle patch                                                                                                                                                                                                                                                                                                                                                                                                                | `PLATFORM`          | `test/arch/install-surface.test.ts`                                                                                 |
| D-28 | Coverage/knip/dist gates absent here                                                                                                                                                                                                                                                                                                                                                                                                                               | `DESIGN`            | `package.json`, upstream `package.json`                                                                             |
| D-29 | Upstream backlog beyond the cursor                                                                                                                                                                                                                                                                                                                                                                                                                                 | `DEBT`              | `AGENTS.md`, `docs/absorption-plan.md`                                                                              |
| D-30 | Undo entry keyed by `(session_id, path)`, keep-on-stale refusal, configurable undo TTL                                                                                                                                                                                                                                                                                                                                                                             | `ADAPTED-PORT`      | ADR-0060                                                                                                            |
| D-31 | Same-file `text_ref` span copy adopted (`text` xor `text_ref`, omitted `file` = own file, `mode: "copy"` only); the foreign/cut arms it refused now land under E3 (see D-13, D-32)                                                                                                                                                                                                                                                                                 | `ADAPTED-PORT`      | `src/contract.ts`, `src/mutation/engine.ts`, ADR-0003                                                               |
| D-32 | Correlated cut undo: one transaction reverts every member, never one file alone — single-file undo of a member refuses (`E_UNDO_TRANSACTION_OPEN` while open, `E_UNDO_REVERT_FAILED` on a defeated revert); PRE is the canonical image at each member's own ending, no `raw_pre`                                                                                                                                                                                   | `ADAPTED-PORT`      | `src/tool-undo.ts`, `src/undo-edit.ts`, ADR-0061                                                                    |
| D-33 | Bare served-anchor token warning (E4 #264, closes #182): a `text` line that exactly replays a served anchor warns `W_SERVED_BARE_TOKEN` (`MODEL`, one counted hint per call, applied verbatim, never blocks or rewrites); evidence-gated on served, so shape alone never reports and the repeated-content repro stays guidance-only per ADR-0004 §1                                                                                                                | `ADAPTED-PORT`      | `src/hashline/served-guard.ts`, `src/hashline/anchor-pipeline.ts`, `src/mutation/engine.ts`, `src/domain-errors.ts` |
| D-34 | Text-rule prompt parity (E4 #264; upstream be8d8cf/#372 adapted): `text` keeps anchor hashes and `HASH│` prefixes out, never repeats replaced lines, inserts with `at`, and states the served-echo refusal (`E_SUSPICIOUS_TEXT`); producers are `read`, `write`, or a diff (no bash view); seed v1.7.0 → v1.8.0 (the 2026-12-04 trim drops the "human-only" framing of `[USER]` and the echoed-rows bullet, which the refusal text already states; rule unchanged) | `ADAPTED-PORT`      | `src/prompts.ts`, `src/guidance/seed-history.ts`, `test/fixtures/guidance-seeds/v1.7.0/edit.md`                     |
| D-35 | Web-client toolview card: composed host `DisclosureRow` row with a plugin-drawn path chip under the host `Tooltip`, server-v2 anchored rows in the host `DiffBlock` body/line geometry, per-file sections, dry-run/warning chips and a typed refusal row; upstream has no per-file card and no dry-run card state (downstream design) | `DESIGN`            | `src/client/*`, `src/presentation-meta.ts`, ADR-0059, #279–#282, #348                                                   |
| D-36 | Anchor-centred read windows (`around_anchor`, `radius` default 10) resolved through the shared read-only lease gate and merged after resolution; a miss warns instead of failing. Split out of the former D-18 row | `ADAPTED-PORT` | `src/file-view.ts`, `src/lease-source.ts`, ADR-0064 |
| D-37 | Model-facing diff cap: `edit` and both `undo` shapes bound the answer's diff to 400 lines / 80 KiB through one `capDiffBody` seam beside the response composer, and name the truncation with a `re-read file` hint (never a shell remedy). Upstream emits `details.diff` unbounded from `finalizeResult`, for `edit` as well as `undo` — reported as pi-better-edit#390 | `DESIGN` | `src/edit-response.ts` (`capDiffBody`), `test/tools/undo-diff-cap.test.ts`, #366, upstream #390 |
| D-38 | Canonical-path memo for anchor seeding: upstream seeds lexically (`canonicalAnchorPath = resolve`), so there is no traversal to memoize and no symlink-aware identity; downstream keeps the symlink-aware canonical seed (ADR-0013/0058) and adds a bounded process-local memo in `canonicalAsync` only (lexical-path key, one-`lstat` `dev`/`ino`/file-type validation, 60 s TTL, 1024-entry FIFO, `canonicalSync` unmemoized, test-only adapter/clock seam); the cost side of D-09/D-10 | `DESIGN` | `src/canonical-path.ts`, `src/constants.ts`, ADR-0069 |
| D-39 | Store janitor lifecycle GC absorbed (#362, #389–#392) from upstream `8c2504a`/ADR-0037, `80bc8d2` ADR-0045/0046 (declined by #361, owned there) and `1673eb2`: dsh lifecycle mapping instead of pi `session_start`/`session_shutdown` (idle via `Agent.runMaintenance()`, shutdown in effect teardown before detach, no cold open, no hot-path subscription), YAML top-level config spelling, snapshot-epoch foreign predicates, compaction only after a passing deep check with a 250 ms busy budget, and the single notice channel (ADR-0067) in place of pi warning surfaces; the upstream lineage-chunk family has no downstream table. Review-round remediation: the teardown cleanup returns its promise so Cordis awaits pass-then-detach (cold/off/throttled still detaches synchronously), production binds the per-path quarantine/rebuild seam (only corruption-class deep-check throws heal; transient throws are a distinct non-heal outcome), a failed busy-timeout restore after `VACUUM` downgrades the outcome to `failed`, and the downstream-only `danglingSnapshots` family (lineage-less snapshots with lines, unusable on adopt) is retained and documented here; `runJanitorPass` accepts an optional `compactionFloor`. `793250f` was already absorbed via #152/ADR-0057; cursor stays `0b1934c` | `ADAPTED-PORT` | `src/lease-expiry.ts`, `src/store-janitor.ts`, `src/store-compaction.ts`, `src/janitor-lifecycle.ts`, #362 |
| D-40 | Pairing boundary trim ported from upstream `80bc8d2`/ADR-0044 (recorded downstream as ADR-0071 because ADR-0044 is the Windows smoke gate here): `pairSnapshots` zips the provably forced unique common prefix/suffix before the patience engine, `trim?: false` is the differential reference, scan-budget accounting is preserved, and `test/core/pairing-trim.test.ts` pins result equality over randomized and adversarial corpora; no schema, anchor, or payload change | `ADAPTED-PORT` | `src/snapshot-store/pairing.ts`, `test/core/pairing-trim.test.ts`, ADR-0071 |
| D-41 | Perf-absorption T2 v14 storage foundation (#405), adapted from upstream `55e3c1c`, `fc8b55f`, `5db176a`, `9f55a43`, `80bc8d2` (its ADR-0043 stat-identity adoption — an upstream number, not local ADR-0043, which records rejection serves), and `c00d9c0` part c: one guarded `HASH_STORE_VERSION` 13 → 14 bump with packed `file_snapshots.lineage` records (16 bytes per line), `stat_key` + `idx_snapshots_path_stat`, the trigger-maintained `snapshot_committed_bytes` counter, and `line_lineage` retired (DDL out of `ensureSchema`, dropped on a successful migration, `danglingSnapshotDeletionPredicate` reads packed presence). Downstream choices: the migration is `migrateLineageToPackedColumns` on downstream storage seams (`src/snapshot-lineage.ts`, `src/snapshot-store/*`) rather than the upstream snapshot-store kernel; any malformed, out-of-range or non-canonical digest aborts the whole migration fail-closed instead of upstream's per-snapshot quarantine; vacuum prices a missing packed payload as `16 * max(1, line_count)`; v15 and v16 landed later as separate generations (#406, #407; ADR-0070) | `ADAPTED-PORT` | `src/snapshot-lineage.ts`, `src/snapshot-store/committed-bytes.ts`, `src/snapshot-store/lineage-store.ts`, `src/hash-store.ts`, `src/lease-expiry.ts`, ADR-0070, `test/core/store-v14-migration.test.ts` |
| D-42 | Perf-absorption T3 v15 served mirror (#406), adapted from upstream `c00d9c0` parts a/b (#464a/b) plus the bounded mirror cache of #409/#411: one guarded `HASH_STORE_VERSION` 14 → 15 bump rebuilding `served_session_meta` onto nullable `hashes` plus `mirror_mode`/`mirror_snapshot_id`/`mirror_snapshot_hash` while preserving `reported`/`retired`/`canons`/`cards`/`outline_folds`; `migrateLegacyServedMirrors` converts legacy JSON arrays losslessly (dense on an exact committed current-epoch snapshot lineage match, spans only when shorter, otherwise legacy unchanged, corrupt JSON left readable), with guarded UPDATEs; dense reads fail closed on a detached/corrupt binding by clearing the mirror columns and dropping that session's leases while preserving unrelated columns; `SessionView` writes compact mirrors before lease granting with `mirrorOnly` repair semantics; vacuum pins snapshots referenced by a live dense mirror (`updated_at >= now - SERVED_TTL_MS`); v16 landed later as a separate generation (#407; ADR-0070) | `ADAPTED-PORT` | `src/served-mirror-codec.ts`, `src/hash-store.ts`, `src/session-view.ts`, `src/snapshot-store/vacuum.ts`, ADR-0070, `test/core/served-mirror.test.ts`, `test/core/store-v15-migration.test.ts` |
| D-43 | Perf-absorption T3 read/served state (#406, schema v15), adapted from upstream `c00d9c0` parts a/b (served-mirror columns and legacy conversion; D-42 records the rebuild), `6d26c1f` part a (#463a O(window) stat-hit warm read), `e3947ab` part b (#447b count-only decode), `586c658` (#400 sparse lease grants), and `eaaa638` (#411 per-hunk triage, #409 mirror parse cache ported): the served-meta v15 step is a guarded table rebuild preserving every multi-fact column (`reported`, `retired`, `canons`, `cards`, `outline_folds`); an invalidated dense mirror clears the mirror columns and that session's served leases while preserving unrelated meta columns; the read path is structural/count-only with no raw-byte FileIO seam (`sliceVisLines`/`visibleLineCount` over the decoded text); warm stat-window validation binds the snapshot row, content checksum, line count and per-line canon/anchor checks across the window with BOM/CR/1 MiB gates; leases are granted sparsely from committed diff rows plus drift rows via the edit response, drift scan and undo (`leaseRows`/`refreshRemaining`, 60 s horizon); #411 leftovers are dispositioned in ADR-0070 | `ADAPTED-PORT` | `src/hash-store.ts`, `src/served-mirror-codec.ts`, `src/session-view.ts`, `src/mutation.ts`, `src/edit-response.ts`, `src/file-view.ts`, `src/hashline/hash.ts`, `src/text-decode.ts`, `src/snapshot-store/lineage-store.ts`, `src/snapshot-store/vacuum.ts`, ADR-0070, `test/core/store-v15-migration.test.ts`, `test/core/sparse-lease-grant.test.ts`, `test/core/read-warm-window.test.ts` |
| D-44 | Perf-absorption T4 v16 chunked lineage storage (#407), adapted from upstream `e67d26d` (#465): one guarded `HASH_STORE_VERSION` 15 → 16 bump with content-addressed 1024-line chunks (`lineage_chunks`, dual-seed `xxh32` keys), `file_snapshots.lineage_mode` (`chunked` 8-byte-per-chunk manifest vs legacy packed 16-byte-per-line blob), the trigger-maintained `snapshot_chunk_bytes` counter (bytes + generation, out-of-band REPLACE drift reconciled at readiness), and mode-aware committed-byte pricing (chunked rows price manifest bytes, zero for an empty manifest; legacy rows keep packed length with the `16 * max(1, line_count)` fallback). The v14 packed payload is the chunk data: each chunk holds the same 16-byte-per-line records, while `file_snapshots.lineage` becomes the manifest. Committed-base and chunk counters stay separate: `snapshot_committed_bytes` prices manifests and legacy rows, `snapshot_chunk_bytes` prices deduplicated chunks, and vacuum totals the two so each shared chunk is counted once. Downstream choices: no upstream store-kernel or served-session layout — the seams live on `src/snapshot-lineage.ts`, `src/snapshot-store/*` and `src/hash-store.ts`; `migrateLineageToChunked` runs inside the `migrateForward` transaction between `migrateLineageToPackedColumns` and the served-mirror steps, with a stale chunked mode beside a NULL lineage cleared first so downgraded-stamp sources reconvert; invalid packed rows are skipped fail-closed and left packed and readable (`lineage_mode IS NULL`); every read (lineage, views, stat/range, anchor words, positions, entries, mirror dense bindings and legacy mirror conversion) resolves through `resolveSnapshotLineageBytes`; commits write chunked manifests with predecessor chunk diffing and clear the validated-chunk cache after transaction rollback; `snapshotRangeFor`/`statSnapshotRangeFor` fetch only overlapping chunks, windowed warm validation validates in-window records from those range bytes, yet `FileView.hashes` still requires full anchor assembly — a documented range-validation/full-hash-array contract deviation; `deleteByPath` and the foreign-generation sweep reclaim unreferenced chunks; janitor reports reclaimed chunk bytes (`reclaimedLineageBytes`) and deletes chunkless chunked rows through JS chunk-presence validation; v16 is the final schema in the chain (no v17 planned) | `ADAPTED-PORT` | `src/snapshot-lineage.ts`, `src/snapshot-store/chunk-bytes.ts`, `src/snapshot-store/committed-bytes.ts`, `src/snapshot-store/lineage-store.ts`, `src/hash-store.ts`, ADR-0070, `test/core/store-v16-migration.test.ts` |
| D-45 | Use-time corruption quarantine with guarded SQLite handles (#418; upstream `c70b049` and `9b3e763`): `openDb` wraps the raw `DatabaseSync` with a Proxy before `buildStore`, so the per-path cached handle, `openDatabaseAtPath`, domain-store closures, and `WeakMap` caches share one handle identity per open; cached `prepare`/`exec` and statement `get`/`all`/`run`/`iterate` wrappers resolve live prototype methods and cache own-property overrides lazily through `OwnOverrideBinding`; guarded iterator `next`/`[Symbol.iterator]` catch lazy iteration failures. Corruption-class errors arm at most one per-path heal and rethrow the original error; non-corruption errors pass through. The heal routes through downstream `rebuildStoreAtPath` (rebuild-exclusive slot barrier, quarantine siblings, reopen) instead of upstream's direct shutdown, and `loadHashStore` joins the armed heal. `store-retry.ts` owns the contention budget with a precomputed default and allocation-free fast path; downstream keeps its 1000 ms × 4 attempts + 3 × 100 ms (4300 ms) production envelope instead of upstream's 250 ms × 8 + exponential/jitter constants. Upstream build-dist/benchmark external alignment is not copied. No schema bump; cursor unchanged | `ADAPTED-PORT` | `src/hash-store.ts`, `src/store-retry.ts`, `src/constants.ts`, ADR-0072, `test/core/hash-store-use-time-quarantine.test.ts`, `test/core/hash-store-guard-wrappers.test.ts`, `test/core/hash-store-busy-budget.test.ts` |
| D-46 | Windowed-anchor-output contract for chunked warm reads (#419; intent from upstream `6d26c1f` #463, adapted to downstream v16 chunked lineage): served page/window requests resolve their merged line ranges after decode (offset/limit, overlapping/touching/past-EOF windows, and `around_anchor` via the existing lease source) and validate each range from `statSnapshotRangeFor`/`resolveSnapshotLineageRangeBytes` bytes — line count, checksum/epoch, range start, byte length/record count, canon/anchor pairs, uniqueness and retired exclusion — without `statSnapshotFor`/`snapshotViewFor`/`getSnapshot`/`latestLineageFor`. `FileView.hashes` stays full for full/cold reads; warm range output carries only requested range anchors plus `statWindow` (`snapshotHash`, `statKey`, line count, ranges), and `fmtReadPreview` slices those ranges per rendered run. `readAndServe` derives canons only for ranges and `recordServed` uses the precomputed snapshot hash plus the new `adoptStatWindow` lineage-store adoption/lease grant (re-validating the stat row and range records in-transaction) instead of `commitSnapshot` with full hashes; failed adoption falls into the existing serve rollback path. Missing/corrupt/mismatched/BOM/CRLF/over-budget ranges fall back to full validation unchanged; `around_anchor` line resolution still uses `positionsByIdentity` (its residual full-identity read is not range-scoped). No schema change; cursor unchanged | `ADAPTED-PORT` | `src/file-view.ts`, `src/hashline/hash.ts`, `src/read-and-serve.ts`, `src/session-view.ts`, `src/snapshot-store/lineage-store.ts`, ADR-0073, `test/core/read-window-anchor-output.test.ts`, `test/core/read-warm-window.test.ts`, `test/core/chunk-range-read-407.test.ts` |

## 11. Port decision checklist

Before absorbing an upstream commit:

1. **Classify the host seam.** If it touches extension registration, TUI, bash, search, or
   pi-lens, decide whether dsh has a carrier at all. No carrier means `UPSTREAM-ONLY`, not
   "port later by default".
2. **Re-derive anchor math.** A width change requires an `ANCHOR_GENERATION` bump, and the
   digit-reservation arithmetic derives from `HASH_LEN`; any 3-char, content-only, or
   `238,328` assumption must be recomputed for the 4-char file-scoped model.
3. **Check the payload lineage.** Downstream accepts `text` xor `text_ref` plus legacy folds and `at`; a `replace_with` item is refused. An upstream payload change may be a contract break here, not a
   rename.
4. **Map the config rung.** `settings.json` project/global ladders map to `config.yaml` or
   env; a new upstream key needs a local spelling and a default.
5. **Map the store schema.** A new table or column must respect the downstream version gate
   and the legacy-table migration seam.
6. **Land the decision.** Behavior with no ADR is incomplete (`docs/agents/upstream-sync.md` step 7). Amend an
   existing ADR when the decision extends one.
7. **Update this ledger.** Move the row's class, update the pins and the backlog count, and
   record the per-commit verdict in `docs/absorption-plan.md`.

## 12. Non-goals

- This file does not restate `docs/absorption-plan.md` per-commit verdicts.
- It does not claim upstream is ahead in every row. Downstream has capabilities upstream
  cannot have (agent-scope reclaim, presets, guidance, fs policy).
- It does not treat a missing upstream feature as a defect. `UPSTREAM-ONLY` is a state, not a
  verdict.
