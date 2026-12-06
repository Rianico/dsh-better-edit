/**
 * One structured install record per agent, kept in-process so the desktop
 * packaging path can read it even when `logger.warn` is not surfaced. The same
 * record is emitted as a single log line.
 *
 * Ref: docs/adr/0032-install-consults-preset-tool-policy.md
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

/** Render the one-line record the host logger receives. */
export function formatInstallDiagnostic(record: InstallDiagnostic): string {
  return `dsh-better-edit: tool set ${JSON.stringify(record)}`;
}

/**
 * Retain one record and emit it. A logger that throws or is absent changes
 * nothing: the in-process surface is the contract of record.
 */
export function recordInstallDiagnostic(
  record: InstallDiagnostic,
  logger?: { warn(message: string): void },
): void {
  diagnostics.set(record.agent, record);
  try {
    logger?.warn(formatInstallDiagnostic(record));
  } catch {
    // HACK: diagnostics must never fail an install
  }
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
}
