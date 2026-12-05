/**
 * Fail-closed execution gate for the mutating tools an install claims before
 * the preset probe settles. A claimed definition registers synchronously so the
 * first composed schema names it; the gate refuses execution until the probe
 * answers, and stays closed for a declined claim.
 *
 * Ref: docs/adr/0032-install-consults-preset-tool-policy.md
 * @module dsh-better-edit/preset-guard
 */

/** One claimed tool's policy state: unknown, granted, or refused. */
export type PresetClaim = "pending" | "claimed" | "declined";

/** Enough of a tool definition to wrap `execute` while keeping object identity. */
interface GuardedDefinition {
  name: string;
  execute: (args: never, exec: never) => Promise<unknown>;
}

/** The per-install claim registry the install and the guard share. */
export interface PresetToolGate {
  /** Mark one name as granted after the probe answers. */
  allow(name: string): void;
  /** Mark one name as refused; the install then unregisters it. */
  deny(name: string): void;
  /** Read one name's current claim (`pending` until an install settles it). */
  claimFor(name: string): PresetClaim;
  /** Wrap the definition's `execute` in place and return the same object. */
  guard<T extends GuardedDefinition>(def: T): T;
}

/**
 * The model-facing refusal. A tool error is the containment contract: the host
 * materializes a thrown body error as a structured `isError` result, so a
 * denied call fails without ending the turn.
 */
export function presetRefusal(name: string, claim: PresetClaim): Error {
  if (claim === "pending") {
    return new Error(
      `The hashline ${name} tool is awaiting its preset policy check; retry once it settles. Nothing was written.`,
    );
  }
  return new Error(
    `The composed preset does not include ${name}; the hashline ${name} tool is unavailable to this agent for this session. Nothing was written.`,
  );
}

/** Build the gate one install owns; nothing is claimed until the install names it. */
export function createPresetGate(): PresetToolGate {
  const claims = new Map<string, PresetClaim>();
  const claimFor = (name: string): PresetClaim => claims.get(name) ?? "pending";
  return {
    allow(name) {
      claims.set(name, "claimed");
    },
    deny(name) {
      claims.set(name, "declined");
    },
    claimFor,
    guard<T extends GuardedDefinition>(def: T): T {
      const original = def.execute.bind(def);
      def.execute = ((args: never, exec: never) => {
        const claim = claimFor(def.name);
        if (claim !== "claimed") return Promise.reject(presetRefusal(def.name, claim));
        return original(args, exec);
      }) as T["execute"];
      return def;
    },
  };
}
