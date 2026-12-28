<p align="center">
  <img src="assets/logo.svg" alt="dsh-better-edit" width="200">
</p>

<h1 align="center">dsh-better-edit</h1>
<p align="center">
  <strong>High-precision, hash-anchored file editing for DeepSeek Harness (dsh).</strong><br>
  Replaces fragile line numbers and token-wasting code echoes with content-addressed line hashes &mdash; 0 silent miswrites, 0 token re-reads.
</p>
<p align="center">
  <strong>English</strong> ·
  <a href="README.zh.md">简体中文</a>
</p>

<p align="center">
  <a href="#why-you-need-it"><img src="https://img.shields.io/badge/why-hashline-blue?style=flat" alt="why hashline"></a>
  <a href="#quick-start"><img src="https://img.shields.io/badge/quick_start-30s-brightgreen?style=flat" alt="quick start 30s"></a>
  <a href="#benchmark"><img src="https://img.shields.io/badge/correctness-23%2F23-success?style=flat" alt="23/23 battery"></a>
</p>

<p align="center">
  <a href="#why-you-need-it">Why You Need It</a> •
  <a href="#core-pillars">Core Pillars</a> •
  <a href="#quick-start">Quick Start</a> •
  <a href="#tools">Tools</a> •
  <a href="#benchmark">Benchmark</a> •
  <a href="#how-anchors-work">How Anchors Work</a> •
  <a href="#development">Development</a>
</p>

<p align="center">
  <img src="https://img.shields.io/github/v/release/Rianico/dsh-better-edit?label=version" alt="Version">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MITNC--1.1-red.svg" alt="License: MITNC-1.1"></a>
  <img src="https://img.shields.io/badge/DeepSeek_Harness-Plugin-blueviolet.svg" alt="DeepSeek Harness Plugin">
  <img src="https://img.shields.io/npm/dm/dsh-better-edit" alt="npm downloads">
</p>

<p align="center">
  <img src="assets/banner.svg" alt="file.ts → read → 4-char anchored rows → edit by anchor → diff with fresh anchors" width="900">
</p>

---

> **What is `dsh-better-edit`?**
> A high-precision file editing plugin for [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai) that replaces volatile line numbers and token-wasting code echoes with immutable, content-addressed, file-scoped 4-character line hashes (`szJx│code`).
>
> **Core Philosophy:** Local compute is free; **the model's context window is the most precious resource**. By shifting verification, snapshotting, and alignment to the host, `dsh-better-edit` slashes output tokens by 40–60%, auto-rebases external file drift (e.g., Prettier, Git), and eliminates silent miswrites without forcing full-file re-reads.

---

## Why You Need It

### The 3 Fatal Editing Traps of Autonomous Coding Agents

File editing is the #1 point of failure for autonomous agents. Traditional tools break down in three distinct ways:

| Fatal Trap in Traditional Tools | Why It Breaks Agents                                                                                                             | How `dsh-better-edit` Solves It                                                                                                                                                                                 |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`str_replace` Token Bleed**   | Must re-type 30+ lines of unchanged code just to change 1 line ($O(S+R)$), burning expensive output tokens (billed ~5–6× input). | **$O(R)$ Payloads**: Sends only two 4-char hashes (`anchor_from`, `anchor_to`) + replacement. Cuts output tokens by 40–60%.                                                                                     |
| **Line-Number Coordinate Rot**  | Inserting 1 line shifts all line numbers below it. Agents suffer off-by-one errors or must repeatedly re-read the file.          | **Position-Independent Anchors**: Line hashes follow content, not line coordinates. Exterior shifts auto-rebase cleanly.                                                                                        |
| **Silent Miswrites & Drift**    | Duplicate lines match the wrong function; external formatters (Prettier) or git updates cause blind overwrites or fatal errors.  | **Content-Addressed Line Verification**: anchors derive from raw line bytes, unique via coprime probing; a re-indent survives through the lease; interior whitespace significant; fail-closed reject-and-serve. |

---

## Core Pillars

### 1. 🪙 Token Economics (40–60% Context Savings)

- **$O(R)$ Edit Payloads**: The model emits only `{ "path": "...", "edits": [["a1b", "c3d", "..."]] }`, never echoing existing code.
- **Self-Serving Diffs**: Every applied edit returns fresh anchors in the post-edit diff — zero re-read roundtrips to chain edits.
- **Zero-Token Auto-Rebase**: Non-conflicting exterior shifts resolve locally without agent intervention — 0 tokens, 0 retries.
- **Atomic Multi-Item Batches**: Apply up to 32 same-file edits in one tool call; overlapping spans abort atomically (`[E_BATCH_ABORT]`) before touching disk.

### 2. 🛡️ Resistance to External Writes (Drift & Concurrency)

- **Edge-Whitespace Tolerance**: Anchors derive from the line's raw bytes; the alignment digest trims one leading and one trailing whitespace run. A re-indent or trailing-space strip keeps the held anchor valid through the lease (the spelling rotates with the bytes, the lease does not); interior whitespace — inside string literals too — is significant, and a change to it rejects fail-closed.
- **Exterior Shift Auto-Rebase**: External edits, git checkouts, or background processes outside the edit span rebase seamlessly without agent intervention.
- **Fail-Closed Reject-and-Serve**: Contested interior spans fail closed without disk corruption and immediately return fresh on-disk rows in the error (`[E_STALE_RANGE]`, `[E_UNSERVED_RANGE]`) — those rows are **recorded as served** (rows, canons, snapshot and leases, exactly like a `read` of those lines), so retry needs no `read`. Two exceptions keep the report honest: a refusal raised after an earlier item of the same call already changed the temporary buffer shows no rows and names the current-file lines an anchored read would serve, and a window whose echoed anchor the served mirror already holds elsewhere is not recorded and says so.
- **Session-Keyed Leases**: Leases are isolated per session, preventing cross-agent race conditions or state pollution.

### 3. 🎯 Zero Silent Miswrites

- **Decoupled Line Identity**: Lines are verified against served snapshot lineage, not ephemeral line coordinates.
- **Collision-Free Anchors**: Coprime bitset probing ensures duplicate lines in a file receive distinct, unambiguous 4-character hashes, and the all-digit spellings are reserved so a bare anchor can never read as a line number.
- **No Heuristic Guessing**: Retires fuzzy matching. If an anchor cannot be unambiguously resolved, it fails closed safely.
- **Persisted Undo**: `undo_last_edit` restores the previous content at the **effective EOL** as UTF-8 (BOM and original anchors too, persisting across session restarts). A pre-edit mixture of line endings is **not** restored — the revert writes one ending and says so; a migrated legacy file comes back as UTF-8 text — the revert names the abandoned codec and its BOM, but the original bytes do not come back. Only **your** edit is reverted: the entry is keyed by session and path, so a peer session's edit is never undone; if the file changed since your edit, the revert refuses, **keeps the entry**, and writes nothing.

---

> _"The harness — not the model — is the bottleneck."_ — Can Bölük, [_The Harness Problem_](https://stencil.so/blog/the-harness-problem)
>
> **3 calls vs 6 · -55.8% tokens · 23/23 correctness.** Tested on realistic external-drift refactoring against OMP wrapper. Payload numbers are deterministic — see [Benchmark](#benchmark).

## Quick Start — install to verified edit in 30s

### Install (pick one)

```sh
npx @deepseek-ai/dsh plugin --profile web add github:Rianico/dsh-better-edit   # from github
npx @deepseek-ai/dsh plugin --profile web add dsh-better-edit                 # from npm
npx @deepseek-ai/dsh plugin --profile web add /path/to/dsh-better-edit       # local
```

No config. Next session runs with hashline tools. Verify:

```sh
dsh --profile <name> --dump-config   # shows "# == dsh-better-edit" layer
```

| Requirement |                                                                                   |
| ----------- | --------------------------------------------------------------------------------- |
| Node        | `>=24` (per `engines.node`; a newer dsh host may require a higher minimum)        |
| Profile     | `dsh` profile (`dsh plugin` creates one)                                          |
| Backends    | sandboxed / remote `ctx.fs`                                                       |
| dsh         | `0.2.1-rc.2` (verified end-to-end; `0.1.6-alpha.2` was the last pre-0.2 baseline) |

**dsh 0.2.0+ is supported.** Registration uses `agent/created`, path resolution follows the session's live working directory (`workingDirectory`, with the session header as the pre-0.2.1 fallback), and tool-guidance order comes from `systemPrompt.getSectionOrder`. There is no peer range and no runtime version probing: compatibility comes from that stable surface plus optional-service fallbacks, so a composition that omits `workingDirectory` or `agentPresets` keeps working.

### See it work

`read` serves `HASH│content` — the hash _is_ the address:

```text
ve7x│function hello() {
szJx│  console.log("world");
kQmx│}
```

`edit` by hashes — always lands where you meant:

```json
{ "path": "src/main.ts", "edits": [["szJx", "szJx", "  console.log('hi');"]] }
```

Returns a diff with fresh anchors — next edit needs no `read`:

```text
- szJx │   console.log("world");
+ a3mx │   console.log('hi');
  kQmx │ }
```

Under `hint` mode a removed row this session never served renders the empty gutter (`-   │content`) instead of an anchor, and a folded deletion appends ` (N unserved)` to its `[N lines deleted]` marker — the diff never hands back an anchor the session cannot honour.

**Position-free in one line:** `read 1..5` → `insert @0` → `edit 10..12` still verifies `10..12` (`resist` mode). **Multi-session honesty:** `A:10..12+1` shifts `B:20..30→21..31` → `B` passes (drift notice); `B:12..13` overlapping `A` → `E_STALE_RANGE` + fresh rows, one retry.

Batch atomically — one `edit`, up to 32 same-file ranges:

```json
{
  "path": "src/main.ts",
  "edits": [
    ["a1bx", "a1bx", "new line 1\n"],
    ["c3dx", "c3dx", "new line 2"]
  ]
}
```

One fails → none write (`[E_BATCH_ABORT]`).

> [!TIP]
> **Want proof before you install?** Upstream [23/23 battery](https://github.com/Rianico/pi-better-edit/blob/main/benchmarks/README.md) runs no LLM — stale edits are rejected every run. Same algorithm.

### Configuration

Tenancy and prompt guidance declare once, read at `agent/created`, no code change.

**Store** central by default `$DSH_HOME/plugins/dsh-better-edit/runtime/<name>-<hash8>/` (`ls`-readable + `.wsPath` sidecar). Each plugin schema generation owns its file — `hash-store-v<schema>.sqlite` — so a rollback opens its own store instead of being refused; when that file is absent the build snapshots the newest store it understands (`VACUUM INTO`) and migrates the copy forward, leaving the source byte-identical. Undo does not cross a downgrade, and the newer generation stays for the next upgrade; the janitor keeps the current and previous generation in a live directory, pruning only generations older than the current one and only under age or byte-cap pressure. DBs are disposable caches — `rm -rf runtime/<name>-<hash8>/` is safe, rebuilt on next `read`.

```yaml
# $DSH_HOME/plugins/dsh-better-edit/config.yaml
storeDir: central # central | workspace | /abs
autoGitignore: false
spanMode: hint # hint | strict — strict refuses an interior line never served (audit/CI)
eol: AUTO # AUTO (file's dominant, then OS) | LF | CRLF | CR — LF for .gitattributes repos
undo_ttl_s: 604800 # 7d, -1 forever
storeMaxAgeS: 2592000 # 30d janitor
storeMaxTotalBytes: 524288000 # 500 MB LRU
janitor: on # on | off — per-store pass sweeping expired/foreign/dangling rows when due
janitorIntervalMs: 86400000 # 24h between completed janitor passes (persisted in the store meta map)
janitorBatchSize: 64 # max rows deleted per janitor statement loop
```

Env overrides yaml (`DSH_BETTER_EDIT_STORE_DIR`, `DSH_BETTER_EDIT_AUTO_GITIGNORE`, `DSH_BETTER_EDIT_SPAN_MODE=hint|strict`, `DSH_BETTER_EDIT_EOL`, `DSH_BETTER_EDIT_STORE_JANITOR=on|off`, `DSH_BETTER_EDIT_STORE_JANITOR_INTERVAL_MS`, `DSH_BETTER_EDIT_STORE_JANITOR_BATCH_SIZE`).

**Store janitor compaction** — after a successful per-store janitor pass whose deep check passes, the store runs SQLite `VACUUM` only in autocommit, only when free pages are at least 25% of the file and at least 1 MiB, under a short busy budget that is restored afterward (`src/store-compaction.ts`). The pass reports a structured compaction outcome (`completed`/`skipped`/`in-transaction`/`no-free-pages`/`below-threshold`/`busy`/`failed`) with bytes before and reclaimed; busy or failed compaction never throws out of the pass. When a pass did observable work it publishes exactly one contained plugin notice summarizing the deleted families, the compaction outcome, and any heal; a clean no-op stays silent, and the notice path never depends on a live console. Per-store passes run off the tool path only — steady-state through `Agent.runMaintenance()` at the `agent/status` idle boundary, and at shutdown inside the per-agent effect teardown before store detach, never opening a cold store.

**Store lifetime** — the store closes itself. The last agent to detach releases its workspace's handle: synchronously when nothing is in flight, after the in-flight work drains otherwise. A workspace shared with another agent stays open while any agent still holds it. Closing deletes no data — undo history survives, so a resumed session can still `undo_last_edit`. A host that must free a directory calls `releaseHashStore(cwd?: string, options?: { force?: boolean }): Promise<boolean>`: a graceful release refuses (`false`) while an agent holds the path and otherwise drains and closes; `force` clears the claims, drains and closes; omit `cwd` to target every open store. It returns `true` only when every targeted path settled its drain and closed. Another agent or an in-flight operation keeps the store open, so deleting the workspace or runtime-cache directory stays blocked until the last claim's close; call force-release only when no new store calls will start, and expect a load that overlaps a release to reject with `hash store: released while the store was opening`. See [ADR-0057](docs/adr/0057-session-scoped-per-workspace-store-lifecycle.md).

**Span mode** — `strict` for audit, CI or review sessions where an unreviewed interior must never be replaced; `hint` for interactive work where the model usually knows the span it replaces. `hint` (the default) applies the edit and discloses it with `[W_UNSERVED_INTERIOR]`, naming the replaced file-line count, the unserved count and the exact absolute file lines as compressed runs; `strict` refuses before any write with a rowless `[E_UNSERVED_RANGE]` carrying the same facts. One formatter owns both voices, so their grammar and list compression cannot drift ([ADR-0053](docs/adr/0053-unserved-interior-one-formatter.md)). No per-call override — the profile owns the policy. See [ADR-0045](docs/adr/0045-strict-span-mode.md).

**Line endings** — every `edit` writes **one** effective EOL, resolved `DSH_BETTER_EDIT_EOL` > `eol` (config) > the file's dominant terminator (whole file; ties prefer LF, then CRLF, then CR) > the system ending (`\r\n` on Windows, `\n` elsewhere). `AUTO` follows the file's dominant ending, and a file that spells **no** terminator falls back to **the system ending** — so the same edit writes `\r\n` on a Windows host and `\n` on a Linux host. Set `eol: LF` in cross-platform repositories that rely on `.gitattributes` and need one spelling on every host; `LF`/`CRLF`/`CR` force that ending. A file that mixes endings says so on read — `[W_MIXED_EOL] Mixed EOL: 2 CRLF, 1 LF. All edits normalize to CRLF (file).` — and an edit that re-spells terminators reports `[MODEL] [W_EOL_REWRITTEN] EOL normalized to CRLF (file): 1 terminators changed. Undo restores normalized content.` `undo_last_edit` restores at that same effective EOL and names it when a pre-edit mixture could not come back.

**File encoding** — a `read` records the file's `{encoding, hasBOM}` and a later write must reproduce those bytes through a text-only seam that always encodes UTF-8. A legacy file that cannot round-trip (UTF-16, or `windows-1251` with non-ASCII content) therefore refuses with `[E_ENCODING_UNWRITABLE]` — nothing is written, nothing is silently transcoded, and the served anchors still describe the bytes on disk. A conversion needs an explicit consent and a UTF-8 target, and the default is `refuse`: name `allow_encoding_migration: "utf8"` or `"utf8bom"` on the `edit` payload for one call, or set the standing `allowEncodingMigration` setting (`refuse | utf8 | utf8bom`) in `$DSH_HOME/plugins/dsh-better-edit/config.yaml` (env override: `DSH_BETTER_EDIT_ALLOW_ENCODING_MIGRATION`); the legacy `normalizeToUtf8: true` is still honoured as `"utf8"`. `"utf8"` writes the migrated file without a BOM; `"utf8bom"` writes one leading `EF BB BF`, which BOM-aware readers decode as UTF-8. The conversion is a one-way door the applied result carries as `[W_ENCODING_MIGRATED]` and the revert names but never reverses (`undo_last_edit` restores the text as UTF-8 — behind the target's BOM after a `"utf8bom"` migration — while the original codec and its BOM are gone). Reopen bytes under another codec with `read({ encoding })` (e.g. `windows-1251`); the `autoGuessEncoding` gate (`DSH_BETTER_EDIT_AUTO_GUESS_ENCODING`, default `false`) auto-decodes only after deterministic BOM → strict-UTF-8 detection fails: a guess it is not confident about is reported on the read together with its Top-3 candidates, and a file it cannot decode is refused with the Top-3 for the model to pick from. Guessing ranges over `supportedEncodings` (`DSH_BETTER_EDIT_SUPPORTED_ENCODINGS`, default `gbk, big5, shift_jis, euc-kr, windows-1251, iso-8859-1`); UTF-8 is always accepted outside that list — the deterministic BOM → strict-UTF-8 pass runs before any guessing. An ASCII-only file under a legacy name is byte-faithful and edits silently at every consent — its bytes are already UTF-8 and no BOM is added.

**Guidance per preset** — `tool:read` / `tool:edit` / `tool:undo_last_edit` are plain markdown per preset at `$DSH_HOME/plugins/dsh-better-edit/<preset>/<section>.md`. The default order is the harness's own tool slot (`systemPrompt.getSectionOrder`: `1100` read, `1300` edit, `1310` undo), so a band change upstream moves the sections with it. A fresh install seeds the shipped presets — `standard`, `ptc`, `minimal`, `cordis` — with the compiled default body and writes **no** `order:` fence; a hand-written `order` front-matter still pins a custom position. An unmodified seeded file refreshes itself when a release changes the compiled default, while a file you edited is preserved byte-identically and listed in one boot warning — together with any stale or customized file in a custom preset. A deliberate blank (`---\n---\n`) is preserved silently. Delete or empty a file → the default re-seeds at next boot. A local override that diverges from the default appends the `[USER] [W_PROMPT_DIVERGED]` footer to its section text. See [ADR-0052](docs/adr/0052-guidance-seed-provenance-and-upgrade-lifecycle.md).

## Why Hashline

**Verified against what was served.** Every line the session has served evidence for is checked against `read`/diff/rejection rows. The two **boundary** anchors must still resolve, but a boundary pair does not prove the model saw the lines between them: on the leased route it can authorize a span across unserved **interior** lines, so a never-served line is not by itself a refusal (`hint` discloses the replaced interior; `spanMode: strict` refuses it). Read one contiguous range when the interior matters. A stale boundary → `[E_STALE_RANGE]`/`[E_UNSERVED_RANGE]` + fresh `HASH│content` recorded as served, so the retry needs no `read`; a refusal that shows no rows (a changed batch buffer, `[E_TARGET_LOST]`, an unresolved anchor) records nothing and names the read. Session-scoped — sub-agent serves never validate main edits.

**Content-addressed, file-scoped.** The base index is `xxh32` over the line's raw bytes, seeded by `xxh32` of the file's canonical absolute path, in a space of `62⁴ = 14,776,336` spellings. The 10,000 all-digit spellings are reserved, leaving `14,766,336` allocatable — so a bare anchor can never read as a line number. `canon(line)` — one leading and one trailing whitespace run trimmed — is the alignment digest that pairs snapshots and verifies served evidence. Re-inserting identical text keeps its hash; a re-indent or trailing-space pass between edits rotates the spelling but not the lease, so the held anchor keeps working. Interior whitespace is significant — `"a b"` and `"ab"` are different lines, even inside a string literal. Unique by bitset probing — `}`/`import` repeats never collide. Two caps, one fact each: `read`/`edit` admit 200,000 lines per file (`[E_LARGE_FILE]`, `limitKind: "lines"`), while the allocator can hand out at most the `14,766,336` unreserved spellings (`limitKind: "hash-space"`).

**No loop, no ritual.** No-op → `No changes made`; same no-op ×3 → `[E_NOOP_LOOP]`. Diff and row-carrying rejection rows count as serves — only a rowless refusal names a `read`, and `read` is recovery, not ritual.

### Token economics

Envelope change: hoist `path`, `edits:[[from,to,text]]`, never repeat `old_string`.

| snapshot              | `str_replace` |         `edit` |   `edit` multi |   OMP per-edit |      OMP batch |
| --------------------- | ------------: | -------------: | -------------: | -------------: | -------------: |
| pinned 12-edit corpus |         1,015 | 609 **-40.0%** | 582 **-42.7%** | 590 **-41.9%** | 480 **-52.7%** |
| local snapshot        |           358 | 272 **-24.0%** | 241 **-32.7%** | 268 **-25.1%** | 180 **-49.7%** |

Percent vs `str_replace`. External row pinned corpus, `cl100k_base`; local `npm run benchmark` in upstream.

| engine          | calls | tokens |      saved | ok  |
| --------------- | ----: | -----: | ---------: | :-: |
| OMP             | **6** | 28,467 |          — | ✅  |
| hashline `edit` | **3** | 12,593 | **-55.8%** | ✅  |

Single stochastic run, `opencode-go/gpt-5.6-luna` high. [Artifact](https://github.com/Rianico/pi-better-edit/blob/main/benchmarks/results/2026-08-17-practical-token-benchmark.md).

> **Scope & honesty.** Payload deterministic; practical run stochastic. We measure **payload + round-trips**, not throughput. Retries are where the gap is largest — see [edge cases](#comparison).

## Tools

| Tool             | What it does                                                                                                                                                                                                                                                    |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read`           | `HASH│content` with `offset`/`limit`; `mode: "verbatim"` for plain text (no anchors, nothing served); `mode: "outline"` for declaration rows only; `windows` of line ranges or `around_anchor` ranges; `[Showing N-M of T]` paging; `>200KB` lines show marker  |
| `read_skill`     | Plain text, no hashes, no serves — editing after it needs a serve                                                                                                                                                                                               |
| `edit`           | `{file, edits:[[from,to,text]]}` (named objects too; `path`/`file_path` aliases fold), `""` deletes, atomic ≤32, verify-then-write; `text_ref` spans copy/cut served bytes (`file?` names another file, `"cut"` retires the span under one ordered transaction) |
| `undo_last_edit` | `{path}` restores last edit at its effective EOL as UTF-8 (BOM/anchors too), names a lost mixture or a migrated codec+BOM, persisted                                                                                                                            |

Read modes and windows follow upstream's payload where this host can honour it. `mode: "served"` (default) is the anchored rows above; `mode: "verbatim"` renders plain text, allocates no anchors, records nothing as served and leaves reported drift alone — paging, the per-line cap and the union merge behave identically, with row sizes computed without the anchor prefix. `windows` accepts `{ offset, limit? }` (limit defaults to 50) and `{ around_anchor, radius? }` (radius defaults to 10) in one call; an anchor window centres on the anchor's current line through the session's served lease and clamps to the file, and an anchor that no longer resolves omits only its own window with one leading warning. A windowed `served` read also opens with one `◤` line naming its enclosing chain (at most three levels, `in` when the window ends inside the innermost span, `starts in` otherwise, with the span's extent and a sanitized name); whole-file reads, equal-span windows and unsupported paths stay silent. `mode: "outline"` serves one leased anchor per symbol declaration line with a `◤ outline · <path> · N symbols in M lines · K folded regions` banner, ignores caller `windows`/`offset`/`limit` with one `[Window warning: caller windows ignored in outline mode]`, and answers `[No symbols found.]` when the file has no symbols or no grammar is available. Code notes and outlines ride an optional `web-tree-sitter` runtime whose grammars are fetched lazily from versioned URLs pinned by SHA-256 and cached under the plugin home; the bash view stays outside it. An outline records the gaps between declaration rows, so a multi-line replacement whose interior crosses an unserved folded body refuses with `E_STALE_RANGE` and fresh rows until those lines have been read; single-line edits and point insertions apply normally.

`write` stays, but refuses an exact `HASH│` echo for same `session/path/line` before dispatch.

**`str_replace_editor` shadow (opt-in).** When the agent's preset composes the host's [`@deepseek-ai/dsh-tool-str-replace-editor`](https://www.npmjs.com/package/@deepseek-ai/dsh-tool-str-replace-editor), the plugin registers its own `str_replace_editor` on the agent layer: same `view` / `str_replace` / `insert` / `create` commands under encoding governance, with `undo_edit` refused by `[E_UNSUPPORTED]`. The shipped presets (`standard`, `ptc`, `minimal`, `cordis`) compose `tool-fs` (`read`/`write`/`edit`) instead, so a stock session has no `str_replace_editor` at all — mount the package in a custom composition to opt in. Two contract deltas: the shadow reports `[E_FILE_EXISTS]` where the built-in reports `FS_ALREADY_EXISTS` for a `create` on an existing path, and its `view`/`str_replace`/`insert` serve no anchors — run `read` before the next hashline `edit`.

### Error codes

| Code                        | Meaning                                                                                                                                                                              | What to do                                                                                                                                                                                                                   |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[E_BAD_PAYLOAD]`           | Request shape is wrong (unknown field, missing `file`, bad tuple)                                                                                                                    | Fix the shape and resend                                                                                                                                                                                                     |
| `[E_MALFORMED_ANCHOR]`      | The anchor token is not a bare 4-char anchor (pasted block, pseudo-anchor, or wrong width)                                                                                           | Pass the bare 4-char anchor and retry                                                                                                                                                                                        |
| `[E_UNKNOWN_ANCHOR]`        | The anchor was never served for this file; an all-digit spelling is reserved, so it is never served                                                                                  | `read` the file for fresh anchors                                                                                                                                                                                            |
| `[E_FOREIGN_ANCHOR]`        | The anchor resolves in this file but is leased to another path (a symlink and its target disagree on the path key)                                                                   | Use anchors served for this path                                                                                                                                                                                             |
| `[E_STALE_ANCHOR]`          | The anchor does not resolve here: the line's content changed since it was served, or the anchor was minted for another file (a cross-file paste)                                     | `read` for fresh anchors                                                                                                                                                                                                     |
| `[E_AMBIGUOUS_MATCH]`       | `str_replace` `old_str` matches more than once                                                                                                                                       | Narrow `old_str`                                                                                                                                                                                                             |
| `[E_NO_MATCH]`              | `str_replace` `old_str` is absent                                                                                                                                                    | Re-`view` and retry                                                                                                                                                                                                          |
| `[E_EMPTY_RANGE]`           | The edit would empty a non-empty file                                                                                                                                                | Use `write`                                                                                                                                                                                                                  |
| `[E_STALE_RANGE]`           | The served range changed on disk                                                                                                                                                     | Apply the echoed fresh rows (recorded as served); a rowless refusal names the `read`                                                                                                                                         |
| `[E_UNSERVED_RANGE]`        | A boundary anchor never resolved, or — in `strict` — the span replaces interior lines never served                                                                                   | `hint`: use the echoed rows (recorded as served), or `read` when the refusal is rowless. `strict`: the rowless refusal names the replaced file-line count, the unserved count and the exact absolute file lines; `read` them |
| `[E_UNVERIFIED_RANGE]`      | A boundary anchor could not be verified against served state                                                                                                                         | `read` and retry                                                                                                                                                                                                             |
| `[E_SUSPICIOUS_TEXT]`       | Replacement text carries copied `HASH│` or diff-preview markers                                                                                                                      | Remove them and resend                                                                                                                                                                                                       |
| `[E_BLIND_REPLACE]`         | `str_replace_editor` ran before `view`, or a host observation policy (`fs/write-intent`) rejected a `write` with `FS_NOT_OBSERVED` (no plugin blind-write guard on built-in `write`) | `view` / `read` first                                                                                                                                                                                                        |
| `[E_TARGET_LOST]`           | The target vanished or changed identity mid-operation                                                                                                                                | `read` and re-target                                                                                                                                                                                                         |
| `[E_BATCH_ABORT]`           | One or more items failed; nothing was written. The verdict reads `Batch rejected: K of N edits failed`, then one `- edits[i] (path) [E_*]:` bullet per failure                       | Fix each failing bullet and resend the batch                                                                                                                                                                                 |
| `[E_NOOP_LOOP]`             | The same no-op edit was submitted three times. A row-carrying refusal shows the range and records it as served; a changed-buffer refusal shows no rows and names the read            | Change the edit, or retry with the shown anchors when rows are served                                                                                                                                                        |
| `[E_ACCESS]`                | The path is not readable or writable                                                                                                                                                 | Fix the permission                                                                                                                                                                                                           |
| `[E_NOT_FOUND]`             | No such file                                                                                                                                                                         | Check the parent directory                                                                                                                                                                                                   |
| `[E_FILE_EXISTS]`           | A `create` target already exists                                                                                                                                                     | Choose a new path                                                                                                                                                                                                            |
| `[E_UNSUPPORTED_FILE]`      | Directory, binary, or non-text file                                                                                                                                                  | Choose a text file                                                                                                                                                                                                           |
| `[E_ENCODING_UNWRITABLE]`   | The recorded encoding cannot be reproduced by a UTF-8 text write                                                                                                                     | Send `allow_encoding_migration: "utf8"` or `"utf8bom"` on the edit (or set `allowEncodingMigration` in `$DSH_HOME/plugins/dsh-better-edit/config.yaml`), or re-encode the file outside the plugin                            |
| `[E_UNSUPPORTED]`           | `str_replace_editor undo_edit` is not implemented                                                                                                                                    | Use `undo_last_edit`                                                                                                                                                                                                         |
| `[E_BAD_COMMAND]`           | Unknown `str_replace_editor` command                                                                                                                                                 | Use `view`, `str_replace`, `insert`, or `create`                                                                                                                                                                             |
| `[E_LARGE_FILE]`            | Above one of two bounds: 200,000 lines for `read`/`edit` admission, or the 14,766,336 anchor spellings the allocator can hand out                                                    | `read`: a non-line-based reader (a shell command); `edit`: `write` or a non-line-based approach; the allocator's hash-space arm carries no remedy                                                                            |
| `[E_UNDO_STALE]`            | The file changed since your last edit, or no longer exists                                                                                                                           | Nothing was written; re-read before retrying                                                                                                                                                                                 |
| `[E_UNDO_UNAVAILABLE]`      | Undo history could not be persisted                                                                                                                                                  | Retry the edit                                                                                                                                                                                                               |
| `[E_UNDO_NOT_RECORDED]`     | The revert landed but the store could not record it                                                                                                                                  | Re-read; the next undo refuses as stale and keeps the history                                                                                                                                                                |
| `[E_UNDO_TRANSACTION_OPEN]` | The file's cut transaction is still open, so the paired files have not settled                                                                                                       | Nothing was written; retry the undo after the next edit converges the transaction                                                                                                                                            |
| `[E_UNDO_REVERT_FAILED]`    | The interrupted correlated undo never reports success; the open revert intent converges on the next live apply via durable-intent repair and the history is kept                     | Run any edit so repair converges the transaction, then retry the undo                                                                                                                                                        |
| `[E_STORE_NEWER_VERSION]`   | The store was written by a newer plugin version                                                                                                                                      | Upgrade the plugin, or relocate the store: set `storeDir` in `$DSH_HOME/plugins/dsh-better-edit/config.yaml` or `DSH_BETTER_EDIT_STORE_DIR`                                                                                  |
| `[E_UNKNOWN]`               | Unexpected internal error                                                                                                                                                            | Report it; the message is preserved                                                                                                                                                                                          |

`ERROR_REGISTRY` in `src/domain-errors.ts` is the source of truth for this table; `test/arch/error-table-vocabulary.test.ts` fails when the two disagree.

### Warning codes

| Code                         | Meaning                                                                                                                                                                                               | What to do                                                                                                                                  | Audience |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `[W_NEVER_SERVED_SHAPE]`     | A replacement line opens with an anchor-shaped token never served for this session and file                                                                                                           | Applied verbatim; keep it only if the token is intended content, not a pasted anchor                                                        | MODEL    |
| `[W_SERVED_BARE_TOKEN]`      | A replacement line replays the bare anchor served for this session and file                                                                                                                           | Applied verbatim; keep it only if the replay is intended content                                                                            | MODEL    |
| `[W_SERVED_PREFIX_MISMATCH]` | A line begins with the exact served `HASH│` anchor but its content differs from what was served                                                                                                       | Applied verbatim; re-read if the divergence was unintended                                                                                  | MODEL    |
| `[W_REVERSED_ANCHORS]`       | `anchor_from`/`anchor_to` were reversed                                                                                                                                                               | Healed and applied with the range swapped; the intended range landed                                                                        | USER     |
| `[W_UNICODE_LITERAL]`        | A literal `\uDDDD` escape was written verbatim                                                                                                                                                        | No action; the literal is in the file as typed                                                                                              | USER     |
| `[W_LITERAL_BYPASS]`         | The served-echo check was bypassed by a literal declaration                                                                                                                                           | No action; you declared the intent with `mode: "literal"`                                                                                   | USER     |
| `[W_NOOP]`                   | An identical edit no-op'd twice; the range already has this text                                                                                                                                      | Change the edit; resending the same no-op will reject                                                                                       | MODEL    |
| `[W_UNSERVED_INTERIOR]`      | `hint` mode applied an edit whose replaced span included lines this session never served; names the replaced file-line count, the unserved count and the exact absolute file lines as compressed runs | Verify the uninspected replacement was intended; `spanMode: strict` refuses it instead                                                      | MODEL    |
| `[W_EOL_REWRITTEN]`          | An edit re-spelled the file's terminators at one effective EOL                                                                                                                                        | `undo_last_edit` restores normalized content; a forced rung re-spells even a uniform file                                                   | MODEL    |
| `[W_ENCODING_MIGRATED]`      | An edit migrated a legacy file to UTF-8 under an encoding-migration consent (`allow_encoding_migration` / `allowEncodingMigration`, or the legacy `normalizeToUtf8`)                                  | `undo_last_edit` restores the text; the pre-edit codec and BOM are gone — version control or an external re-encode is the only byte restore | MODEL    |
| `[W_MIXED_EOL]`              | A read served a file mixing terminator kinds                                                                                                                                                          | No action; the next edit normalizes to the named ending                                                                                     | —        |

Warnings are applied-tier notices: the edit landed and the file is valid; the text names what was not inspected. The one read-tier code is listed for completeness and carries no audience — a read reports observed state and nothing was written.

## Comparison

|                    | **dsh-better-edit**                      | @oh-my-pi/hashline  | `str_replace` |
| ------------------ | ---------------------------------------- | ------------------- | ------------- |
| Address            | `HASH│` 4-char, file-seeded hash         | `[path#tag]` + line | text match    |
| Whitespace-tol.    | ✅ lease                                 | ~ n/a               | ❌            |
| Duplicate lines    | ✅ unique                                | ~ pos               | ❌ first      |
| Verified vs served | ✅ every served line                     | ~ file tag          | ❌            |
| Blind edit         | ✅ reject (`edit`/`str_replace_editor`)* | ~                   | ❌            |
| Batch atomic       | ✅                                       | ✅                  | ❌            |
| Undo               | ✅                                       | ❌                  | ❌            |
| Battery            | 23/23                                    | 10/10               | —             |

`~` partial, `—` n/a, `*` built-in `write` keeps the host's default behavior (blind/stale rejection depends on the host's `fs/write-intent` / observation policy). Same lineage — patch library vs dsh tool pair; pick by seam.

**Edge cases:** wrong anchor impossible (verified), disk drift → reject+serve, shift above → nothing moves, repeats → unique/ambiguous, unseen boundary → reject, batch → atomic. See upstream [benchmarks](https://github.com/Rianico/pi-better-edit/blob/main/benchmarks/README.md).

**Battery:** `23/23` tool, `10/10` library (upstream `npm run eval`, same algorithm).

## How Anchors Work

The ANCHOR derives from the line's RAW bytes → `xxHash32`, seeded by the file's canonical absolute path → `A-Za-z0-9` 4-char (62⁴ = 14,776,336 spellings; the 10,000 all-digit ones stay reserved), so it moves when the bytes move and re-derives when the file is renamed. `canon(line)` — one leading and one trailing whitespace run trimmed — is the ALIGNMENT digest: snapshot pairing and served verification compare it. Edge whitespace is therefore free for the LEASE — a re-indent or trailing strip between edits survives because pairing and verification read the canon and the lease tracks the line id — while interior whitespace is significant, including inside strings, so an intra-literal rewrite rejects (`[E_STALE_ANCHOR]`) instead of overwriting the other writer's bytes. `stride=62²+62+1` probes bitset → unique; two caps: 200,000 lines on read/edit admission (`limitKind: "lines"`) and 14,766,336 anchor spellings for the allocator (`limitKind: "hash-space"`), both `[E_LARGE_FILE]`. Store `hash-store-v<schema>.sqlite` per workspace (central, honoring `XDG_CONFIG_HOME`); a downgrade opens its own generation, an upgrade copies forward, and the janitor retains the current and previous generation (`storeMaxAgeS/LRU` + `wal_checkpoint`), with a 7-day served TTL.

## How It Replaces Built-ins

dsh resolves `agent → preset → global`; built-ins live on preset. Plugin via `cordis.patch.yml`: at `agent/created` registers `read/edit` on agent layer (shadows, auto-unwinds); `write` stays unshadowed (keeping the host's default overwrite behavior; blind/stale rejection on `write` depends on the host's `fs/write-intent` / observation policy) with a `pre-execute` hash-echo guard (`[E_SUSPICIOUS_TEXT]`) and a `post-execute` auto-read that emits `fs/observed`. `read` is unconditional except when the agent's delegation filter denies a composed `read`: the plugin then registers no `read`, no `tool:read` guidance, and no self-heal entry, because an own-layer registration would bypass the filter. The `str_replace_editor` shadow is opt-in under the same rule: it registers only for a preset that composed that built-in, so a stock preset has no such tool (see [Tools](#tools)).
A row that never activates — because an injected service such as `fs` is missing — is no longer silent: a second fs-free `dsh-better-edit/health` row logs one `dsh-better-edit: plugin did not install for agent …` line per created agent instead of leaving the loss unexplained (ADR-0066). A profile that means to turn the plugin off disables both rows.

In the dsh Web client, `edit`/`read` results replace the host rows with inline cards through the keyed `tool.call.toolview` slot. The `edit` row is collapsed by default with a summary line (`Edit` · dot · path chip · `+N −M`); the chip folds a leading `..` run to `…` for display and reveals the full path through the host tooltip on hover or keyboard focus. The row expands to the anchored rows the model received in the host's diff geometry — one horizontal scroll port, so a line longer than the card keeps its `+`/`-` tint to its own end — and splits a multi-file call into one section per file with its own totals; a dry run adds a `dry run` chip and `would be +N −M`, warnings add a count chip whose tooltip lists the `[W_*]` codes, and a refused edit draws a typed `refused` row with the tool's exact `[E_*]` code and text. `read` keeps the host `ReadBlock` and renders the result's optional `note` as chrome above the rows — the selection-range clause or the outline banner — never as a numbered line. Cards are derived from persisted result metadata, so a cold history replay re-renders them identically; the browser bundle (`lib/client.js`) is built by `pnpm run build`, with React and the host UI primitives supplied by the host. Syntax highlighting stays a host-primitive concern and is not part of the card. A live-DOM screenshot against a restored `0.2.1-rc.2` web profile is an operator-run follow-up (#245, #25).

## Project Structure

```
dsh-better-edit/
├── src/hashline/     # hash + served core
├── src/tool-*.ts     # read / edit / undo / str_replace_editor / policy
├── src/client/       # web-client toolview bundle
├── src/hash-store.ts # SQLite store
├── benchmark/corpus/ # 103-line fixture
├── test/             # 301 test files (unit, integration, arch)
├── assets/           # logo + banner
└── cordis.patch.yml
```

## Development

```sh
pnpm install
pnpm typecheck   # tsc --noEmit
pnpm test        # vitest run
pnpm benchmark   # hash probe + session envelope (reads/retries/tokens)
```

## Benchmark

103-line file, 12 replacements (8×1 + 4×3/6/10/15), `cl100k_base`. `hashline` vs `str_replace` vs `oh-my-pi` `seq/batch`. Upstream is source of truth — same algorithm byte-for-byte.

| Criterion           |    hashline    | str_replace |     seq / batch      |
| ------------------- | :------------: | :---------: | :------------------: |
| `old_string` echoed |     never      | every edit  |        never         |
| 12-edit saved       |    **31%**     |     0%      |    **42% / 53%**     |
| multi-line saved    |   **29–47%**   |     0%      |      **40–53%**      |
| 5× output cost      | **~1.4× less** |     1×      | **~1.7×/~2.1× less** |
| Verified            |      100%      |    none     |       tag only       |

| Scenario      | hashline | str_replace |
| ------------- | -------: | ----------: |
| `1×8`         |      309 |         324 |
| `3–15×4`      |      393 |         691 |
| **TOTAL ×12** |  **702** |    **1015** |

Saved **313 (31%)**. Reproduce: upstream `npm run benchmark`. See [`pi-better-edit/benchmark/README.md`](https://github.com/Rianico/pi-better-edit/blob/main/benchmarks/README.md).

> **Scope & honesty.** Benchmark is **request-payload tokens** (reads cancel, replacement text identical). No transcription-failure model — real gap larger; see [edge cases](#comparison).

## Roadmap

**Current `1.0.0`:** the v2 line-identity architecture, per-session `(session,path)` store, `1648` tests, dsh `0.2.1-rc.2`.

<details><summary>Next</summary>

- Keep `benchmark/run.mjs` in sync with `ADR-0013` (reads/retries/tokens per session)
- Re-check wiring vs next `dsh` (pinned `0.2.1-rc.2`)
- `README.zh.md` parity

</details>

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Most valuable: more served-state edge-case tests.

## License

[MIT + No Capture License (MITNC-1.1)](LICENSE) — source-available, not OSI open source. Commercial use, forks, and resale are free for everyone who is not an Excluded Party; all text-and-data-mining rights are reserved against Excluded Parties, with a 30-day cure exit ramp. Portions ported from pi-hashline-edit-lsz remain under the MIT license — see [LICENSE-UPSTREAM-MIT](LICENSE-UPSTREAM-MIT).

## Acknowledgments

From Can Bölük's [_The Harness Problem_](https://stencil.so/blog/the-harness-problem). Thanks to [pi-hashline-edit](https://github.com/RimuruW/pi-hashline-edit), [pi-hashline-edit-pro](https://github.com/YuGiMob/pi-hashline-edit-pro), [pi-better-edit](https://github.com/Rianico/pi-better-edit), [@oh-my-pi/hashline](https://www.npmjs.com/package/@oh-my-pi/hashline). Reading: [hash-anchors](https://dirac.run/posts/hash-anchors-myers-diff-single-token).

---

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=Rianico/dsh-better-edit&type=Date)](https://star-history.com/#Rianico/dsh-better-edit&Date)

---

<p align="center">
  <strong>⭐ If hashline made your agent edit better, give it a star!</strong>
</p>
