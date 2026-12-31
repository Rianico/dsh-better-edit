# Benchmark — hashline vs str_replace vs @oh-my-pi/hashline

`run.mjs` compares the **model-side token cost** of three edit patterns applied to the **same file
with the same 12 replacements**:

|                    | hashline (this plugin)                               | str_replace (traditional)          | @oh-my-pi/hashline (patch)                           |
| ------------------ | ---------------------------------------------------- | ---------------------------------- | ---------------------------------------------------- |
| request            | `{ path, remove_from, remove_to, replacement_text }` | `{ path, old_string, new_string }` | `[PATH#TAG]` + `PUT N.=M:` + `+TEXT` rows            |
| old text echoed?   | **never** — 2×4-char anchors                         | **verbatim** (`old_string`)        | **never** — the range deletes, body is final content |
| lines addressed by | content hash                                         | text match                         | **number** + full-file content-hash tag              |

An edit that replaces `L` lines sends `O(L)` fewer tokens than `str_replace` for every arm that
skips `old_string`. That saving is the whole point of the [hashline edit
pattern](../../#why-hashline): the model output that would transcribe the old code (and
often transcribe it _wrong_ — the "harness problem") is replaced by a stable content address — or,
for `@oh-my-pi/hashline`, by a line number bound to a full-file content hash.

`@oh-my-pi/hashline` is measured in **both** of the format's modes:

- **seq** — one `[PATH#TAG]` section per edit (tool-loop style). Line numbers are the _current_
  ones: the format's own rules say every edit renumbers and changes the tag.
- **batch** — one patch document with all 12 hunks fixed to the **original** line numbers ("numbers
  are original, never shifted by hunks"), the `[PATH#TAG]` header counted once. This is the
  format's favourable case.

## Reproduce

```sh
npm install        # installs js-tiktoken (pinned), the tokenizer
npm run benchmark  # node benchmark/run.mjs
```

Deterministic by construction — the same corpus, the same 12-edit script, the same pinned tokenizer
always produce the same numbers (verified: two runs produce byte-identical output). The script also
**self-checks**:

- every edit pins a unique `match` substring in the corpus and throws if the corpus is reformatted
  so a match goes missing or becomes ambiguous — the benchmark cannot silently drift from the
  fixture it claims to measure;
- the generated oh-my-pi payloads are validated against the package's **published grammar**
  ([`src/prompt.md`](https://github.com/can1357/oh-my-pi/blob/main/packages/hashline/src/prompt.md))
  before counting — a malformed `[PATH#TAG]` header, hunk, or body row aborts the run.

The oh-my-pi arm does **not** import the package: it is Bun-only (`engines.bun >=1.3.14`, ships raw
`.ts` source), so it cannot run under this Node.js benchmark — and only its model-side emission text
is being measured here anyway. Payloads are constructed from the published grammar; the tag is a
fixed 4-hex placeholder (`a1b2`), because any 4-hex value tokenizes identically.

## Methodology

- **Corpus** — `corpus/shopping-cart.ts`, a fixed 103-line TypeScript module (types, a service
  class with guards/rounding/totals, an error class, a formatter). Realistic indentation and line
  lengths.
- **Edit script** — 12 edits: 8 single-line, 4 multi-line (3, 6, 10, and 15 lines). The replacement
  text is **identical** for every arm — only the request encoding differs.
- **Tokenizer** — `js-tiktoken` `cl100k_base` (pinned devDependency), the standard OpenAI BPE
  vocabulary. Falls back to the `chars/4` heuristic if js-tiktoken is missing; `chars/4`
  _under_-counts code tokens, so the fallback flatters the replacement-style arms, never hashline.
- **What's counted** — the edit request as the model would emit it: JSON tool calls
  (`JSON.stringify`, so newlines are `\n`-escaped) for hashline and str_replace; raw patch text
  (literal newlines) for oh-my-pi, per its documented usage. Read traffic is identical for every
  arm and is excluded (it cancels). The counted tokens are the model's **output** tokens, billed at
  ~5-6× the input rate.
- **Correctness proxy** — for each str_replace edit, how many times does `old_string` occur in the
  file? `0` = the patch fails (no match, needs a re-read), `>1` = ambiguous (the patch lands on the
  first occurrence, which may be the wrong one). hashline's equivalent failure mode is a hard
  rejection with fresh anchors — a retry needs no re-read.

## Results (cl100k_base, js-tiktoken)

| scenario                    | lines | hashline | str_replace | oh-my-pi seq | oh-my-pi batch |
| --------------------------- | ----: | -------: | ----------: | -----------: | -------------: |
| single · constant           |     1 |       37 |          37 |           27 |              — |
| single · comment            |     1 |       39 |          39 |           29 |              — |
| single · assignment         |     1 |       36 |          38 |           28 |              — |
| single · signature          |     1 |       40 |          43 |           32 |              — |
| single · guard              |     1 |       43 |          46 |           35 |              — |
| single · expression         |     1 |       40 |          45 |           32 |              — |
| single · getter             |     1 |       33 |          32 |           25 |              — |
| single · export fn          |     1 |       41 |          44 |           33 |              — |
| multi · 3-line if-block     |     3 |       60 |          84 |           50 |              — |
| multi · 6-line helper body  |     6 |       73 |         128 |           63 |              — |
| multi · 10-line loop block  |    10 |       79 |         149 |           70 |              — |
| multi · 15-line method body |    15 |      181 |         330 |          166 |              — |
| **single-line ×8**          |       |  **309** |     **324** |      **241** |              — |
| **multi-line ×4**           |       |  **393** |     **691** |      **349** |              — |
| **TOTAL ×12**               |       |  **702** |    **1015** |      **590** |        **480** |

Saved vs `str_replace`: hashline **313 (31%)** · oh-my-pi per-edit **425 (42%)** · oh-my-pi batch
**535 (53%)**.

- **hashline vs str_replace** — 5% on single lines (the two 4-char anchors plus key-name overhead
  roughly cancel a one-line `old_string`), 29–47% on multi-line ranges. Savings scale with the size
  of the replaced text.
- **oh-my-pi vs str_replace** — 26% on single lines (no JSON envelope), 40–53% on multi-line
  ranges. The payload is _lighter_ than this plugin's tool call: a patch language skips JSON keys,
  braces, and escaping. That is a real property of the format, and this README does not hide it.
- **oh-my-pi batch vs per-edit** — 590 → 480 tokens: 12 headers collapse into 1. The format's
  natural one-document mode.

At the ~5× output-token rate, effective cost vs `str_replace`: hashline **~1.4× less**,
oh-my-pi per-edit **~1.7× less**, oh-my-pi batch **~2.1× less**.

## Why this plugin still exists (honest reading)

The token headline over `str_replace` belongs to the _pattern_, not to any one implementation —
`@oh-my-pi/hashline`'s payload is lighter still. The differences that matter are not in this table:

- **What the model must track between edits.** hashline anchors are content addresses: edit one part
  of a file and the hashes of the rest stay put, and the diff serves fresh anchors — chained edits
  need no re-read and no bookkeeping. A line-numbered format requires the model to renumber and
  re-fetch the file tag after **every** edit (its own prompt: "RE-GROUND AFTER EVERY EDIT").
- **What can land silently on the wrong line.** hashline verifies **every resolved line** against
  the served state — a stale, never-served, or ambiguous range is hard-rejected before anything is
  written. oh-my-pi's tag is a full-file content hash: it detects version drift (then refuses or
  3-way-merges), but a wrong line number against the current tag still applies at the wrong place.
- **The runtime and the job.** oh-my-pi is a standalone patcher library (Bun, pluggable
  filesystem, block ops, `REM`/`MV`, registers). This plugin is a dsh tool pair (Node): `read`
  returns the anchors, `edit`/`batch_edit`/`undo_last_edit` consume them, all inside DeepSeek
  Harness.
- **The model skill floor.** `edit` has the same call shape as `str_replace` — any model that can
  call an edit tool can call it. A patch language must be _learned_: `PUT N.=M:` vs `PUT N*:`,
  registers, block-openers, the anti-patterns.

## What this does _not_ measure

- **Transcription failure and retries.** The baseline assumes the model reproduces `old_string`
  perfectly. In practice that is the dominant failure mode — the original
  [harness-problem blog](https://stencil.so/blog/the-harness-problem) reported 46–51% patch failure
  rates for several models with replace-style edits, and a 61% output-token reduction after
  switching to anchored edits. Every such failure costs a re-read plus a retry; hashline's
  reject-and-serve rejects _before_ writing and hands the model fresh anchors.
- **Renumber/tag-chase cost.** The 590/480 oh-my-pi numbers assume the model gets the _right_
  line numbers and tag every round, for free. Getting them wrong costs a re-read or a merge.
- **Block ops.** `PUT N*:` resolves a whole syntactic block in one hunk; this benchmark's edits
  are all exact ranges, which is the least favourable case for block ops.
- **Batch planning.** The 480-token batch document assumes the model can plan all 12 edits up front
  against the original file. In a read-edit-re-read agent loop, per-edit mode (590) is the honest
  number.

Run with a different corpus or edit script to see how the numbers scale — the script is a plain
~505-line `.mjs` with no build step.

## Read retention (separate check)

`read-retention.mjs` proves a retained read preview does not pin a full copy of its source file
per page: it reads eight paged windows of a synthetic ~16 MiB file through the built `read` tool
(verbatim mode, fresh source string per read), retains every presentation, collects, and asserts
post-GC heap growth stays below twice one source copy (a pinned slice per row would retain ~16 MiB
per page instead). It needs a prior build because it imports `lib/`, and `--expose-gc` because it
measures after collection:

```sh
pnpm run build
pnpm run benchmark:retention   # node --expose-gc benchmark/read-retention.mjs
```

The engines floor is Node ≥24 and CI pins Node 26, so run it on both majors when touching the
detach seam — string-copy behaviour differs between them, and a copy primitive that detaches on
one major silently pins on the other. On Node 24.14.0 and 26.14.0 the retained heap stays flat
(~12–16 MiB across all eight pages) with the presentation-layer detach in place.

The benchmark drives verbatim reads end to end. Served and outline reads funnel through the same
`buildReadPresentation` seam in `src/tool-read.ts`, and that shared seam — plus served and outline
pages end to end — is covered by `test/tools/read-presentation-retention.test.ts`, which runs
under `pnpm run verify` (no prior build: its child imports `src/` through tsx) and asserts a
tighter 1.5× retention bound per mode.

## Runtime baseline (separate check)

`runtime.mjs` measures the runtime hot paths rather than model-side token counts or retained heap:
warm served read, a warm paged window read of a 20k-line file (`warmWindowRead`, #463a), a
100-line edit on a 1200-line file, pairing (one changed line in a 20k-line corpus, default vs
`trim: false`), pure line hashing (20k lines), and a snapshot vacuum pass evicting 16 of 56 seeded
versions. Each run isolates `HOME`/`DSH_HOME` under a temp directory and reports wall-clock
samples/medians, process RSS, SQLite page bytes and store file bytes. It needs a prior build
because it imports `lib/`:

```sh
pnpm run build
pnpm run benchmark:runtime [-- --out result.json]
# BENCH_ITERATIONS=7 overrides the default 5 timed samples
```

JSONs written by the current `runtime.mjs` carry capture provenance under `meta`: `capturedAt`
(UTC ISO timestamp), `hostname`, `platform`, `arch`, `osRelease`, `osVersion`, `node`, `pnpm`,
`commit` (`git rev-parse HEAD`), `command`, `iterations`, and `heapStoreVersion`. `iterations`
records the resolved `BENCH_ITERATIONS` value (default 5), so env overrides appear there rather than
in `command`. `pnpm` and `commit` are `null` when the command fails or cannot resolve (for example
`git` outside a repo, or a Windows `pnpm.cmd` shim not executable without a shell). The retained
v13 baseline `55711340` predates these fields and carries only `node`, `platform`, `arch`,
`iterations`, and `heapStoreVersion`. The store `path` is a per-run temp path; compare the numeric
store metrics, not the path.

Baseline files are named
`benchmark/baselines/<first-8-of-commit>-<platform>-<arch>-node<major>.json` and are captured by
building `lib/` from the target commit and running `node benchmark/runtime.mjs --out` once on the
capture host; numbers are never hand-edited. The committed JSON is normalized with the repo's
`oxfmt` formatting, which may change only whitespace/array layout, never values.

- **Current baseline (schema v16):** `benchmark/baselines/baa4d449-darwin-arm64-node26.json`,
  captured 2026-12-31 on `zhengs-MacBook-Pro.local` (macOS 15.1.1, Darwin 24.1.0, arm64), Node
  v26.14.0, pnpm 12.10.0, commit `baa4d4494a785258e6634c66fcf69ff9540c371f` (`origin/main`), with
  `BENCH_ITERATIONS` unset (default 5) and command
  `node benchmark/runtime.mjs --out benchmark/baselines/baa4d449-darwin-arm64-node26.json`. It
  covers `warmRead`, `warmWindowRead`, `largeEdit`, `pairing`, `hashing`, `vacuum`, and `store`.
  `lib/` was built from `baa4d449`; the only script difference from that commit is the added
  `meta` fields (scenario bodies are unchanged).
- **Previous baseline (schema v13):** `benchmark/baselines/55711340-darwin-arm64-node26.json`,
  captured 2026-12-30 for the perf absorption (spec #402 / ticket #403); kept as the pre-absorption
  reference. It predates the `warmWindowRead` scenario. **How it was captured:** `55711340` was
  extracted with `git archive 55711340` into a temp directory, this script was copied in, `pnpm run
build` built `lib/` from that commit's source, and `node benchmark/runtime.mjs --out ...` ran on
  macOS arm64 with Node 26.14.0 (the baseline commit has the same source as the T0 branch parent
  `355e7149`, which only adds `docs/absorption-plan.md`).

**`warmWindowRead` gate semantics.** `55711340` has no `warmWindowRead` entry because the scenario
was added later (#414, reshaped by #419), so there is no earlier committed baseline for that
scenario and no retroactive baseline delta to claim. `baa4d449` is the first committed
`warmWindowRead` reference; the 23.183 ms → 8.532 ms before/after in ADR-0073 and the T5 final-run
24.607 ms are historical PR/ADR notes, not baseline comparisons. Future runs gate `warmWindowRead`
against `baa4d449` on the same platform/arch/node family.

The `baa4d449` JSON is the first of three consecutive runs on the capture host (same benchmark
invocation, default iterations; only the `--out` path differed); the other two wrote to `/tmp` and
were not committed. Medians across the three runs: `warmRead` 17.505 / 14.675 / 16.458 ms,
`warmWindowRead` 8.576 / 8.649 / 9.621 ms,
`largeEdit` 34.009 / 33.420 / 33.119 ms, `pairing` default 4.700 / 5.785 / 5.436 ms and trim-off
29.774 / 26.992 / 30.554 ms, `hashing` pure 5.266 / 5.384 / 5.385 ms and `lineHashesMs`
4.439 / 6.281 / 4.223 ms, `vacuum` 0.689 / 0.835 / 0.762 ms. Deterministic outputs matched across
runs (`pairing.identical` true, 16 vacuum evictions, 128000 `totalBytesAfter`, vacuum page/file
bytes, line and content-byte counts); `store` page counts varied by 1-3 pages. Single-sample
medians on n=5 are noisy, especially `warmRead`, one-shot `lineHashesMs`, and sub-millisecond
`vacuum`; treat small deltas as noise unless they reproduce across runs. Timings are single-host
measurements; treat the JSON as a before/after reference for the same machine, not an absolute
budget.
