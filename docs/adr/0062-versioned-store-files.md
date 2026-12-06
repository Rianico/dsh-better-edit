# ADR-0062 — Versioned store files (amends ADR-0016)

Date: 2026-12-06
Status: accepted
Amends: [ADR-0016](0016-store-version-flap-guard.md)
Related: `src/store-tenancy.ts` (file-name seam), `src/store-adoption.ts` (copy-forward),
`src/store-lifecycle.ts` (janitor accounting/retention), `src/domain-errors.ts`
(`E_STORE_NEWER_VERSION`), issues #293/#294.

## Context

ADR-0016 made a newer store fail closed: the build refuses with
`[E_STORE_NEWER_VERSION]` and writes nothing. The refusal is correct, but it made a
rollback a dead end. Every `read` and `edit` fails until the operator performs
undocumented filesystem surgery, and one profile on a newer release blocks another
profile on an older release because both share one `hash-store.sqlite` in
`runtime/<workspace>-<hash8>/`.

The agreed fix (#294) keeps the guard and removes the dead end by giving each
schema generation its own file in the existing tenancy directory.

## Decision

- **Generation file names.** Store resolution returns
  `hash-store-v<HASH_STORE_VERSION>.sqlite` inside the existing tenancy directory.
  `.wsPath`, `storeDir` modes (workspace/central/custom), the directory identity, and
  `HASH_STORE_VERSION` itself are unchanged; no schema bump. `CANON_VERSION` and
  `ANCHOR_GENERATION` keep migrating/sweeping within a generation.
- **Copy-forward adoption.** When the current-generation file is absent, the open
  selects the newest source whose stamp is not newer than this build: versioned
  generations first (highest stamp, then highest file version, then mtime), the
  legacy unversioned file only when no versioned source qualifies. It snapshots the
  source with SQLite `VACUUM INTO` into a temp beside the destination, installs the
  snapshot no-clobber: `link` is the fast path; without hard links an exclusive
  `*.install-lock` directory plus an atomic `rename` installs the complete snapshot.
  `EEXIST` means another writer won and its destination is used. It then opens the
  copy and runs the existing `migrateForward`. The source is never renamed, rewritten,
  migrated, or deleted, so a rollback still finds its pre-upgrade store.
- **No cross-name migration or downgrade.** A build never migrates another
  generation's file in place and never writes a lower stamp. Once the
  current-generation file exists it is authoritative and later opens never re-copy
  over it.
- **Guard retained.** `assertNotNewer` and the in-transaction re-check stay on the
  current-generation path: a foreign or misnamed newer store is refused with zero
  writes and is not quarantined (`isCorruptionError` short-circuits `DomainError`).
  A newer-stamped source is never adoption material.
- **Downgrade path.** When only a newer generation exists, the build creates an empty
  current-generation store and leaves the newer file byte-identical. This is what
  restores file tools after a rollback.
- **No cross-version undo.** Copy-forward preserves undo/served state on an upgrade;
  a downgrade starts empty and never merges or clobbers the newer generation. Stale
  served evidence remains fenced by the existing identity checks.
- **Janitor.** Per tenancy directory the janitor enumerates `hash-store*.sqlite` plus
  `-wal`/`-shm`/`-journal` siblings (and `.wsPath`) for byte/age accounting,
  checkpoints every SQLite file before removing it, and retains the current plus at
  most the previous versioned generation inside a live or recent directory. The
  retention pass fires only on age or byte/count pressure, prunes only generations
  **older** than the current one, and never prunes a newer generation. The legacy
  unversioned file does not consume the previous slot. Whole-directory eviction, LRU
  order, `storeMaxAgeS`, and `storeMaxTotalBytes` semantics are unchanged; the current
  generation is never pruned by the retention pass.
- **Refusal pointers.** `E_STORE_NEWER_VERSION` keeps its fact-only, fail-closed
  wording, adds the resolved store directory and config path to its payload, and
  names `storeDir`, `DSH_BETTER_EDIT_STORE_DIR`, and the config file. No reset switch,
  no automatic quarantine, no new config option.

## Rejected alternatives

- **Version directories (the reporter's original proposal 3).** Another name for
  the same partition, but it changes `.wsPath` tenancy and the discovered directory
  layout; per-version files keep the janitor, cleanup, and `.wsPath` untouched.
- **Silent stamp downgrade (upstream).** Still rejected: an older build must not
  claim a store it cannot read.
- **Automatic quarantine on a newer store.** Still rejected: it reintroduces
  operator-visible loss and flap oscillation. Copy-forward already keeps both
  histories.
- **Reset switch / read-only degraded mode.** Rejected: no recovery value beyond
  copy-forward, and both add operator-visible failure modes.
- **Merging state across generations.** Rejected: no correct merge of undo or
  served leases, and none is needed when each generation owns its file.

## Consequences

- A rollback opens its own generation; a schema upgrade preserves undo history; a
  downgrade followed by a re-upgrade reuses the newer file untouched.
- Two processes adopting at once are unordered but safe: `link` (or the lock+rename
  fallback) makes one destination win, and the loser uses the winner's complete file.
- Only a complete snapshot is ever renamed into place. A crash before install leaves a
  temp and a reclaimable lock directory beside the destination — never a visible
  half-open destination; a crash after install leaves a complete destination. The next
  open discards matching stale temps (young temps are left to a live adopter) and
  treats a zero-length destination as absent.
- One operator-visible refusal remains: a foreign store placed at the
  current-generation path. It names the four recovery pointers.
- Known limitation: the janitor's live set is per-process, so an attached
  generation used by another process on an older build is not visible to this
  process. Versioned naming bounds the damage (newer generations are never pruned,
  and the current generation is protected), but a still-running older build's
  generation can be pruned as an ordinary older file when a newer build's janitor
  runs. Copy-forward re-adopts that generation only if its file still exists.

## Boundary

Builds that predate this record keep their unversioned behavior; this record changes
nothing for an already-released unversioned build. The versioned layout takes effect
for builds carrying this decision.
