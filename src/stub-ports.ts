import type { Ports } from "./ports.ts";

/** Stand-ins that change nothing and always succeed, until the real steps are built. */
export function createStubPorts(): Ports {
  return {
    queue: { claim: async () => {} },
    worktrees: { prepare: async (job) => ({ path: `stub-worktrees/${job.id}`, baseCommit: "stub-base" }) },
    fixer: { fix: async ({ attempt }) => ({ status: "committed", commit: `stub-fix-${attempt}` }) },
    tests: { run: async () => ({ passed: true }) },
    skeptic: { review: async () => ({ passed: true }) },
    pullRequests: {
      publish: async () => ({ number: 1 }),
      waitForChecks: async () => ({ passed: true }),
      merge: async () => {},
    },
  };
}
