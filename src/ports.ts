import type { Brief, CheckResults, FirstFailure, Job, NewIssues, Review } from "./job.ts";

/*
 * Everything the workflow does outside its own process. A step that was running when the process died runs
 * again, so every method here must be safe to repeat with the same arguments.
 */

/**
 * `isFinal` marks a failure that no change to the code can put right, so there is no second try. `inWords` says what
 * became of the check if that is not simply "failed".
 */
export type Verdict = { passed: true } | { passed: false; reason: string; isFinal?: boolean; inWords?: string };

export interface JobQueue {
  claim(job: Job): Promise<void>;
}

export interface Worktrees {
  prepare(job: Job): Promise<{ path: string; baseCommit: string }>;
}

export interface FixRequest {
  job: Job;
  attempt: number;
  worktreePath: string;
  /** Reset the worktree to this commit before changing anything. */
  resetTo: string;
  /** Why the previous attempt was rejected; null on the first attempt. */
  feedback: string | null;
  /** The babysitter's advice about that. */
  brief?: Brief | null;
}

/** A rejected fix uses up the attempt. A problem that should not is waited out, or thrown. */
export type FixResult = { status: "committed"; commit: string } | { status: "rejected"; reason: string };

export interface Fixer {
  fix(request: FixRequest): Promise<FixResult>;
}

/** Everything the job changed: from `baseCommit` to `commit`, so both tries if there were two. */
export interface Change {
  job: Job;
  worktreePath: string;
  baseCommit: string;
  commit: string;
  checks: CheckResults;
  newIssues?: NewIssues | null;
  firstFailure?: FirstFailure | null;
  /** The Skeptic's reviews of both tries. */
  reviews?: Review[];
}

export interface TestRunner {
  /** The attempt is only for the log. */
  run(change: Change, attempt: number): Promise<Verdict>;
}

/** Without a review, a rule in code rejected the change and the agent was not asked. */
export type ReviewResult = Verdict & { review?: Review };

export interface Skeptic {
  review(change: Change, attempt: number): Promise<ReviewResult>;
}

/** Writes what a change does and what checked it. `note` is a last line, such as why a person must decide. */
export interface Summaries {
  write(change: Change, note?: string): Promise<string>;
  /** Says in a few lines what differs between two commits. */
  compare(from: string, to: string): Promise<string>;
}

export interface BriefRequest {
  change: Change;
  /** Why code rejected the change. */
  reason: string;
  attempt: number;
}

export interface Babysitter {
  /** Reads why a check failed. Null means that there is no usable advice, which must not stop the job. */
  brief(request: BriefRequest): Promise<Brief | null>;
}

export interface PullRequestPlace {
  number: number;
  url: string;
}

/** A person must decide: the reason, and the PR if there is one. */
export interface Parked {
  status: "parked";
  reason: string;
  pullRequest?: PullRequestPlace;
}

export type PublishResult = { status: "published"; pullRequest: PullRequestPlace } | Parked;
/** `wasMerged`: someone had merged it already, perhaps the crew itself right before a crash. */
export type MergeResult = { status: "merged"; mergeCommit: string; undo: string; wasMerged?: true } | Parked;
export type ChecksResult = Verdict & { checks: CheckResults; newIssues?: NewIssues };

export interface PullRequests {
  /**
   * Pushes the job's branch and opens its PR, or reuses the one that exists. `previousCommit` is what we pushed
   * before, or null.
   */
  publish(change: Change, previousCommit: string | null, summary: string): Promise<PublishResult>;
  /** Waits for the checks on exactly this commit. */
  waitForChecks(change: Change, prNumber: number): Promise<ChecksResult>;
  /** Puts a new summary in the PR, if it is open and still holds this commit. */
  describe(change: Change, prNumber: number, summary: string): Promise<void>;
  /** Merges the PR if the crew may, and does nothing if it is already merged. */
  merge(change: Change, prNumber: number): Promise<MergeResult>;
}

export interface Ports {
  queue: JobQueue;
  worktrees: Worktrees;
  fixer: Fixer;
  tests: TestRunner;
  skeptic: Skeptic;
  pullRequests: PullRequests;
  summaries: Summaries;
  babysitter: Babysitter;
}
