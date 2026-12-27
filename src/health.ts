/**
 * Inactive-row health probe: one warning per created agent when the main
 * bundle row never activated, so a missing injected service is never silent.
 * Mounted as its own `dsh-better-edit/health` row and importing nothing that
 * needs `fs`, `tools`, or `systemPrompt`.
 *
 * Ref: docs/adr/0066-inactive-row-health-probe.md
 */
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";

import { installDiagnosticFor, isInstallRowActivated } from "./install-diagnostics.js";

export { deepCheckDatabase } from "./store/deep-check.js";
import { emitPluginNotice } from "./notice-channel.js";
import { REQUIRED_SERVICES } from "./required-services.js";

/** Cordis plugin name used by loader diagnostics. */
export const name = "dsh-better-edit/health";

/**
 * Activate with no injected service so this row runs while the main row is
 * still pending. It registers no tool, section, or watcher.
 */
export const inject: readonly string[] = [];

/** How long an activated main row may take before the install count as missing. */
const INSTALL_SETTLE_DEADLINE_MS = 2_500;
const INSTALL_SETTLE_POLL_MS = 10;

/** Announce each agent once when no install record exists for it. */
export function apply(ctx: Context): void {
  const announced = new Set<string>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let alive = true;
  ctx.effect(() => () => {
    alive = false;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  });
  ctx.on("agent/created", ({ agent }: { agent: Agent }) => {
    if (announced.has(agent.id)) return;
    announced.add(agent.id);
    const deadline = Date.now() + INSTALL_SETTLE_DEADLINE_MS;
    const settle = (): void => {
      if (!alive) return;
      if (installDiagnosticFor(agent.id) !== undefined) return;
      // Ref: docs/adr/0066-inactive-row-health-probe.md — an activated main row may write its record after this listener.
      if (isInstallRowActivated() && Date.now() < deadline) {
        const timer = setTimeout(() => {
          timers.delete(timer);
          settle();
        }, INSTALL_SETTLE_POLL_MS);
        timers.add(timer);
        (timer as { unref?: () => void }).unref?.();
        return;
      }
      const missing = REQUIRED_SERVICES.filter((service) => ctx.get(service) === undefined);
      const suffix = missing.length === 0 ? "" : ` (missing service: ${missing.join(", ")})`;
      emitPluginNotice(
        `dsh-better-edit: plugin did not install for agent ${agent.id}: the bundle row is mounted but inactive${suffix}`,
      );
    };
    settle();
  });
}
