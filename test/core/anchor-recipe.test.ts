import { describe, expect, it } from "vitest";
import { ALPH, HASH_LEN } from "../../src/hashline/geometry.js";
import { initHasher, idxToHash, lineHashesPure } from "../../src/hashline/index.js";

const BASE = ALPH.length;
const SPACE = BASE ** HASH_LEN;
const ALPH_CODES = Uint8Array.from(ALPH, (char) => char.charCodeAt(0));

function newRecipe(idx: number): string {
  const codes: number[] = [];
  let m = idx;
  for (let place = 0; place < HASH_LEN; place++) {
    codes.push(ALPH_CODES[m % BASE]!);
    m = (m / BASE) | 0;
  }
  return String.fromCharCode(...codes.reverse());
}

function oldRecipeChunks(len: number): string[] {
  const table = Array.from({ length: BASE ** len }, () => "");
  for (let n = 0; n < table.length; n++) {
    let out = "";
    let m = n;
    for (let place = 0; place < len; place++) {
      out = ALPH[m % BASE]! + out;
      m = Math.floor(m / BASE);
    }
    table[n] = out;
  }
  return table;
}

function newRecipeChunks(len: number): string[] {
  const table = Array.from({ length: BASE ** len }, () => "");
  for (let n = 0; n < table.length; n++) {
    const codes: number[] = [];
    let m = n;
    for (let place = 0; place < len; place++) {
      codes.push(ALPH_CODES[m % BASE]!);
      m = (m / BASE) | 0;
    }
    table[n] = String.fromCharCode(...codes.reverse());
  }
  return table;
}

const HIGH_LEN = Math.ceil(HASH_LEN / 2);
const LOW_LEN = HASH_LEN - HIGH_LEN;
const OLD_HIGH = oldRecipeChunks(HIGH_LEN);
const OLD_LOW = oldRecipeChunks(LOW_LEN);
const NEW_HIGH = newRecipeChunks(HIGH_LEN);
const NEW_LOW = newRecipeChunks(LOW_LEN);
const LOW_RADIX = BASE ** LOW_LEN;

describe("anchor derivation recipe (#384)", () => {
  it("matches the pre-change prepend recipe over the whole index space", () => {
    expect(NEW_HIGH).toEqual(OLD_HIGH);
    expect(NEW_LOW).toEqual(OLD_LOW);
    expect(OLD_HIGH.length * OLD_LOW.length).toBe(SPACE);
  });

  it("materializes one fromCharCode call as the chunk concatenation", () => {
    for (let idx = 0; idx < SPACE; idx += 3_607) {
      const high = NEW_HIGH[(idx / LOW_RADIX) | 0]!;
      const low = NEW_LOW[idx % LOW_RADIX]!;
      expect(newRecipe(idx)).toBe(high + low);
      expect(idxToHash(idx)).toBe(high + low);
    }
    expect(newRecipe(SPACE - 1)).toBe(
      NEW_HIGH[((SPACE - 1) / LOW_RADIX) | 0]! + NEW_LOW[(SPACE - 1) % LOW_RADIX]!,
    );
  });

  it("matches anchors from the live public derivation", async () => {
    await initHasher();
    const lines = Array.from({ length: 2_000 }, (_, i) => `line-${i}`);
    const anchors = lineHashesPure(lines.join("\n"));
    for (const anchor of anchors) {
      let idx = 0;
      for (let place = 0; place < HASH_LEN; place++) {
        const digit = ALPH.indexOf(anchor[place]!);
        expect(digit).toBeGreaterThanOrEqual(0);
        idx = idx * BASE + digit;
      }
      expect(anchor).toBe(newRecipe(idx));
    }
  });
});
