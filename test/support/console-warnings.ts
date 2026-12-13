import { vi } from "vitest";

export interface ConsoleWarnings {
  readonly messages: string[];
  restore(): void;
}

/**
 * Capture the real warn sink the plugin writes to. The spy pins production
 * behaviour: a swappable hook would let the suite pass while a real boot stays
 * silent.
 */
export function captureConsoleWarnings(): ConsoleWarnings {
  const messages: string[] = [];
  const spy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    messages.push(args.map(String).join(" "));
  });
  return {
    messages,
    restore() {
      spy.mockRestore();
    },
  };
}
