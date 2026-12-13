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

import { emitInstallNotice, installDiagnosticFor } from "./install-diagnostics.js";
import { REQUIRED_SERVICES } from "./required-services.js";

/** Cordis plugin name used by loader diagnostics. */
export const name = "dsh-better-edit/health";

/**
 * Activate with no injected service so this row runs while the main row is
 * still pending. It registers no tool, section, or watcher.
 */
export const inject: readonly string[] = [];

/** Announce each agent once when no install record exists for it. */
export function apply(ctx: Context): void {
  const announced = new Set<string>();
  ctx.on("agent/created", ({ agent }: { agent: Agent }) => {
    if (announced.has(agent.id)) return;
    announced.add(agent.id);
    // Ref: docs/adr/0066-inactive-row-health-probe.md — serial dispatch yields after this listener, so the main row's synchronous install record lands before a timer.
    setTimeout(() => {
      if (installDiagnosticFor(agent.id) !== undefined) return;
      const missing = REQUIRED_SERVICES.filter((service) => ctx.get(service) === undefined);
      const suffix = missing.length === 0 ? "" : ` (missing service: ${missing.join(", ")})`;
      emitInstallNotice(
        `dsh-better-edit: plugin did not install for agent ${agent.id}: the bundle row is mounted but inactive${suffix}`,
      );
    }, 0);
  });
}
