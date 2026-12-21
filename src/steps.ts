import { MAX_ATTEMPTS, type JobState, type StepName } from "./job.ts";
import type { Change, Ports, Verdict } from "./ports.ts";

export type Step = (state: JobState) => Promise<JobState>;

function changeOf({ job, worktreePath, commit }: JobState): Change {
  return { job, worktreePath, commit };
}

function withVerdict(state: JobState, verdict: Verdict): JobState {
  return { ...state, passed: verdict.passed, feedback: verdict.passed ? null : verdict.reason };
}

function prNumberOf(state: JobState): number {
  if (state.prNumber === null) {
    throw new Error(`Job ${state.job.id} has no pull request yet.`);
  }
  return state.prNumber;
}

/** Allows one more try, or gives up. The new attempt number is checkpointed before the fix starts. */
function decideRetry(state: JobState): JobState {
  const canRetry = state.attempt < MAX_ATTEMPTS;
  return { ...state, canRetry, attempt: canRetry ? state.attempt + 1 : state.attempt };
}

export function createSteps(ports: Ports): Record<StepName, Step> {
  return {
    claim: async (state) => {
      await ports.queue.claim(state.job);
      return state;
    },
    worktree: async (state) => {
      const { path, baseCommit } = await ports.worktrees.prepare(state.job);
      return { ...state, worktreePath: path, resetTo: baseCommit };
    },
    fix: async (state) => {
      const { job, attempt, worktreePath, resetTo, feedback } = state;
      const result = await ports.fixer.fix({ job, attempt, worktreePath, resetTo, feedback });
      return result.status === "committed"
        ? { ...withVerdict(state, { passed: true }), commit: result.commit }
        : withVerdict(state, { passed: false, reason: result.reason });
    },
    tests: async (state) => withVerdict(state, await ports.tests.run(changeOf(state))),
    skeptic: async (state) => withVerdict(state, await ports.skeptic.review(changeOf(state))),
    push: async (state) => {
      const { number } = await ports.pullRequests.publish(changeOf(state));
      return { ...state, prNumber: number, resetTo: state.commit };
    },
    babysit: async (state) =>
      withVerdict(state, await ports.pullRequests.waitForChecks(prNumberOf(state), state.commit)),
    retry: async (state) => decideRetry(state),
    merge: async (state) => {
      await ports.pullRequests.merge(prNumberOf(state), state.commit);
      return { ...state, outcome: "merged" };
    },
    park: async (state) => ({ ...state, outcome: "parked" }),
    // The step log records this step's outcome; see step-log.ts.
    log: async (state) => state,
  };
}
