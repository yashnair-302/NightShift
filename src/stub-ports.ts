import type { Ports } from "./ports.ts";

/** Stands in for the shift's queue when a single job runs, which has nothing to claim. */
export function createStubPorts(): Pick<Ports, "queue"> {
  return { queue: { claim: async () => {} } };
}
