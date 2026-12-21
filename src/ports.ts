import type { Job } from "./job.ts";

/*
 * Everything the workflow does outside its own process. A step that was running when the process died runs
 * again, so every method here must be safe to repeat with the same arguments.
 */

export type Verdict = { passed: true } | { passed: false; reason: string };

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
}

/** A rejected fix uses up the attempt. A problem that should not is waited out, or thrown. */
export type FixResult = { status: "committed"; commit: string } | { status: "rejected"; reason: string };

export interface Fixer {
  fix(request: FixRequest): Promise<FixResult>;
}

export interface Change {
  job: Job;
  worktreePath: string;
  commit: string;
}

export interface TestRunner {
  run(change: Change): Promise<Verdict>;
}

export interface Skeptic {
  review(change: Change): Promise<Verdict>;
}

export interface PullRequests {
  /** Pushes the job's branch and opens its PR, or reuses the one that exists. */
  publish(change: Change): Promise<{ number: number }>;
  /** Waits for the checks on exactly this commit. */
  waitForChecks(prNumber: number, commit: string): Promise<Verdict>;
  /** Merges the PR, or does nothing if it is already merged. */
  merge(prNumber: number, commit: string): Promise<void>;
}

export interface Ports {
  queue: JobQueue;
  worktrees: Worktrees;
  fixer: Fixer;
  tests: TestRunner;
  skeptic: Skeptic;
  pullRequests: PullRequests;
}
