/**
 * WorkspaceContext — deep module owning execution context propagation.
 *
 * Single job: propagate `cwd` and `sessionKey` from the DSH tool execution
 * into the plugin's async chain. Previously co-located inside
 * `session-view.ts` (served+drift+workspace+paths re-exports) as
 * "private to this seam, @internal" with an AsyncLocalStorage. That god
 * seam mixed two invariants: served-merge+drift vs context propagation.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { Session } from "@deepseek-ai/dsh-session";
import type { ToolExecution } from "@deepseek-ai/dsh-tools";

const current = new AsyncLocalStorage<string>();

export function withWorkspace<T>(cwd: string, fn: () => Promise<T>): Promise<T> {
  return current.run(cwd, fn);
}

export function workspaceCwd(): string | undefined {
  return current.getStore();
}

export function sessionKeyFor(sessionId?: string): string {
  if (sessionId && sessionId.length > 0) return sessionId;
  throw new Error(
    "sessionKeyFor: tool context carries no session — entrypoints must supply the ToolExecution's session id",
  );
}

/**
 * The dsh 0.2.1+ `workingDirectory` service (`@deepseek-ai/dsh-working-directory`),
 * read structurally because a composition may predate the service — there the
 * session header is still the only directory.
 */
interface WorkingDirectoryLike {
  /** The Session's committed effective directory; a total read, no filesystem I/O. */
  get(session: Session): string;
}

/** The live working directory, when the agent's scope can see the service. */
function workingDirectoryFor(agent: ToolExecution["agent"]): WorkingDirectoryLike | undefined {
  const ctx: { get?: (name: string) => unknown } | undefined = agent?.ctx;
  if (typeof ctx?.get !== "function") return undefined;
  return ctx.get("workingDirectory") as WorkingDirectoryLike | undefined;
}

/**
 * The directory an agent's session operates in — the one owner of the rule.
 *
 * Since dsh 0.2.1 the session header keeps only the directory the session was
 * CREATED in — the `working_directory` tool may have moved the session since —
 * so the effective directory is read from the `workingDirectory` service, whose
 * synchronous `get(session)` returns the committed value. A composition without
 * that service falls back to the header, where the directory lived before the
 * service existed.
 */
export function agentCwd(agent: ToolExecution["agent"] | undefined): string {
  const session = agent?.session;
  const workingDirectory = workingDirectoryFor(agent);
  if (session !== undefined && workingDirectory !== undefined) {
    return workingDirectory.get(session);
  }
  return session?.header.cwd ?? process.cwd();
}

export function execCwd(exec: ToolExecution): string {
  return agentCwd(exec.agent);
}

export function execSessionKey(exec: ToolExecution): string {
  return sessionKeyFor(exec.agent?.session.id);
}
