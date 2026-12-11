/**
 * Services the plugin's per-agent install touches: `tools` and `systemPrompt`
 * for the shadow registrations, `fs` for the IO bridge. Cordis refuses
 * property access to an undeclared service ("cannot get property X without
 * inject"), so these MUST be listed or every agent install fails at
 * session-start. The health row reads this list to name a missing service.
 */
export const REQUIRED_SERVICES = ["tools", "systemPrompt", "fs"] as const;
