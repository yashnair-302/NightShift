import { MAX_ATTEMPTS, type JobState, type StepName } from "./job.ts";
import type { Change, Parked, Ports, Verdict } from "./ports.ts";

export type Step = (state: JobState) => Promise<JobState>;

function changeOf({ job, worktreePath, baseCommit, commit, checks }: JobState): Change {
  return { job, worktreePath, baseCommit, commit, checks };
}

function withVerdict(state: JobState, verdict: Verdict): JobState {
  return verdict.passed
    ? { ...state, passed: true, feedback: null, isFinal: false }
    : { ...state, passed: false, feedback: verdict.reason, isFinal: verdict.isFinal ?? false };
}

function withCheck(state: JobState, name: "tests" | "skeptic", verdict: Verdict): JobState {
  const checks = { ...state.checks, [name]: verdict.passed ? "passed" : "failed" };
  return { ...withVerdict(state, verdict), checks };
}

/** The retry step passes it on to the park step, because a person must decide. */
function withParked(state: JobState, { reason, pullRequest }: Parked): JobState {
  const place = pullRequest === undefined ? {} : { prNumber: pullRequest.number, prUrl: pullRequest.url };
  return { ...withVerdict(state, { passed: false, reason, isFinal: true }), ...place };
}

function prNumberOf(state: JobState): number {
  if (state.prNumber === null) {
    throw new Error(`Job ${state.job.id} has no pull request yet.`);
  }
  return state.prNumber;
}

/** Allows one more try, or gives up. The new attempt number is checkpointed before the fix starts. */
function decideRetry(state: JobState): JobState {
  const canRetry = !state.isFinal && state.attempt < MAX_ATTEMPTS;
  return { ...state, canRetry, attempt: canRetry ? state.attempt + 1 : state.attempt };
}

export function createSteps(ports: Ports): Record<StepName, Step> {
  const { pullRequests, summaries } = ports;

  const park: Step = async (state) => {
    const parkReason = state.feedback;
    const parked: JobState = { ...state, outcome: "parked", parkReason };
    if (state.commit === "") {
      return parked;
    }
    const change = changeOf(state);
    const summary = await summaries.write(change, `Waits for a person: ${parkReason}`);
    // A second fix that was rejected before its push is not what the pull request holds.
    if (state.prNumber !== null && state.resetTo === state.commit) {
      await pullRequests.describe(change, state.prNumber, summary);
    }
    return { ...parked, summary };
  };

  return {
    claim: async (state) => {
      await ports.queue.claim(state.job);
      return state;
    },
    worktree: async (state) => {
      const { path, baseCommit } = await ports.worktrees.prepare(state.job);
      return { ...state, worktreePath: path, baseCommit, resetTo: baseCommit };
    },
    fix: async (state) => {
      const { job, attempt, worktreePath, resetTo, feedback } = state;
      const result = await ports.fixer.fix({ job, attempt, worktreePath, resetTo, feedback });
      return result.status === "committed"
        ? { ...withVerdict(state, { passed: true }), commit: result.commit, checks: {} }
        : withVerdict(state, { passed: false, reason: result.reason });
    },
    tests: async (state) => withCheck(state, "tests", await ports.tests.run(changeOf(state))),
    skeptic: async (state) => withCheck(state, "skeptic", await ports.skeptic.review(changeOf(state))),
    push: async (state) => {
      const change = changeOf(state);
      const previousCommit = state.prNumber === null ? null : state.resetTo;
      const result = await pullRequests.publish(change, previousCommit, await summaries.write(change));
      if (result.status === "parked") {
        return withParked(state, result);
      }
      const { number, url } = result.pullRequest;
      return { ...withVerdict(state, { passed: true }), prNumber: number, prUrl: url, resetTo: state.commit };
    },
    babysit: async (state) => {
      const number = prNumberOf(state);
      const { checks, ...verdict } = await pullRequests.waitForChecks(changeOf(state), number);
      const checked = { ...withVerdict(state, verdict), checks: { ...state.checks, ...checks } };
      const change = changeOf(checked);
      await pullRequests.describe(change, number, await summaries.write(change));
      return checked;
    },
    retry: async (state) => decideRetry(state),
    merge: async (state) => {
      const change = changeOf(state);
      const result = await pullRequests.merge(change, prNumberOf(state));
      if (result.status === "parked") {
        return withParked(state, result);
      }
      const { mergeCommit, undo } = result;
      const summary = await summaries.write(change, `Merged as ${mergeCommit}. ${undo}`);
      return { ...withVerdict(state, { passed: true }), outcome: "merged", mergeCommit, undo, summary };
    },
    park,
    // The step log records this step's outcome; see step-log.ts.
    log: async (state) => state,
  };
}
