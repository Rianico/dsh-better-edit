# Comment grammar

The grammar is executable. `scripts/comment-gate-predicate.mjs` classifies comments and
`scripts/oxlint-plugin-comment-gate.js` (`harness/no-comments`) reports each violation with its
allowed replacement. Scope and the empty baseline live in `.oxlintrc.json` and
`test/arch/comment-gate-baseline.json`; parser parity and the legacy ceiling are pinned by
`test/arch/comment-gate.test.ts`. Decision: [ADR-0056](../adr/0056-comment-gate-ratchet.md).
