import { beforeAll, describe, expect, it } from "vitest";
import xxhash from "xxhash-wasm";
import { initHasher, xxh32, xxh32Ascii } from "../../src/hashline/hash-assign.js";

type Oracle = Awaited<ReturnType<typeof xxhash>>;
let oracle: Oracle;

beforeAll(async () => {
  await initHasher();
  oracle = await xxhash();
});

function wasm32(input: string, seed: number): number {
  return oracle.h32(input, seed) >>> 0;
}

function expectParity(input: string, seed: number): void {
  const expected = wasm32(input, seed);
  const label = `len=${input.length} seed=${seed >>> 0} input=${JSON.stringify(input.slice(0, 32))}`;
  expect(xxh32(input, seed), label).toBe(expected);
  const ascii = xxh32Ascii(input, seed);
  let allAscii = true;
  for (let i = 0; i < input.length; i++) {
    if (input.charCodeAt(i) > 0x7f) {
      allAscii = false;
      break;
    }
  }
  if (allAscii) {
    expect(ascii, label).toBe(expected);
  } else {
    expect(ascii, label).toBe(-1);
  }
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FIXED_SEEDS = [0, 1, 0x7fffffff, 0x80000000, 0xffffffff];

describe("xxh32 parity with xxhash-wasm", () => {
  it("matches across lengths 0..65, 128 and 1024 for several seeds", () => {
    const rand = mulberry32(0x452);
    const prngSeeds = Array.from({ length: 8 }, () => Math.floor(rand() * 0x100000000));
    const seeds = [...FIXED_SEEDS, ...prngSeeds];
    const lengths = [...Array.from({ length: 66 }, (_, i) => i), 128, 1024];
    for (const seed of seeds) {
      for (const len of lengths) {
        const chars: string[] = [];
        for (let i = 0; i < len; i++) {
          chars.push(String.fromCharCode(Math.floor(rand() * 0x80)));
        }
        expectParity(chars.join(""), seed);
        expectParity("a".repeat(len), seed);
        expectParity(
          Array.from({ length: len }, (_, i) => String.fromCharCode(0x20 + (i % 95))).join(""),
          seed,
        );
      }
    }
  });

  it("matches for every ASCII code unit, alone and embedded", () => {
    for (const seed of FIXED_SEEDS) {
      for (let code = 0; code <= 0x7f; code++) {
        const ch = String.fromCharCode(code);
        expectParity(ch, seed);
        expectParity(`prefix-${ch}-suffix-with-more-text`, seed);
      }
    }
  });

  it("matches for all 28 frozen canon code points", () => {
    const canonCodePoints = [
      0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x0020, 0x0085, 0x00a0, 0x1680, 0x2000, 0x2001,
      0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029,
      0x202f, 0x205f, 0x3000, 0x200e, 0x200f, 0xfeff,
    ];
    expect(canonCodePoints).toHaveLength(28);
    for (const seed of FIXED_SEEDS) {
      for (const cp of canonCodePoints) {
        const ch = String.fromCodePoint(cp);
        expectParity(ch, seed);
        expectParity(`${ch}${ch}body text here${ch}`, seed);
        expectParity(`a${ch}b`, seed);
      }
    }
  });

  it("falls back for non-ASCII and lone surrogates", () => {
    const inputs = [
      "héllo wörld, café, naïve, résumé",
      "日本語テスト文字列ですこれはテストです",
      "emoji 😀🎉🚀 and text",
      "surrogate pair: \ud83d\ude00 end",
      "lone high surrogate: a\ud800b",
      "lone low surrogate: a\udc00b",
      "trailing lone surrogate \udfff",
      "mixed ascii and \u00e9 after sixteen chars",
      "𝕳𝖊𝖑𝖑𝖔 𝖜𝖔𝖗𝖑𝖉 mathematical alphanumeric",
      "\u0000nul then é",
    ];
    for (const seed of FIXED_SEEDS) {
      for (const input of inputs) {
        expect(xxh32Ascii(input, seed), JSON.stringify(input)).toBe(-1);
        expect(xxh32(input, seed), JSON.stringify(input)).toBe(wasm32(input, seed));
      }
    }
  });

  it("returns -1 for a non-ASCII code unit at every boundary position", () => {
    const base = "abcdefghijklmnopqrstuvwxyz0123456789".repeat(3);
    const seeds = [0, 1, 0xffffffff];
    const multiBlockLengths = [47, 48, 49, 63, 64, 65];
    const shortLengths = [...Array.from({ length: 37 }, (_, i) => i), ...multiBlockLengths];
    for (const bad of ["é", "\u0080", "\u0100"]) {
      for (const seed of seeds) {
        for (const len of shortLengths) {
          for (let pos = 0; pos <= len; pos++) {
            const input = `${base.slice(0, pos)}${bad}${base.slice(pos, len)}`;
            expect(xxh32Ascii(input, seed), `len=${len} pos=${pos} seed=${seed}`).toBe(-1);
            expectParity(input, seed);
          }
        }
      }
    }
    for (const bad of ["\ud83d\ude00", "\ud800"]) {
      const lengths = [0, 1, 3, 4, 15, 16, 17, 31, 32, 33, 47, 48, 49, 63, 64, 65];
      for (const seed of seeds) {
        for (const len of lengths) {
          for (let pos = 0; pos <= len; pos++) {
            const input = `${base.slice(0, pos)}${bad}${base.slice(pos, len)}`;
            expect(xxh32Ascii(input, seed), `len=${len} pos=${pos} seed=${seed}`).toBe(-1);
            expectParity(input, seed);
          }
        }
      }
    }
  });
});
