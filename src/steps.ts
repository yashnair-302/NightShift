import { MAX_ATTEMPTS, PERSON_DECIDES, type FirstFailure, type JobState, type StepName } from "./job.ts";
import type { Change, Parked, Ports, Verdict } from "./ports.ts";

export type Step = (state: JobState) => Promise<JobState>;

function changeOf({ job, worktreePath, baseCommit, commit, checks, newIssues = null, firstFailure = null, reviews = [] }: JobState): Change {
  return { job, worktreePath, baseCommit, commit, checks, newIssues, firstFailure, reviews };
}

function withVerdict(state: JobState, verdict: Verdict): JobState {
  return verdict.passed
    ? { ...state, passed: true, feedback: null, isFinal: false }
    : { ...state, passed: false, feedback: verdict.reason, isFinal: verdict.isFinal ?? false };
}

function withCheck(state: JobState, name: "tests" | "skeptic", verdict: Verdict): JobState {
  const checks = { ...state.checks, [name]: verdict.passed ? "passed" : verdict.inWords ?? "failed" };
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

/** The babysitter only reads failures of these checks, not those of Tirion itself or the skeptic. */
function hasFailedCheck({ checks: { tests, gate, others } }: JobState): boolean {
  return [tests, gate, others].includes("failed");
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

  /**
   * Allows one more try, or gives up. The brief and the new attempt number are checkpointed together, so a restart
   * during the brief still gives only one more try.
   */
  const retry: Step = async (state) => {
    if (state.isFinal || state.attempt >= MAX_ATTEMPTS) {
      return { ...state, canRetry: false };
    }
    // npm made the change, so there is nobody to give a second try to; a person decides.
    if (state.job.package?.kind === "lockfile") {
      const parkReason = `${state.feedback ?? ""}\nnpm made this change, not Tirion, so there is no second try.`.trim();
      return { ...withVerdict(state, { passed: false, reason: parkReason, isFinal: true }), canRetry: false };
    }
    const { attempt, commit } = state;
    const reason = state.feedback ?? "";
    const brief = hasFailedCheck(state)
      ? await ports.babysitter.brief({ change: changeOf(state), reason, attempt })
      : null;
    const firstFailure: FirstFailure = { reason, commit, brief, secondTry: null };
    if (brief?.needsPerson) {
      const parkReason = `${PERSON_DECIDES}${brief.cause}`;
      return { ...withVerdict(state, { passed: false, reason: parkReason, isFinal: true }), canRetry: false, firstFailure };
    }
    return { ...state, canRetry: true, attempt: attempt + 1, firstFailure };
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
      const { job, attempt, worktreePath, baseCommit, resetTo, feedback, firstFailure } = state;
      const brief = firstFailure?.brief ?? null;
      const result = await ports.fixer.fix({ job, attempt, worktreePath, resetTo, feedback, brief });
      const isCommitted = result.status === "committed";
      const next: JobState = isCommitted
        ? { ...withVerdict(state, { passed: true }), commit: result.commit, checks: {}, newIssues: null }
        : withVerdict(state, { passed: false, reason: result.reason });
      if (!firstFailure) {
        return next;
      }
      const secondTry = isCommitted
        ? await summaries.compare(firstFailure.commit || baseCommit, result.commit)
        : `Nothing, because it was rejected: ${result.reason}`;
      return { ...next, firstFailure: { ...firstFailure, secondTry } };
    },
    tests: async (state) => withCheck(state, "tests", await ports.tests.run(changeOf(state), state.attempt)),
    skeptic: async (state) => {
      const { review, ...verdict } = await ports.skeptic.review(changeOf(state), state.attempt);
      const earlier = (state.reviews ?? []).filter(({ attempt }) => attempt !== state.attempt);
      return { ...withCheck(state, "skeptic", verdict), reviews: review === undefined ? earlier : [...earlier, review] };
    },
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
      const { checks, newIssues = null, ...verdict } = await pullRequests.waitForChecks(changeOf(state), number);
      const checked = { ...withVerdict(state, verdict), checks: { ...state.checks, ...checks }, newIssues };
      const change = changeOf(checked);
      await pullRequests.describe(change, number, await summaries.write(change));
      return checked;
    },
    retry,
    merge: async (state) => {
      const change = changeOf(state);
      const result = await pullRequests.merge(change, prNumberOf(state));
      if (result.status === "parked") {
        return withParked(state, result);
      }
      const { mergeCommit, undo, wasMerged } = result;
      const summary = await summaries.write(change, `Merged as ${mergeCommit}. ${undo}`);
      return { ...withVerdict(state, { passed: true }), outcome: "merged", mergeCommit, undo, summary, ...(wasMerged === true ? { mergedBy: "not sure" } : {}) };
    },
    park,
    // The step log records this step's outcome; see step-log.ts.
    log: async (state) => state,
  };
}
