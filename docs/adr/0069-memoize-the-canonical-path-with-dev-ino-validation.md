# ADR-0069 — Memoize the canonical path for anchor seeding, validated by device and inode

Date: 2026-12-14

## Status

**Accepted.** Rev 2, after an adversarial review of rev 1 (PR #369) found its safety claim and its
validation coverage wrong. Implemented in 6e610305 (the memo and its injected fs/clock adapter) and
e0ad7acd (the retarget/tenancy integration suite and its test-only options hook). Rev 2's
acceptance item 3 was corrected during T2 (e0ad7acd): the G1 hardlink retarget is coherent — and
applies — _inside_ the TTL, and refuses _past_ it, because a past-TTL re-traversal resolves the
retargeted name to a new canonical string and the path seed changes (Decision 4).

Relates to [ADR-0013](0013-anchor-identity-derives-from-raw-bytes.md) (anchors derive from raw bytes,
seeded per file) and [ADR-0058](0058-anchor-seeding-is-path-scoped-with-digit-reserved-spellings.md)
(the path seed is the canonical absolute path). Relates to
[ADR-0030](0030-fs-bridge-and-write-hook-participation.md): `canonical-path.ts` bypasses `ctx.fs`
today, and this record keeps it that way. **Amends nothing:** the seed derivation,
`ANCHOR_GENERATION`, the canon, the store schema and every warning code stay exactly as they are.

Related: `src/canonical-path.ts` (`canonicalAsync`, `canonicalSync`), `src/hashline/hash.ts`
(`fileAnchorSeed`, `lineHashes`), `src/hashline/hash-assign.ts` (`anchorSeedForPath`),
`src/constants.ts` (the `MAX_*` convention the two new constants follow),
`src/mutation/engine.ts` (`:528`, `:1284`), `src/tool-undo.ts` (`:135`, `:148`, `:536`, `:549`),
`src/file-view.ts` (`:1088`, `:1190`, `:1207`, `:1232`),
`src/store-tenancy.ts` (`:29`, `:35`, `:72`, `:75` — the sync callers this record excludes).

## Context

Anchor identity is seeded per file from the **canonical** absolute path, and canonicalization here is
symlink-aware: `canonicalAsync` walks from the filesystem root, `lstat`-ing every segment and
following every link. That is deliberate — two writers reaching one file through different spellings
must share one anchor space.

The cost is structural, not incidental. `lineHashes(content, absolutePath)` calls `fileAnchorSeed`
on **every** call, and one tool call re-hashes several times: `mutation/engine.ts:1284` (the final
applied content), `:528` (each applied edit in a batch), `tool-undo.ts:536` and `:549` (current and
restored image), `:135` and `:148` (the same pair per member of a correlated cut), and
`file-view.ts:1088`, `:1190`, `:1207`, `:1232` (the read page when no precomputed hash is threaded
in). So one edit canonicalizes the same unchanged path two to four times, and a three-member cut undo
does it six times.

Each canonicalization is **one syscall per path segment** — six to ten for a typical workspace path.
`S` round trips per hashing call is the claim this record rests on; it is a count, not a stopwatch,
and it grows with the backend's latency, which is the axis `ctx.fs` remote backends live on.

The shape was measured as a syscall count on 2026-12-14, on host Darwin 24.1.0 arm64 (macOS
15.1.1), volume APFS (`/System/Volumes/Data`), workspace under the repo temp root. A warm edit —
one `edit` tool call after a warm `read` of the same path, on a hardlink fixture so the inode
survives the write — records **9** `lstat` calls, every one on the canonical file path and zero on
any directory prefix: 1 `io.resolve`, 4 `fileSnap`, 3 `lineHashes` and 1 `writeAtomic`
`resolveTarget`. Before the memo, each `lineHashes`/`canonicalAsync` call paid one `lstat` per path
segment (`S` per hashing call, 2–4 hashing calls per tool call), and a single-link write also paid
a post-write re-traversal because `writeAtomic`'s rename replaces the inode. Reproduction:
`pnpm exec vitest run test/core/canonical-path-retarget.test.ts` (case "a warm edit records one
lstat per canonicalAsync call on the canonical path only", pinned `WARM_EDIT_LSTAT_CALLS = 9`).
Wall clock is illustration only, not evidence: an earlier operator-host run measured **0.94 ms**
per `canonicalAsync` on a quiet APFS volume and **12–45 ms** while two review lanes saturated the
same volume — it shows per-syscall cost is the machine-state variable, not the mechanism, which is
why the decision is phrased in syscalls.

The two property suites made the cost visible by accident: they minted a fresh, non-existent path per
iteration, so every canonicalization also paid a negative lookup per segment, and
`hashline-fuzz-autofix` timed out on correct assertions under `pnpm run verify`. PR #366 removed that
amplifier test-side; #370 then moved the full-size cases to a `test:soak` lane. Both are test
changes: production still pays `S` syscalls per hashing call, and neither suite now measures it.

## Decision

1. **Memoize `canonicalAsync` only.** A bounded, process-local cache keyed by the lexical absolute
   path (the `resolvePath` output that every caller already holds), holding the canonical absolute
   path. `anchorSeedForPath` stays a pure hash over the value, so the seed is never cached
   separately. `canonicalSync` is **not** memoized: its only callers are `store-tenancy.ts:29`, `:35`,
   `:72`, `:75`, where the resolution decides a store root (`runtime/<name>-<hash8>`, the `.wsPath`
   guard). A stale sync resolution would persist as a split-brain store, which is a worse failure than
   anything this record accepts elsewhere.
2. **Validate a hit with one `lstat`, and state the gaps it admits.** Below the TTL, `lstat` the
   cached canonical path once and compare `dev` and `ino`, plus the entry's file type
   (`isFile()`/`isDirectory()`/`isSymbolicLink()` must match the cached type): a match serves the
   cached value; a mismatch, or a type change, re-traverses. A cached path that no longer exists
   **is** served — a fresh traversal would return the same lexical tail for a missing file
   (`canonical-path.ts`, the `ENOENT` arm). Two retargets are therefore invisible to a hit, and the
   record names them instead of claiming one:
   - **G1 — hardlink retarget.** A link retargeted to a different path that shares the inode.
   - **G2 — live-old-target retarget.** An intermediate link retargeted to a different file while the
     old target still exists: the cached canonical still stats clean with the same `dev`/`ino`.
     The TTL is the bound on both, and on the missing-path case where there is no stat to compare.
3. **Bound the cache.** FIFO eviction at `MAX_CANONICAL_PATH_MEMO_ENTRIES` (1024) with
   `CANONICAL_PATH_MEMO_TTL_MS` (60 s) of age, both in `src/constants.ts` under the existing `MAX_*`
   convention and both exported for tests. No config key, no environment variable: the plugin adds no
   knob for a cache whose only observable effect is latency.
4. **Say what a stale seed actually does — coherence, not corruption, and a refusal at the
   transition.** Verification compares anchors, canons and rebased positions; it never compares seeds
   (`served-evidence.ts` `verifyServedRange` → `verifyRebasedSpan`, gated by `anchor-pipeline.ts`
   `valEdit`). So a session whose cache stayed stale across both the serve and the edit derives the
   same anchors on both sides and **applies the edit, correctly** — the file simply keeps an older
   self-consistent anchor space. A refusal appears only when the seed changes between the serve and
   the edit (eviction, TTL expiry, or another process): the model's anchors are then unknown under the
   new seed, and the edit refuses without writing. The cost to name is the **anchor-space split** — a
   fresh session, or the same one after a refresh, speaks a different anchor space for that file, so
   the model re-reads. This record accepts that cost. It does **not** claim a stale seed can never
   apply an edit: it can, safely, because both sides agree.
5. **Add the seam the tests need.** `canonical-path.ts` imports `node:fs` directly, so there is
   nothing to count. The module takes an optional fs adapter (`lstat`/`readlink`) defaulting to the
   `node:fs` pair, and the memo takes an optional clock. Production passes neither. This is a test
   seam only: no `ctx.fs` routing (ADR-0030 keeps that divergence explicit).
6. **No single-flight.** Two overlapping `lineHashes` for one path may both traverse and both fill;
   a fully-validated value is inserted only after its traversal completes, so a partial value can
   never be cached. A future optimization must keep that clause or say why it may not.
7. **Nothing about identity moves.** `ANCHOR_GENERATION` does not bump (no spelling changes for an
   unchanged path), the canon is untouched, no store schema or migration, and no model-visible text
   changes.

## Considered Options

- **Status quo — traverse per call.** Rejected on the shape above: `S` syscalls times 2–4 hashing
  calls per tool call, for a value that is a pure function of lexical state plus symlink topology.
- **Lexical seed only (`resolve`), as upstream does.** Rejected. Upstream's
  `canonicalAnchorPath(path) = resolve(path)` costs nothing, but it is exactly the divergence
  ADR-0013/ADR-0058 removed: without symlink awareness, two spellings of one file hold two anchor
  spaces. This record buys upstream's cost while keeping downstream's semantics.
- **Cache with a TTL and no validation.** Rejected: one `lstat` is cheap, and a `dev`/`ino` mismatch
  catches the retargets that would otherwise wait out the TTL.
- **Validate by re-walking the parent chain.** Catches G2 as well, but it is `S−1` syscalls again —
  most of the cost the memo exists to remove.
- **Memoize only the seed (`fileAnchorSeed`), not the path.** Equivalent in effect with a smaller
  value; rejected because two consumers (`lineHashes` and any direct `fileAnchorSeed` caller) would
  each keep a cache, and the path is the key either way.
- **Request-scoped seed threading instead of a cache.** A per-tool-call resolution removes the 2–4×
  intra-call repetition with no process state at all, and is the smaller change. Deferred, not
  rejected: it removes only the intra-call share, and it widens the engine's parameter surface across
  every `lineHashes` call site. This record stays at the process seam; a later record may do the
  threading and shrink the cache's job to cross-call reuse.
- **Durable, store-backed cache keyed by `(workspace, path)`.** Rejected: it adds a schema and
  versioning concern for process state, and a stale row would outlive the process it describes.

## Consequences

Easier: a warm edit performs one `lstat` instead of `S` per hashing call, and the win scales with the
backend's latency. Two gaps (G1, G2) and the missing-path case are bounded by the TTL rather than
closed — stated, not hidden.

Harder, and accepted: a new piece of process state. Its failures are a re-read (anchor-space split)
or a refusal at a seed transition, never a wrong write; the tenancy half is excluded precisely
because there the answer would be a persisted split store instead. Memory is bounded by the entry
ceiling — 1024 entries of two absolute-path strings, small against the 50 MB store budget.

Also to name: the cache changes the _timing_ of a hashing call, so any arch or timing test that
measures traversal count must reset it between cases (the memo exposes a reset for tests); and
because `canonical-path.ts` bypasses `ctx.fs`, a remote backend's topology is now validated against a
local `lstat` — the memo does not create that divergence (ADR-0030 records it) but it does widen the
window in which the two can disagree, which is why G1/G2 and the TTL are stated.

Acceptance evidence (landed; each item names the test file and the case that pins it):

1. **Counter seam** — `test/core/canonical-path-memo.test.ts`: "cold call lstats every segment and a
   warm call validates with one lstat" and "a missing path fills the memo and warm calls serve it
   without re-walking". A cold call performs `S` `lstat`s and fills the memo; a warm call performs
   exactly **one** `lstat` and zero traversals; a missing path takes one `lstat` on a hit and never
   re-walks below the TTL.
2. **Detectable retarget** — `test/core/canonical-path-retarget.test.ts`: "a different-inode
   retarget past the TTL is refused as a stale anchor". Through the engine path: serve under a
   stale entry, retarget the link to a _different_ inode, expire the TTL, then edit — the edit
   refuses with `E_STALE_ANCHOR` and the on-disk bytes of both targets are asserted unchanged.
3. **Hardlink companion (G1)** — same file: "a same-inode hardlink retarget (G1) applies inside the
   TTL and refuses past it". Retarget to a hardlink of the same inode: _inside_ the TTL the edit
   **applies** and the shared-inode bytes are asserted correct, because both sides agree on the
   stale canonical; _past_ the TTL the re-traversal resolves the retargeted name to a new
   canonical string, the path seed changes, and the edit refuses with `E_STALE_ANCHOR` with the
   bytes unchanged. Rev 2 promised the edit would apply after TTL expiry; T2 corrected that half,
   because TTL expiry is a seed transition (Decision 4). Rev 1 wrongly promised the inside-TTL edit
   would refuse.
4. **Bound and eviction** — `test/core/canonical-path-memo.test.ts`: "FIFO eviction drops exactly the
   oldest key at the entry ceiling". The case fills past `MAX_CANONICAL_PATH_MEMO_ENTRIES`, asserts
   FIFO order, then asserts a hit on an evicted key re-traverses and a hit on a retained key does
   not.
5. **Scope** — `test/core/canonical-path-memo.test.ts`: "canonicalSync never consults or fills the
   memo" (two sync calls with a counting `lstatSync` adapter both traverse and the async memo is
   untouched) and `test/core/canonical-path-retarget.test.ts`: "tenancy sees the retarget immediately
   while the memo serves the stale canonical".
6. **Measurement** — `test/core/canonical-path-retarget.test.ts`: "a warm edit records one lstat per
   canonicalAsync call on the canonical path only", pinned to `WARM_EDIT_LSTAT_CALLS = 9` on the
   canonical file path and zero on directory prefixes, with the frozen clock from the Decision 2
   note. The dated syscall measurement in _Context_ is the evidence; wall clock is illustration
   only.

The test-only module seam `setCanonicalPathMemoOptionsForTests` in `src/canonical-path.ts` (added
by e0ad7acd; production never sets it) injects the recording fs adapter and clock those cases use.
