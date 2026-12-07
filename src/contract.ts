/**
 * One module owns the request shapes for the hashline tools — edit,
 * read, undo_last_edit — plus their validation. Field sets are
 * declared once here; every tool validates through these asserts, and the
 * E_BAD_PAYLOAD vocabulary is shared instead of re-implemented per tool.
 *
 * Contract mirrors upstream ADR-0015: {file: string, edits: [{anchor_from, anchor_to, text | text_ref[, at]},...]} named-object payload
 * (plus legacy tuple items and legacy key spellings folded pre-validation), single-file, atomic. batch_edit is removed.
 * @module dsh-better-edit/contract
 */

import { EDITS_MAX_ITEMS } from "./constants.js";
import { isEncodingMigrationConsent } from "./encoding-consent.js";
import type { EncodingMigrationConsent } from "./encoding-consent.js";
import type { ReadWindow } from "./file-view.js";
import type { EditMode } from "./edit-mode.js";
import { isRec, normalizeFilePath, rejectUnknownFields } from "./utils.js";
import { DomainError } from "./domain-errors.js";
import { ANCHOR_LEN } from "./hashline/geometry.js";
import { isEditPlacement } from "./hashline/anchor-pipeline.js";
import type { EditPlacement } from "./hashline/anchor-pipeline.js";

export type { EditMode };

export type { EditPlacement };

export type TextRefMode = "copy" | "cut";

export interface TextRef {
  anchor_from: string;
  anchor_to: string;
  file?: string;
  mode: TextRefMode;
}

export type EditItem = {
  anchor_from: string;
  anchor_to: string;
  text?: string;
  text_ref?: TextRef;
  at?: EditPlacement;
};

export type EditRequest = {
  file: string;
  edits: EditItem[];
  /**
   * "general" (default) refuses bytes reproducing served rows;
   * "literal" declares them as intended file content (W_LITERAL_BYPASS).
   */
  mode?: EditMode;
  /**
   * true = preview only: validate anchors and leases and compute the diff without
   * writing to disk, recording undo, or updating leases. Absent or null means false.
   */
  dry_run?: boolean;
  /**
   * Per-call encoding-migration consent for this edit: `"refuse"` never converts the file,
   * `"utf8"` / `"utf8bom"` convert it to UTF-8 without / with a BOM. Absent delegates to the
   * config ladder (`allowEncodingMigration` > legacy `normalizeToUtf8` > `"refuse"`); a present
   * value outside the enum (including `null`) is refused at admission.
   */
  allow_encoding_migration?: EncodingMigrationConsent;
};

export interface EditParams {
  file: string;
  anchor_from: string;
  anchor_to: string;
  text: string;
  at?: EditPlacement;
  /** Legacy single-edit path: literal bypasses the served-echo guard. */
  mode?: EditMode;
}

export interface ReadParams {
  path: string;
  offset?: number;
  limit?: number;
  encoding?: string;
  /**
   * Multi-window read — disjoint line ranges served in one call. Shape and count
   * (max MAX_READ_WINDOWS) are validated in file-view's normWindows.
   */
  windows?: ReadWindow[];
}

export interface UndoParams {
  path: string;
}

export const normalizedEdit = Symbol("normalizedEdit");

export type NormalizedEditRequest = EditRequest & {
  [normalizedEdit]?: true;
};

export function isNormalizedEdit(input: unknown): input is NormalizedEditRequest {
  return isRec(input) && (input as Record<string | symbol, unknown>)[normalizedEdit] === true;
}

function isTextRefMode(value: unknown): value is TextRefMode {
  return value === "copy" || value === "cut";
}

function textRefFromEntry(value: unknown): TextRef | undefined {
  if (!isRec(value)) return undefined;
  const folded = value as Record<string, unknown>;
  const keys = new Set(Object.keys(folded));
  if (typeof folded.anchor_from !== "string" || typeof folded.anchor_to !== "string")
    return undefined;
  if (!isTextRefMode(folded.mode)) return undefined;
  if (folded.file !== undefined && (typeof folded.file !== "string" || folded.file.length === 0))
    return undefined;
  const allowed = new Set(["anchor_from", "anchor_to", "file", "mode"]);
  if ([...keys].some((key) => !allowed.has(key))) return undefined;
  return {
    anchor_from: folded.anchor_from,
    anchor_to: folded.anchor_to,
    ...(folded.file === undefined ? {} : { file: folded.file as string }),
    mode: folded.mode,
  };
}

export function itemFromTuple(value: unknown): EditItem | undefined {
  if (!Array.isArray(value) || value.length !== 3) return undefined;
  const [anchor_from, anchor_to, text] = value as unknown[];
  if (typeof anchor_from !== "string" || typeof anchor_to !== "string" || typeof text !== "string")
    return undefined;
  return { anchor_from, anchor_to, text };
}

/**
 * Accept the named-object form ({ anchor_from, anchor_to, text[, at] } or
 * { anchor_from, anchor_to, text_ref[, at] }), the legacy tuple form
 * ([a, b, t]), and the legacy-key form ({ remove_from, remove_to,
 * replacement_text }) per edits entry — all fold to the named item with exactly
 * one payload (plus `at` when the named form carries it). Mixed old/new keys,
 * extra keys, a `replace_with` spelling, both payloads, neither payload, and
 * 2-/4-position tuples return undefined so the caller rejects with E_BAD_PAYLOAD.
 * A null in any slot refuses: admission is strict (E1) — only the top-level `dry_run`
 * reads null as absent.
 */
export function itemFromEntry(value: unknown): EditItem | undefined {
  if (Array.isArray(value)) return itemFromTuple(value);
  if (isRec(value)) {
    const rec = value as Record<string, unknown>;
    const folded = rec;
    const keys = new Set(Object.keys(folded));
    const useLegacy =
      keys.size === LEGACY_ITEM_KS.size && [...LEGACY_ITEM_KS].every((k) => keys.has(k));
    const useText =
      ["anchor_from", "anchor_to", "text"].every((k) => keys.has(k)) &&
      [...keys].every((k) => TEXT_ITEM_KS.has(k));
    const useRef =
      ["anchor_from", "anchor_to", "text_ref"].every((k) => keys.has(k)) &&
      [...keys].every((k) => REF_ITEM_KS.has(k));
    if (!useLegacy && !useText && !useRef) return undefined;
    if (!useLegacy) {
      const from = folded.anchor_from;
      const to = folded.anchor_to;
      if (typeof from !== "string" || typeof to !== "string") return undefined;
      const placed = "at" in folded;
      if (placed && !isEditPlacement(folded.at)) return undefined;
      const placement =
        placed && isEditPlacement(folded.at) ? { at: folded.at as EditPlacement } : {};
      if (useText) {
        if (typeof folded.text !== "string") return undefined;
        return { anchor_from: from, anchor_to: to, text: folded.text as string, ...placement };
      }
      const ref = textRefFromEntry(folded.text_ref);
      if (ref === undefined) return undefined;
      return { anchor_from: from, anchor_to: to, text_ref: ref, ...placement };
    }
    const from = rec.remove_from;
    const to = rec.remove_to;
    const text = rec.replacement_text;
    if (typeof from !== "string" || typeof to !== "string" || typeof text !== "string")
      return undefined;
    return {
      anchor_from: from,
      anchor_to: to,
      text,
    };
  }
  return undefined;
}

const ROOT_INPUT_KS = new Set([
  "file",
  "file_path",
  "path",
  "edits",
  "mode",
  "dry_run",
  "allow_encoding_migration",
  "sandbox_permissions",
  "justification",
]);

export function editRequestFrom(input: unknown): NormalizedEditRequest | undefined {
  if (!isRec(input)) return undefined;
  const rec = input as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!ROOT_INPUT_KS.has(key)) return undefined;
  }
  const { edits, mode, dry_run, allow_encoding_migration } = rec as {
    edits?: unknown;
    mode?: unknown;
    dry_run?: unknown;
    allow_encoding_migration?: unknown;
  };
  const selected = selectFileSpelling(rec);
  if (!selected.named) return undefined;
  const effectiveFile = selected.value;
  if (typeof effectiveFile !== "string") return undefined;
  const effectivePath = sanitizePath(effectiveFile);
  if (effectivePath === null) return undefined;
  if (!Array.isArray(edits) || edits.length === 0) return undefined;
  const items: EditItem[] = [];
  for (const item of edits) {
    const normalized = itemFromEntry(item);
    if (!normalized) return undefined;
    items.push(normalized);
  }
  let effectiveMode: EditMode = "general";
  if (mode !== undefined) {
    if (mode !== "general" && mode !== "literal") return undefined;
    effectiveMode = mode;
  }
  let effectiveDryRun = false;
  if (dry_run !== undefined && dry_run !== null) {
    if (typeof dry_run !== "boolean") return undefined;
    effectiveDryRun = dry_run;
  }
  let effectiveConsent: EncodingMigrationConsent | undefined;
  if (allow_encoding_migration !== undefined) {
    if (!isEncodingMigrationConsent(allow_encoding_migration)) return undefined;
    effectiveConsent = allow_encoding_migration;
  }
  return {
    file: effectivePath,
    edits: items,
    mode: effectiveMode,
    dry_run: effectiveDryRun,
    ...(effectiveConsent === undefined ? {} : { allow_encoding_migration: effectiveConsent }),
  };
}

/**
 * Strip Gemma-4 tool-call bleed wrappers from a path string: `<|>`, `\u2502`, `|`
 * pairs plus surrounding quotes/backticks, applied iteratively. Returns the
 * cleaned path, or null when nothing usable remains (caller rejects).
 */
/** Paired/single bleed wrappers, longest-token first. Each entry strips one layer. */
const PATH_WRAPPERS: ReadonlyArray<{
  open: string;
  close: string;
  /** Minimum surviving length guard (keeps `"<|>"` alone from vanishing mid-loop). */
  minLen: number;
  pairOnly: boolean;
}> = [
  { open: "<|>", close: "<|>", minLen: 6, pairOnly: false },
  { open: "\u2502", close: "\u2502", minLen: 2, pairOnly: true },
  { open: "|", close: "|", minLen: 2, pairOnly: true },
  { open: '"', close: '"', minLen: 0, pairOnly: true },
  { open: "'", close: "'", minLen: 0, pairOnly: true },
  { open: "`", close: "`", minLen: 0, pairOnly: true },
];

export function sanitizePath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let cleaned = value.trim();
  let changed = true;
  while (changed) {
    changed = false;
    for (const w of PATH_WRAPPERS) {
      if (cleaned.length > w.minLen && cleaned.startsWith(w.open) && cleaned.endsWith(w.close)) {
        cleaned = cleaned.slice(w.open.length, -w.close.length).trim();
        changed = true;
      } else if (!w.pairOnly) {
        if (cleaned.startsWith(w.open)) {
          cleaned = cleaned.slice(w.open.length).trim();
          changed = true;
        } else if (cleaned.endsWith(w.close)) {
          cleaned = cleaned.slice(0, -w.close.length).trim();
          changed = true;
        }
      }
    }
  }
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * The one shape line an admission refusal appends (spec #214): the root keys the payload
 * contract accepts, then the item shape. Deliberately NOT the old canonical-payload paragraph
 * and NOT the submitted input — the model already knows what it sent.
 *
 * Length budget: the tool-boundary refusal renders as the 27-char `[TO MODEL]` envelope
 * header plus a 30-char fault clause plus this line against the 180-char budget
 * (`test/arch/edit-refusal-budget.test.ts`), so this line must stay within 123 chars —
 * it sits exactly at cap today. Keep `text|text_ref` spaceless: the prose form
 * `text | text_ref` reads better but costs 2 chars the budget does not have.
 */
const EDIT_PAYLOAD_SHAPE =
  "Edit payload: { file, edits: [{ anchor_from, anchor_to, text|text_ref, at? }], mode?, dry_run?, allow_encoding_migration? }";

const EDIT_KS = new Set([
  "file",
  "edits",
  "mode",
  "dry_run",
  "allow_encoding_migration",
  "sandbox_permissions",
  "justification",
]);
const READ_KS = new Set(["path", "offset", "limit", "encoding", "windows"]);
const TEXT_ITEM_KS = new Set(["anchor_from", "anchor_to", "text", "at"]);
const REF_ITEM_KS = new Set(["anchor_from", "anchor_to", "text_ref", "at"]);
const LEGACY_ITEM_KS = new Set(["remove_from", "remove_to", "replacement_text"]);

/**
 * Normalize `file_path` → `path` alias on the request record and tuple edits → objects.
 * Returns the input unchanged when not a record; otherwise returns a shallow copy with
 * the alias applied so callers never mutate the original `args` object.
 */
export function normalizeRequest<T>(input: T): Record<string, unknown> | T {
  if (!isRec(input)) return input;
  const record: Record<string, unknown> = { ...input };
  normalizeFilePath(record);
  if (Array.isArray(record.edits)) {
  }
  const valid = editRequestFrom(record);
  if (!valid) return record;
  const normalized: Record<string, unknown> = {
    file: valid.file,
    edits: valid.edits,
    mode: valid.mode,
    dry_run: valid.dry_run,
    ...(valid.allow_encoding_migration === undefined
      ? {}
      : { allow_encoding_migration: valid.allow_encoding_migration }),
  };
  for (const k of ["sandbox_permissions", "justification"]) {
    if (k in record) (normalized as Record<string, unknown>)[k] = record[k];
  }
  Object.defineProperty(normalized, normalizedEdit, { value: true, enumerable: false });
  return normalized;
}

/** @deprecated use normalizeRequest — kept as alias for migration */
export const normReq = normalizeRequest;

export function prepareEditArguments(args: unknown): Record<string, unknown> {
  const valid = editRequestFrom(args as unknown);
  if (valid) {
    return {
      file: valid.file,
      edits: valid.edits,
      mode: valid.mode,
      dry_run: valid.dry_run,
      ...(valid.allow_encoding_migration === undefined
        ? {}
        : { allow_encoding_migration: valid.allow_encoding_migration }),
    };
  }
  throw new DomainError("E_BAD_PAYLOAD", {
    message: `Edit arguments are malformed. ${EDIT_PAYLOAD_SHAPE}`,
  });
}

/** The spellings a caller may name the target with, in payload precedence order. */
const FILE_SPELLINGS = ["file", "path", "file_path"] as const;

/**
 * The payload precedence for naming the target file: `file` > `path` > `file_path`.
 * Values are carried verbatim — `null`, `""`, and non-strings included — so the
 * refusal owners downstream see exactly what the caller sent. One owner for the
 * contract parser and the wire-boundary fold.
 */
type SelectedFile = { readonly named: true; readonly value: unknown } | { readonly named: false };

export function selectFileSpelling(record: Record<string, unknown>): SelectedFile {
  for (const spelling of FILE_SPELLINGS) {
    const value = record[spelling];
    if (value !== undefined) return { named: true, value };
  }
  return { named: false };
}
/** The exact refusal ADR-0031 quotes; one sentence, one owner. */
const FILE_REQUIRED_MESSAGE =
  "Edit request file must be a non-empty string; name the file to edit.";

/** The exact refusal for a non-boolean dry_run; one sentence, one owner. */
const DRY_RUN_TYPE_MESSAGE =
  'Edit request "dry_run" must be a boolean (absent or null means false — a live edit).';

/** The exact refusal for a bad encoding-migration consent; one sentence, one owner. */
const ENCODING_CONSENT_MESSAGE =
  'Edit request "allow_encoding_migration" must be "refuse", "utf8", or "utf8bom" (omit it to let the config decide).';

/**
 * #117: is this raw record an unnamed target rather than a malformed payload?
 *
 * `normalizeRequest` stamps its marker only when `editRequestFrom` succeeds, and
 * the fold rejects a null/absent file — so without this predicate the specific
 * refusal is unreachable and the caller only sees the generic hint. A spelling
 * that is present but wrongly typed is malformed, not unnamed, and stays generic.
 */
function namesNoFile(request: Record<string, unknown>): boolean {
  let seesUnnamed = false;
  for (const key of FILE_SPELLINGS) {
    if (!(key in request)) continue;
    const value = request[key];
    if (typeof value === "string") {
      if (sanitizePath(value) !== null) return false;
      seesUnnamed = true;
      continue;
    }
    if (value === null || value === undefined) {
      seesUnnamed = true;
      continue;
    }
    return false;
  }
  return seesUnnamed || Array.isArray(request.edits);
}

/**
 * #117 reachability: a non-boolean `dry_run` never normalizes, so without this
 * predicate the generic hint is the only message the caller sees.
 */
function hasUnusableDryRun(request: Record<string, unknown>): boolean {
  if (!("dry_run" in request)) return false;
  const value = request.dry_run;
  return value !== null && value !== undefined && typeof value !== "boolean";
}

/**
 * #209 reachability: an out-of-enum `allow_encoding_migration` never normalizes, so without this
 * predicate the generic hint is the only message the caller sees.
 */
function hasUnusableEncodingConsent(request: Record<string, unknown>): boolean {
  if (!("allow_encoding_migration" in request)) return false;
  const value = request.allow_encoding_migration;
  return value !== undefined && !isEncodingMigrationConsent(value);
}

function isWellFormedRef(value: unknown): value is TextRef {
  if (!isRec(value)) return false;
  const rec = value as Record<string, unknown>;
  if (typeof rec.anchor_from !== "string" || typeof rec.anchor_to !== "string") return false;
  if (!isTextRefMode(rec.mode)) return false;
  if (rec.file !== undefined && (typeof rec.file !== "string" || rec.file.length === 0))
    return false;
  const keys = new Set(Object.keys(rec));
  return (
    ["anchor_from", "anchor_to", "mode"].every((key) => keys.has(key)) &&
    [...keys].every(
      (key) => key === "anchor_from" || key === "anchor_to" || key === "file" || key === "mode",
    )
  );
}

function isWellFormedItem(item: EditItem): boolean {
  if (typeof item.anchor_from !== "string" || typeof item.anchor_to !== "string") return false;
  if (item.at !== undefined && !isEditPlacement(item.at)) return false;
  const hasText = item.text !== undefined;
  const hasRef = item.text_ref !== undefined;
  if (hasText === hasRef) return false;
  if (hasText && typeof item.text !== "string") return false;
  if (hasRef && !isWellFormedRef(item.text_ref)) return false;
  return true;
}

export function assertEditRequest(request: unknown): asserts request is NormalizedEditRequest {
  if (isRec(request) && namesNoFile(request)) {
    throw new DomainError("E_BAD_PAYLOAD", { message: FILE_REQUIRED_MESSAGE });
  }

  if (isRec(request) && hasUnusableDryRun(request)) {
    throw new DomainError("E_BAD_PAYLOAD", { message: DRY_RUN_TYPE_MESSAGE });
  }
  if (isRec(request) && hasUnusableEncodingConsent(request)) {
    throw new DomainError("E_BAD_PAYLOAD", { message: ENCODING_CONSENT_MESSAGE });
  }
  if (!isNormalizedEdit(request)) {
    throw new DomainError("E_BAD_PAYLOAD", {
      message: `Edit request is malformed. ${EDIT_PAYLOAD_SHAPE}`,
    });
  }
  rejectUnknownFields(request as Record<string, unknown>, EDIT_KS, "Edit request");
  const req = request as NormalizedEditRequest;
  if (typeof req.file !== "string" || req.file.length === 0) {
    throw new DomainError("E_BAD_PAYLOAD", {
      message: FILE_REQUIRED_MESSAGE,
    });
  }
  if (
    req.allow_encoding_migration !== undefined &&
    !isEncodingMigrationConsent(req.allow_encoding_migration)
  ) {
    throw new DomainError("E_BAD_PAYLOAD", { message: ENCODING_CONSENT_MESSAGE });
  }
  if (req.mode !== undefined && req.mode !== "general" && req.mode !== "literal") {
    throw new DomainError("E_BAD_PAYLOAD", {
      message:
        'Edit request "mode" must be "general" or "literal" (absent means "general"). Reproduced served rows are refused unless mode is "literal".',
    });
  }
  if (!Array.isArray(req.edits) || req.edits.length === 0) {
    throw new DomainError("E_BAD_PAYLOAD", {
      message: 'Edit request requires a non-empty "edits" array.',
    });
  }
  if (req.edits.length > EDITS_MAX_ITEMS) {
    throw new DomainError("E_BAD_PAYLOAD", {
      message: `edit accepts at most ${EDITS_MAX_ITEMS} edits; got ${req.edits.length}. Split the batch.`,
    });
  }
  for (let index = 0; index < req.edits.length; index++) {
    const item = req.edits[index]!;
    if (!isWellFormedItem(item)) {
      throw new DomainError("E_BAD_PAYLOAD", {
        message:
          `Edit request edits[${index}] must be { anchor_from, anchor_to, text, at? } or ` +
          `{ anchor_from, anchor_to, text_ref, at? }: two bare ${ANCHOR_LEN}-char anchors, exactly one ` +
          `payload — the replacement text, or a served-span reference { anchor_from, anchor_to, file?, ` +
          `mode: "copy" | "cut" } — and an optional at of "in-place", "before", or "after".`,
      });
    }
  }
}

export function assertReadRequest(request: unknown): asserts request is ReadParams {
  if (!isRec(request))
    throw new DomainError("E_BAD_PAYLOAD", { message: "Read request must be an object." });
  rejectUnknownFields(request, READ_KS, "Read request");
  if (typeof request.path !== "string" || request.path.length === 0) {
    throw new DomainError("E_BAD_PAYLOAD", {
      message: 'Read request requires a non-empty "path" string.',
    });
  }
}

export function assertUndoRequest(request: unknown): asserts request is UndoParams {
  if (!isRec(request))
    throw new DomainError("E_BAD_PAYLOAD", {
      message: "undo_last_edit request must be an object.",
    });
  normalizeFilePath(request);
  if (typeof request.path !== "string" || request.path.length === 0) {
    throw new DomainError("E_BAD_PAYLOAD", {
      message: 'undo_last_edit request requires a non-empty "path" string.',
    });
  }
}

export const textSchema = {
  type: "string",
  description: 'Bare file content for the range; use "" to delete',
} as const;

export const editAtSchema = {
  type: "string",
  enum: ["in-place", "before", "after"],
  description:
    'Placement relative to the resolved span: "in-place" (default) rewrites it, "before"/"after" splice at the adjacent zero-width point (single-line target only)',
} as const;

export const anchorFromSchema = {
  type: "string",
  description: `Bare ${ANCHOR_LEN}-char hash anchor of the first range line (inclusive)`,
} as const;

export const anchorToSchema = {
  type: "string",
  description: `Bare ${ANCHOR_LEN}-char hash anchor of the last range line (inclusive)`,
} as const;
export const pathSchema = {
  type: "string",
  description: "File path",
} as const;

export const editPathSchema = {
  type: "string",
  minLength: 1,
  description: "Text file to edit (a file, never a directory)",
} as const;

/** One owner for the `dry_run` wire member: the live parameters and this literal both reference it. */
export const dryRunSchema = {
  oneOf: [
    {
      type: "boolean",
      description:
        "Optional preview: when true, validate anchors and leases and compute the diff without writing to disk, recording undo, or updating leases. Absent or null means false (a live edit).",
    },
    { type: "null" },
  ],
} as const;

export const editTupleSchema = {
  type: "array",
  prefixItems: [anchorFromSchema, anchorToSchema, textSchema],
  minItems: 3,
  maxItems: 3,
  description: "[anchor_from, anchor_to, text] (legacy tuple form)",
} as const;

/**
 * Single owner for the `text_ref` mode vocabulary: the validator literal below and the
 * live `edit` parameters both spread this, so `mode: "move"` is refused at the gate
 * instead of falling through to the generic malformed arm.
 */
export const textRefModeSchema = {
  type: "string",
  enum: ["copy", "cut"],
  description: '"copy" re-inserts the referenced span bytes; "cut" additionally retires them',
} as const;

export const textRefFileDescription =
  "Served file to read the span from (omit to reference this file)";

export const textRefDescription =
  "{ anchor_from, anchor_to, file?, mode } — the bytes of a served span";

export const textRefSchema = {
  type: "object",
  additionalProperties: false,
  required: ["anchor_from", "anchor_to", "mode"],
  properties: {
    anchor_from: anchorFromSchema,
    anchor_to: anchorToSchema,
    file: {
      type: "string",
      minLength: 1,
      description: textRefFileDescription,
    },
    mode: textRefModeSchema,
  },
  description: textRefDescription,
} as const;

export const editObjectSchema = {
  type: "object",
  additionalProperties: false,
  required: ["anchor_from", "anchor_to"] as const,
  properties: {
    anchor_from: anchorFromSchema,
    anchor_to: anchorToSchema,
    text: textSchema,
    text_ref: textRefSchema,
    at: editAtSchema,
  },
  description: "{anchor_from, anchor_to, text | text_ref, at?} — exactly one payload",
} as const;

export const editItemSchema = {
  anyOf: [editTupleSchema, editObjectSchema],
  description:
    "Edit entry — either tuple or object form (mixed batches allowed); an object item carries exactly one payload, text or text_ref",
} as const;
export const editToolSchema = {
  type: "object",
  additionalProperties: false,
  required: ["file", "edits"] as const,
  properties: {
    file: editPathSchema,
    edits: {
      type: "array",
      description:
        "Ordered list of edit entries — each entry is a named object {anchor_from, anchor_to, text | text_ref, at?} (legacy tuples still fold pre-validation)",
      minItems: 1,
      maxItems: EDITS_MAX_ITEMS,
      items: editItemSchema,
    },
    dry_run: dryRunSchema,
  },
} as const;
