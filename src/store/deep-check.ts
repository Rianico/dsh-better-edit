/**
 * Store leaf: the deep store health check (`PRAGMA integrity_check` must
 * report exactly `ok`). Deeper than the open-time `quick_check` — it walks
 * the b-tree the janitor's post-run deep check is meant to cover. Throws are
 * the caller's to route. Kept out of the plugin-row `health.ts` so the
 * store-janitor depends only on store leaves.
 * @module dsh-better-edit/store/deep-check
 */
import type { DatabaseSync } from "node:sqlite";

/** Run `PRAGMA integrity_check` over an open connection; true only on exactly `ok`. */
export function deepCheckDatabase(db: DatabaseSync): boolean {
  const rows = db.prepare("PRAGMA integrity_check").all() as { integrity_check?: string }[];
  return rows.length === 1 && rows[0]?.integrity_check === "ok";
}
