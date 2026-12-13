import { vi } from "vitest";

export interface ConsoleWarnings {
  readonly messages: string[];
  restore(): void;
}

/**
 * Capture the real warn sink the plugin writes to. The spy pins production
 * behaviour: a swappable hook would let the suite pass while a real boot stays
 * silent.
 *
 * @param onMessage - runs after each captured line, so a case can react to the
 *   notice as it lands (a warn that disposes the writer mid-report).
 */
export function captureConsoleWarnings(onMessage?: (message: string) => void): ConsoleWarnings {
  const messages: string[] = [];
  const spy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    const message = args.map(String).join(" ");
    messages.push(message);
    onMessage?.(message);
  });
  return {
    messages,
    restore() {
      spy.mockRestore();
    },
  };
}
