/**
 * Store seeding for versioned-generation tests: place a store at an explicit path and stamp,
 * read the persisted stamp back, and fingerprint bytes so source immutability is assertable.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function seedStoreAt(
  path: string,
  stamp: number | undefined,
  rows?: (db: DatabaseSync) => void,
): void {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    if (stamp !== undefined) {
      db.prepare(
        "INSERT INTO meta (key, value) VALUES ('version', ?) " +
          "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ).run(String(stamp));
    }
    rows?.(db);
  } finally {
    db.close();
  }
}

/** The persisted stamp, `"absent"` for a store without one, undefined when the file is gone. */
export function readStamp(path: string): number | "absent" | undefined {
  if (!existsSync(path)) return undefined;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const meta = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
      .get() as { name?: string } | undefined;
    if (meta === undefined) return "absent";
    const row = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
      | { value?: string }
      | undefined;
    if (row?.value === undefined) return "absent";
    return Number.parseInt(row.value, 10);
  } finally {
    db.close();
  }
}

export function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Read the marker row a seeded store carried, to prove which source was adopted. */
export function readMarker(path: string): string | undefined {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare("SELECT value FROM marker").get() as { value?: string } | undefined;
    return row?.value;
  } finally {
    db.close();
  }
}
