/**
 * Explicit preset tool policy. `shadow` (the default) installs only what the
 * bound preset resolves; `provide` installs the full hashline set for users
 * whose composition cannot be read. The environment variable is the escape
 * hatch for a profile a user cannot edit.
 *
 * Ref: docs/adr/0032-install-consults-preset-tool-policy.md
 */
import { z } from "zod";

import type { ToolPolicy } from "./preset-toolset.js";

/** Environment override read at mount time; `shadow` or `provide`. */
export const TOOL_POLICY_ENV = "DSH_BETTER_EDIT_TOOL_POLICY";

/**
 * The plugin config the harness may pass on the bundle row. A bundle `insert` entry carries no
 * `config`, and cordis validates the row against this schema with `undefined`; the object-level
 * default keeps that standard install path mountable instead of failing the whole row.
 */
export const Config = z
  .object({
    toolPolicy: z.enum(["shadow", "provide"]).default("shadow"),
  })
  .default({ toolPolicy: "shadow" });

function normalize(value: unknown): ToolPolicy | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return normalized === "shadow" || normalized === "provide" ? normalized : undefined;
}

/**
 * Resolve the policy: the environment wins over the row config, and an
 * unrecognized value is ignored so a typo cannot silently flip the install.
 * `shadow` is the default because presence inference was the #292 defect.
 */
export function toolPolicyFrom(config?: unknown, env: NodeJS.ProcessEnv = process.env): ToolPolicy {
  const fromEnv = normalize(env[TOOL_POLICY_ENV]);
  if (fromEnv !== undefined) return fromEnv;
  const raw = (config as { toolPolicy?: unknown } | undefined)?.toolPolicy;
  return normalize(raw) ?? "shadow";
}
