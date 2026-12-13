/**
 * The one visible channel for plugin-authored diagnostics: a host root logger
 * is silent on a real 0.2.2 boot while the process warning channel reaches
 * stderr. The boundary is one already-rendered string, so a caller value can
 * never be re-interpreted as a format directive; the leaf imports nothing.
 *
 * Ref: docs/adr/0067-one-visible-notice-channel.md
 */

/** Write one pre-rendered notice on the process warning channel; never fails the caller. */
export function emitPluginNotice(message: string): void {
  try {
    console.warn(message);
  } catch {
    // HACK: observability only — a broken console must never fail the caller
  }
}
