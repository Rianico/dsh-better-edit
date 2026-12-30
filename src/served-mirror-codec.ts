/**
 * The pure codec for the served mirror payload (#406, adapted from upstream `c00d9c0` #464a/b).
 *
 * Three stored forms share `served_session_meta.hashes` plus the `mirror_mode` discriminator:
 * legacy (mode NULL, a JSON array, readable forever), spans (mode "spans", non-null positions
 * only), and dense (mode "dense", no payload: the bound snapshot's lineage anchors are
 * duplicate-resolved on load). Decoding sniffs the payload form (`[` legacy, `{` spans);
 * anything else is `undefined` and fails closed to corrupt-mirror handling.
 */
import { SERVED_MAX_LINES } from "./hashline/geometry.js";
import { isAnchorSpelling } from "./snapshot-lineage.js";

export type ServedMirrorMode = "dense" | "spans";

interface SpansMirrorPayload {
  len: number;
  at: Record<string, string>;
}

/** The spans payload for a materialized mirror: length plus its non-null positions only. */
export function encodeSpansPayload(values: readonly (string | null)[]): string {
  const at: Record<string, string> = {};
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (value !== null && value !== undefined) at[i] = value;
  }
  const payload: SpansMirrorPayload = { len: values.length, at };
  return JSON.stringify(payload);
}

/** The legacy JSON-array mirror, or `undefined` when `raw` is not a valid one. */
export function parseLegacyServedList(raw: string): (string | null)[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  for (const entry of parsed) {
    if (entry === null) continue;
    if (!isAnchorSpelling(entry)) return undefined;
  }
  return parsed as (string | null)[];
}

/** The spans mirror for `raw`, or `undefined` when it is not a valid spans payload. */
function decodeSpansPayload(raw: string): (string | null)[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const { len, at } = parsed as { len?: unknown; at?: unknown };
  if (typeof len !== "number" || !Number.isSafeInteger(len) || len < 0) return undefined;
  if (len > SERVED_MAX_LINES) return undefined;
  if (typeof at !== "object" || at === null || Array.isArray(at)) return undefined;
  const values: (string | null)[] = Array.from({ length: len }, () => null);
  for (const [key, value] of Object.entries(at as Record<string, unknown>)) {
    const position = Number(key);
    if (!Number.isSafeInteger(position) || String(position) !== key) return undefined;
    if (position < 0 || position >= len) return undefined;
    if (!isAnchorSpelling(value)) return undefined;
    values[position] = value;
  }
  return values;
}

/** The stored mirror for a `hashes` payload, sniffed by form; `undefined` when neither parses. */
export function decodeMirrorPayload(raw: string): (string | null)[] | undefined {
  const trimmed = raw.trimStart();
  if (trimmed.startsWith("[")) return parseLegacyServedList(raw);
  if (trimmed.startsWith("{")) return decodeSpansPayload(raw);
  return undefined;
}

/**
 * The duplicate resolution every dense write applied: an anchor keeps only its LAST position,
 * earlier occurrences read `null`. Applied to lineage anchors on a dense load so the derived
 * mirror is byte-identical to the array the legacy writer would have stored.
 */
export function dedupServedAnchors(anchors: readonly string[]): (string | null)[] {
  const out: (string | null)[] = Array.from({ length: anchors.length }, () => null);
  const lastPositionByAnchor = new Map<string, number>();
  for (let i = 0; i < anchors.length; i++) {
    const anchor = anchors[i]!;
    const previous = lastPositionByAnchor.get(anchor);
    if (previous !== undefined) out[previous] = null;
    lastPositionByAnchor.set(anchor, i);
    out[i] = anchor;
  }
  return out;
}
