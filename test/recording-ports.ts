import type { Ports } from "../src/ports.ts";
import { allStubPorts } from "./stub-ports.ts";

/** Stub ports that report each call, in order, before doing it. */
export function recordingPorts(record: (call: string) => void, overrides: Partial<Ports> = {}): Ports {
  const ports = { ...allStubPorts(), ...overrides };
  const recorded = <A extends unknown[], R>(name: string, call: (...args: A) => R) =>
    (...args: A): R => {
      record(name);
      return call(...args);
    };
  return {
    queue: { claim: recorded("claim", ports.queue.claim) },
    worktrees: { prepare: recorded("worktree", ports.worktrees.prepare) },
    fixer: { fix: recorded("fix", ports.fixer.fix) },
    tests: { run: recorded("tests", ports.tests.run) },
    skeptic: { review: recorded("skeptic", ports.skeptic.review) },
    summaries: ports.summaries,
    babysitter: ports.babysitter,
    pullRequests: {
      ...ports.pullRequests,
      publish: recorded("push", ports.pullRequests.publish),
      waitForChecks: recorded("babysit", ports.pullRequests.waitForChecks),
      merge: recorded("merge", ports.pullRequests.merge),
    },
  };
}
