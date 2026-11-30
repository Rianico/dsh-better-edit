/**
 * The ONE way tests derive a file's expected anchors: the file's seed from its canonical
 * absolute path, fed to the pure allocator. A test that re-derives anchors from content alone
 * describes the pathless fallback, not what `read` serves for a file.
 * @module dsh-better-edit/test-anchors
 */

import { fileAnchorSeed } from "../../src/hashline/hash.js";
import { lineHashesPure } from "../../src/hashline/hash-assign.js";

/** The seed a file's anchors are derived under. */
export async function seededSeed(absolutePath: string): Promise<number> {
  return fileAnchorSeed(absolutePath);
}

/** The anchors a full read of `content` at `absolutePath` serves, in line order. */
export async function seededHashes(content: string, absolutePath: string): Promise<string[]> {
  return lineHashesPure(content, new Set(), 0, 0, await seededSeed(absolutePath));
}
