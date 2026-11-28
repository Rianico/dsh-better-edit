/**
 * #108 property: no `E_MALFORMED_ANCHOR` reason may quote an unverified anchor.
 *
 * The tool's side of the model–tool boundary (GLOSSARY: `model–tool boundary`) is that it never
 * names a coordinate it has not verified against served state. A quoted anchor-shaped token
 * inside a refusal READS as such a coordinate — that is exactly how the deleted T1/T2 hints
 * (then at the 3-character width: "use bare \"set\" next time", "use only the first hash \"wUp\" … \"AU6\"") steered a model into
 * an unrelated line. This file holds the runtime half; the source half is
 * `test/arch/unverified-anchor-hints.test.ts`.
 */
import { describe, expect, it, beforeAll } from "vitest";
import { ANCHOR_LEN } from "../../src/hashline/geometry.js";
import { DomainError } from "../../src/domain-errors.js";
import { parseHashRef, resEdit } from "../../src/hashline/anchor-pipeline.js";
import { initHasher } from "../../src/hashline/hash-assign.js";

/**
 * The only anchor-shaped literals a refusal may quote: the examples the messages themselves
 * document. `"aB3c"` is the codebase's single documented example (`Expected a 4-char alphanumeric
 * anchor (e.g. "aB3c")` / `Use the hash alone (e.g. "aB3c")`) — it teaches shape, not a coordinate
 * of any file. Keep this set minimal: a token added here is a token the tool may pretend to know.
 */
const DOCUMENTED_EXAMPLE_ALLOWLIST: ReadonlySet<string> = new Set(["aB3c"]);

/** Every double-quoted span in a refusal reason, verbatim. */
function quotedTokens(reason: string): string[] {
  return [...reason.matchAll(/"([^"]*)"/g)].map((m) => m[1]!);
}

const ANCHOR_SHAPE = new RegExp(`^[A-Za-z0-9]{${ANCHOR_LEN}}$`);

function isAnchorShaped(token: string): boolean {
  return ANCHOR_SHAPE.test(token);
}

/** Quoted tokens that look like a coordinate but are not a documented shape example. */
function offendingTokens(reason: string): string[] {
  return quotedTokens(reason).filter(
    (token) => isAnchorShaped(token) && !DOCUMENTED_EXAMPLE_ALLOWLIST.has(token),
  );
}

type Refusal = { ref: string; via: "resEdit" | "parseHashRef"; reason: string };

function reasonOf(error: unknown): string {
  if (!(error instanceof DomainError)) throw error;
  expect(error.code).toBe("E_MALFORMED_ANCHOR");
  const payload = error.payload as { reason?: unknown };
  if (typeof payload.reason !== "string")
    throw new Error("E_MALFORMED_ANCHOR payload has no reason");
  return payload.reason;
}

function collect(ref: string, via: Refusal["via"]): Refusal | undefined {
  try {
    if (via === "resEdit") {
      resEdit({ anchor_from: ref, anchor_to: "aB3c", replace_with: "new" });
    } else {
      parseHashRef(ref);
    }
    return undefined;
  } catch (error) {
    return { ref, via, reason: reasonOf(error) };
  }
}

/**
 * Each entry is a defect shape from issue #108, not a random string:
 * pastes whose first alnum run is a real anchor of another line, fabricated pairs, no-alnum
 * blocks, and the single-line shapes that reach `diagRef`.
 */
const CORPUS: string[] = [
  "settlementStatus: '',\n      remark: ''\n    })\n  })",
  'wUp│  "site": {\nconst beta = 2;',
  "AU6│}\nconst gamma = 3;",
  '— —"\n"││"',
  "│\n│",
  "x│y\nz│w",
  "abc│a\ndef│b",
  "1│2\n3│4",
  "aB3\nxyz",
  "const a = 1;\nconst b = 2;\n",
  "abc│content",
  "x│y",
  "+abc│x",
  "-abc│x",
  "123abc",
  "abcd",
  "ab",
  "",
  "   ",
];

/** Deterministic PRNG so a failure is reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FUZZ_ALPHABET = 'ab3X09││\n\n+-" *_/{}()';

beforeAll(async () => {
  await initHasher();
});

describe("#108 no refusal quotes an unverified anchor", () => {
  it("the checker is refutable: a canned pre-fix hint at the live width is flagged", () => {
    const preFix = 'extracted first hash "sett" from 4-line block — use bare "sett" next time';
    expect(offendingTokens(preFix)).toEqual(["sett", "sett"]);
    const preFixPipe =
      'Received 2 lines starting "abc│line one…" — use only the first hash "wUpX" as anchor_from and "AU6m" as anchor_to';
    expect(offendingTokens(preFixPipe)).toEqual(["wUpX", "AU6m"]);
    expect(
      offendingTokens(`Expected a ${ANCHOR_LEN}-char alphanumeric anchor (e.g. "aB3c").`),
    ).toEqual([]);
  });

  it("the corpus refuses and leaks nothing (both entry points)", () => {
    const refusals = [
      ...CORPUS.map((ref) => collect(ref, "resEdit")),
      ...CORPUS.map((ref) => collect(ref, "parseHashRef")),
    ].filter((refusal): refusal is Refusal => refusal !== undefined);

    expect(refusals.length).toBeGreaterThanOrEqual(CORPUS.length);
    expect(offendingTokens(refusals.map((r) => r.reason).join("\n"))).toEqual([]);
    expect(refusals.some((r) => quotedTokens(r.reason).includes("aB3c"))).toBe(true);
  });

  it("fuzz: 300 block-shaped and anchor-shaped inputs leak nothing", () => {
    const rand = mulberry32(0x108);
    const samples: string[] = [];
    for (let i = 0; i < 300; i++) {
      const length = Math.floor(rand() * 25);
      let sample = "";
      for (let j = 0; j < length; j++) {
        sample += FUZZ_ALPHABET[Math.floor(rand() * FUZZ_ALPHABET.length)]!;
      }
      samples.push(sample);
    }

    const refusals = [
      ...samples.map((ref) => collect(ref, "resEdit")),
      ...samples.map((ref) => collect(ref, "parseHashRef")),
    ].filter((refusal): refusal is Refusal => refusal !== undefined);

    expect(refusals.length).toBeGreaterThan(300);
    expect(offendingTokens(refusals.map((r) => r.reason).join("\n"))).toEqual([]);
  });
});
