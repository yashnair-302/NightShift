import type { Ports } from "./ports.ts";

/** Stand-ins that change nothing and always succeed, until the real steps are built. */
export function createStubPorts(): Pick<Ports, "queue" | "skeptic"> {
  return {
    queue: { claim: async () => {} },
    skeptic: { review: async () => ({ passed: true }) },
  };
}
