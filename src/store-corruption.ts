/**
 * Corruption-error classification — the one leaf predicate the hash-store open
 * path and the janitor's deep-check routing share, so only corruption-class
 * failures may quarantine/rebuild and transient errors stay distinct.
 * @module dsh-better-edit/store-corruption
 */
import { DomainError } from "./domain-errors.js";

/** Whether `error` proves the on-disk database is corrupt (vs a transient/decidable fault). */
export function isCorruptionError(error: unknown): boolean {
  if (error instanceof DomainError) return false;
  if (error && typeof error === "object") {
    const errcode = (error as { errcode?: unknown }).errcode;
    if (typeof errcode === "number") {
      return errcode === 11 || errcode === 24 || errcode === 26;
    }
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && /NOTADB|CORRUPT/.test(code)) return true;
  }
  return (
    error instanceof Error &&
    /corrupt|not a database|malformed|database disk image/i.test(error.message)
  );
}
