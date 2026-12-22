import type { Ports } from "../src/ports.ts";
import { createStubPorts } from "../src/stub-ports.ts";

/** Every port as a stand-in that changes nothing and always succeeds. */
export function allStubPorts(): Ports {
  return {
    ...createStubPorts(),
    worktrees: { prepare: async (job) => ({ path: `stub-worktrees/${job.id}`, baseCommit: "stub-base" }) },
    fixer: { fix: async ({ attempt }) => ({ status: "committed", commit: `stub-fix-${attempt}` }) },
    tests: { run: async () => ({ passed: true }) },
    skeptic: { review: async () => ({ passed: true }) },
    pullRequests: {
      publish: async () => ({ status: "published", pullRequest: { number: 1, url: "stub-url" } }),
      waitForChecks: async () => ({ passed: true, checks: { gate: "passed" } }),
      describe: async () => {},
      merge: async () => ({ status: "merged", mergeCommit: "stub-merge", undo: "stub-undo" }),
    },
    summaries: {
      write: async ({ commit }, note) => `summary of ${commit}: ${note ?? ""}`,
      compare: async (from, to) => `${from} became ${to}`,
    },
    babysitter: { brief: async () => null },
  };
}
