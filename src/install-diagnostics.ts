/**
 * One structured install record per agent, retained in-process as the contract
 * of record, plus the visible warning that announces it. Both the install and
 * the inactive-row health probe announce through `emitInstallNotice`, so the
 * line reaches the process stderr a real boot exposes.
 *
 * Ref: docs/adr/0032-install-consults-preset-tool-policy.md
 * Ref: docs/adr/0066-inactive-row-health-probe.md
 */
import type { ProbeAnswers, ProbeFallback, ToolPolicy } from "./preset-toolset.js";

/** The fields one agent's install reports, including the post-install read check. */
export interface InstallDiagnostic {
  agent: string;
  preset: string | null;
  boundKey: boolean;
  policy: ToolPolicy;
  /** `null` under `provide`, whose install skips the composition probe. */
  probe: ProbeAnswers | null;
  /** The names this install actually registered, `read` included. */
  tools: string[];
  fallback: ProbeFallback | null;
  read: boolean;
}

const diagnostics = new Map<string, InstallDiagnostic>();
let installRowActivated = false;

/** Render the one-line record the visible warning channel receives. */
export function formatInstallDiagnostic(record: InstallDiagnostic): string {
  return `dsh-better-edit: tool set ${JSON.stringify(record)}`;
}

/**
 * Announce one install notice on the process warning channel. A host root
 * logger is silent on a real 0.2.2 boot while `console.warn` reaches stderr.
 *
 * Ref: docs/adr/0032-install-consults-preset-tool-policy.md
 */
export function emitInstallNotice(message: string): void {
  try {
    console.warn(message);
  } catch {
    // HACK: observability only — a broken console must never fail an install
  }
}

/**
 * Retain one record and announce it once. A console that throws or is absent
 * changes nothing: the in-process surface is the contract of record.
 */
export function recordInstallDiagnostic(record: InstallDiagnostic): void {
  diagnostics.set(record.agent, record);
  emitInstallNotice(formatInstallDiagnostic(record));
}

/** Mark the main bundle row as activated; the health row uses this to wait for a slow install. */
export function markInstallRowActivated(): void {
  installRowActivated = true;
}

/** Whether the main bundle row's `apply` has run in this module instance. */
export function isInstallRowActivated(): boolean {
  return installRowActivated;
}

/** Retrievable debug surface: the most recent install record for one agent. */
export function installDiagnosticFor(agentId: string): InstallDiagnostic | undefined {
  return diagnostics.get(agentId);
}

/** Retrievable debug surface: every agent's most recent install record. */
export function installDiagnostics(): InstallDiagnostic[] {
  return [...diagnostics.values()];
}

/** Test helper: drop retained records so they cannot leak between cases. */
export function clearInstallDiagnosticsForTests(): void {
  diagnostics.clear();
  installRowActivated = false;
}
