/**
 * The one visible channel for plugin-authored diagnostics: a host root logger
 * is silent on a real 0.2.2 boot while the process warning channel reaches
 * stderr. The boundary is one already-rendered string, so a caller value can
 * never be re-interpreted as a format directive; the leaf imports nothing.
 *
 * Ref: docs/adr/0067-one-visible-notice-channel.md
 */

/** Plain summary of one janitor pass, as rendered by `janitorNoticeMessage`. */
export interface MaintenanceNoticeSummary {
  counts: Readonly<Record<string, number>>;
  compactionReason: string;
  bytesBefore: number;
  reclaimedBytes: number;
  deepCheckFailed: boolean;
  rebuilt: boolean;
}

/**
 * Render the one contained maintenance notice for a janitor pass, or
 * `undefined` when the pass did no observable work (a clean no-op stays
 * silent). Pure and leaf-local: callers pass the structured outcome, never
 * prose to re-parse.
 */
export function janitorNoticeMessage(summary: MaintenanceNoticeSummary): string | undefined {
  const deleted = Object.entries(summary.counts)
    .filter(([, n]) => n > 0)
    .map(([family, n]) => `${family}=${n}`);
  const compactionObservable =
    summary.compactionReason === "completed" ||
    summary.compactionReason === "busy" ||
    summary.compactionReason === "failed";
  if (
    deleted.length === 0 &&
    !compactionObservable &&
    !summary.rebuilt &&
    !summary.deepCheckFailed
  ) {
    return undefined;
  }
  const segments: string[] = [];
  if (deleted.length > 0) segments.push(`deleted ${deleted.join(", ")}`);
  let compaction = `compaction=${summary.compactionReason} bytesBefore=${summary.bytesBefore}`;
  if (summary.compactionReason === "completed") {
    compaction += ` reclaimedBytes=${summary.reclaimedBytes}`;
  }
  segments.push(compaction);
  if (summary.rebuilt) segments.push("heal=rebuilt");
  else if (summary.deepCheckFailed) segments.push("heal=deep-check-failed");
  return `dsh-better-edit: janitor pass ${segments.join("; ")}`;
}

/**
 * The one notice sanitizer: collapse an unknown failure to a bounded single line with C0/C1
 * controls and bidirectional formatting characters replaced by spaces, so a hostile or
 * merely noisy error message can never spoof terminal lines through a plugin notice.
 * Every lifecycle/rebuild failure notice routes its error text through here.
 */
export function sanitizeNoticeMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const sanitized = [...raw]
    .map((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      if (
        code < 32 ||
        code === 127 ||
        (code >= 128 && code <= 159) ||
        code === 0x061c ||
        code === 0x200e ||
        code === 0x200f ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069)
      ) {
        return " ";
      }
      return ch;
    })
    .join("");
  return sanitized.trim().slice(0, 200);
}

/** Write one pre-rendered notice on the process warning channel; never fails the caller. */
export function emitPluginNotice(message: string): void {
  try {
    console.warn(message);
  } catch {
    // HACK: observability only — a broken console must never fail the caller
  }
}
