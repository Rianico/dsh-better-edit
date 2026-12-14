# ADR-0069 — Memoize the canonical path, validated by device and inode

Date: 2026-12-14

## Status

**Proposed.** The record fixes the shape so the implementation cannot invent one. It becomes
`Accepted` with the PR that lands it, against the acceptance evidence in _Consequences_.

Relates to [ADR-0013](0013-anchor-identity-derives-from-raw-bytes.md) (anchors derive from raw bytes,
seeded per file) and [ADR-0058](0058-anchor-seeding-is-path-scoped-with-digit-reserved-spellings.md)
(the path seed is the canonical absolute path). Relates to
[ADR-0030](0030-fs-bridge-and-write-hook-participation.md) (all IO through `ctx.fs`, so a remote
backend is in scope). Amends nothing: the seed derivation, `ANCHOR_GENERATION`, the canon, the store
schema and every warning code stay exactly as they are.

Related: `src/canonical-path.ts` (`canonicalAsync`, `canonicalSync`), `src/hashline/hash.ts`
(`fileAnchorSeed`, `lineHashes`), `src/hashline/hash-assign.ts` (`anchorSeedForPath`),
`src/mutation/engine.ts` (`:528`, `:1284`), `src/tool-undo.ts` (`:135`, `:148`, `:536`, `:549`),
`src/file-view.ts` (`:1088`, `:1190`, `:1207`, `:1232`).

## Context

Anchor identity is seeded per file from the **canonical** absolute path (ADR-0013, ADR-0058), and
canonicalization here is symlink-aware: `canonicalAsync` walks the path from the filesystem root,
`lstat`-ing every segment and following every link. That is deliberate — two writers reaching one
file through different spellings must share one anchor space, and a symlink retarget must move it.

The cost is structural, not incidental. `lineHashes(content, absolutePath)` calls `fileAnchorSeed`
on **every** call, and one tool call re-hashes several times:

| Call site                                      | What it hashes                                         |
| ---------------------------------------------- | ------------------------------------------------------ |
| `mutation/engine.ts:1284`                      | the final applied content, per edit call               |
| `mutation/engine.ts:528`                       | the intermediate result, per applied edit in a batch   |
| `tool-undo.ts:536`, `:549`                     | the current and the restored image, single-file undo   |
| `tool-undo.ts:135`, `:148`                     | the same pair once per member, correlated cut undo     |
| `file-view.ts:1088`, `:1190`, `:1207`, `:1232` | the read page, when no precomputed hash is threaded in |

So one edit canonicalizes the same unchanged path two to four times, and a three-member cut undo
does it six times. Each canonicalization is _one syscall per path segment_ — six to ten for a
typical workspace path — repeated for a value that cannot change while the session runs.

Measured on this host (`canonicalAsync` over a 6-segment path, 100 iterations): **0.94 ms** on a
quiet APFS volume; the same call measured **12–45 ms** while two review lanes were running, because
the cost is per-syscall latency and the volume was saturated. The shape is what matters, not these
milliseconds: the traversal is `S` round trips per hashing call where `S` is the segment count, and
`ctx.fs` admits backends (ADR-0030) whose round-trip cost is orders of magnitude above local APFS.

The two property suites made this visible. Both minted a fresh, **non-existent** path per iteration,
so every canonicalization also paid a negative lookup per segment; `hashline-fuzz-autofix` took
411 s under `pnpm run verify` and timed out on correct assertions. Reusing one existing path per
suite cut it to 107 s (PR #366). That fix is test-side only: production still pays the traversal on
every hashing call, and the suite now hides how often it does.

## Decision

1. **Memoize `canonicalAsync`'s result in a bounded, process-local cache** keyed by the lexical
   absolute path (`resolvePath` output) — the value every caller actually holds. The cached value is
   the canonical absolute path; `anchorSeedForPath` stays a pure hash over it, so the seed itself is
   never cached separately.
2. **Validate a hit with one `lstat`.** On a hit whose age exceeds the TTL (60 s), re-traverse. Below
   the TTL, `lstat` the cached canonical path once and compare `dev` + `ino`: a match serves the
   cached value, a mismatch (or a different type) re-traverses. A cached path that no longer exists
   **is** served, because a fresh traversal would return the same lexical tail for a missing file.
   One syscall replaces `S`.
3. **Bound the cache.** Fixed ceiling (1024 entries) with first-in-first-out eviction, constants
   beside the memo and exported for tests. No config key, no environment variable: the plugin adds no
   knob for a cache whose only observable effect is latency.
4. **The worst case is fail-closed, and that is the licence for a stale entry.** If a symlink is
   retargeted between two targets that share an inode (a hardlink, the only case validation cannot
   see), the session keeps deriving anchors under the old seed. Those anchors then fail
   served-lease verification on the next edit, because the lease records the anchor that was
   actually served — the model gets `E_STALE_ANCHOR` and re-reads. A stale seed therefore costs a
   retry, never a silent wrong write. This is the same fail-closed property the store already relies
   on, and it is why imperfect invalidation is acceptable here where it would not be for content.
5. **Both adapters memoize independently.** `canonicalSync` gets the same treatment (its callers are
   `hash8`, `sanitizedBasename` and central tenancy); the two caches are separate so a synchronous
   caller never waits on an async fill.
6. **Nothing about identity moves.** `ANCHOR_GENERATION` does not bump (no anchor spelling changes
   for an unchanged path), the canon is untouched, no store schema or migration, and no model-visible
   text changes.

## Considered Options

- **Status quo — traverse per call.** Rejected on the shape above: `S` syscalls times 2–4 hashing
  calls per tool call, for a value that is a pure function of lexical state plus symlink topology,
  re-derived inside a single tool call.
- **Lexical seed only (`resolve`), as upstream does.** Rejected. Upstream's
  `canonicalAnchorPath(path) = resolve(path)` costs nothing, but it is exactly the divergence
  ADR-0013/ADR-0058 removed: without symlink awareness, two spellings of one file hold two anchor
  spaces, and a retarget silently splits identity. This ADR buys upstream's cost by caching
  downstream's semantics, not by dropping them.
- **Cache with no validation (TTL only).** Cheapest and simplest. Rejected as the default because the
  one `lstat` costs little and makes a retarget to a _different_ file detectable; the TTL alone would
  let a retarget persist for up to a minute with no signal at all.
- **Validate by re-walking the parent chain.** Detectable in every case, but it is `S−1` syscalls
  again, i.e. most of the cost the memo exists to remove.
- **Durable, store-backed cache keyed by `(workspace, path)`.** Rejected: it adds a schema and
  versioning concern for a value that is process state, and a stale row would survive restarts, which
  is strictly worse than losing the cache on restart.
- **Thread one resolved seed through each tool call** (compute once, pass it to every `lineHashes`).
  Complementary rather than alternative: it removes the 2–4× intra-call repetition without any cache
  at all, and should land with this one if the call sites allow it without widening the engine's
  parameter surface. It does nothing for the repetition across calls.

## Consequences

Easier: a warm edit performs one `lstat` instead of `S` per hashing call, and the win grows with the
backend's latency — which is where `ctx.fs` remote backends live. The property suites can return to
their full corpus and tighter budgets, because their cost is no longer dominated by canonicalization.

Harder, and accepted: a new piece of process state whose correctness depends on a validation that is
one syscall deep. The failure mode is a spurious `E_STALE_ANCHOR` refusal after a hardlink retarget,
never a wrong write (decision 4). A session that retargets symlinks for real gains no correctness, and
pays a refusal loop until it re-reads — which is the honest outcome, since re-reading is what the
refusal asks for anyway.

Load-bearing assumption, confidence medium-high: the canonical path is effectively stable within a
session. If that turns out false in practice, the TTL is the dial, and shortening it trades the win
for freshness without changing any other decision.

Acceptance evidence to land with the implementation (this is what flips the status to `Accepted`):

1. A warm-path test asserting **at most one** `lstat` per memoized call, through an injected counter
   on the fs adapters, with the cold path asserted at one traversal.
2. A symlink-retarget test: warm the memo, retarget the link, then edit — the edit must refuse
   `E_STALE_ANCHOR` and leave the file untouched (the fail-closed pin, decision 4).
3. A bound test: fill past the ceiling and assert eviction, so the cache cannot grow with the session.
4. A measurement on a quiet host showing the edit path's canonicalization count per call dropping
   from `S·(2..4)` to `≤ 2..4`, with the property suites returned to their full corpus.
