/**
 * Anchor geometry — the ONE owner of the width, alphabet, space and probe facts.
 *
 * A leaf module with zero imports, so both the allocator (`hash-assign.ts`) and the error
 * formatter (`domain-errors.ts`) may name the same constants; `domain-errors.ts` cannot import
 * `hash-assign.ts` because that module imports `DomainError` from it.
 *
 * Width 4 with the all-digit spellings reserved: a bare anchor can never look like a line
 * number, and `MAX_HASH_LINES` states the allocatable ceiling that reservation leaves.
 * `SERVED_MAX_LINES` is a different fact — how large a file the read path admits at all.
 */

export const HASH_LEN = 4;
export const ALPH = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
export const ANCHOR_LEN = HASH_LEN;
export const HASH_SEP = "\u2502";
export const HASH_SPACE = ALPH.length ** HASH_LEN;

/** `0`..`9` occupy the last 10 alphabet positions; 10 spellings per position × width. */
export const DIGIT_ALPHABET_BASE = ALPH.length - 10;
export const DIGIT_SPELLING_COUNT = (ALPH.length - DIGIT_ALPHABET_BASE) ** HASH_LEN;
export const USABLE_HASH_SPACE = HASH_SPACE - DIGIT_SPELLING_COUNT;
export const MAX_HASH_LINES = USABLE_HASH_SPACE;

/** The read path's admission bound: distinct from the allocator's ceiling. */
export const SERVED_MAX_LINES = 200_000;

/** Coprime with both `HASH_SPACE` and `USABLE_HASH_SPACE`, so probing covers either fully. */
export const HASH_PROBE_STRIDE = ALPH.length ** 2 + ALPH.length + 1;
