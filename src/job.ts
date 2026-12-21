/** The first try plus one retry. */
export const MAX_ATTEMPTS = 2;

export type StepName =
  | "claim"
  | "worktree"
  | "fix"
  | "tests"
  | "skeptic"
  | "push"
  | "babysit"
  | "retry"
  | "merge"
  | "park"
  | "log";

export type JobIssue = { line: number | null; message: string };

export type Job = {
  id: string;
  title: string;
  /** The full task text for the fixer. */
  instructions: string;
  /** Only true lets the crew merge it. Absent means that a person must, whatever the checks say. */
  mayMergeAlone?: boolean;
  /** What the job fixes, for the pull request. Absent in most jobs written by hand. */
  file?: string;
  rule?: string;
  issues?: JobIssue[];
};

/** What became of each check of the latest commit, in words. A check that did not run yet is absent. */
export type CheckResults = { tests?: string; skeptic?: string; gate?: string; others?: string };

export type FoundIssue = JobIssue & { rule: string; file: string | null };

/** What a pull request adds. Only the first issues are kept, so that a checkpoint stays small. */
export type NewIssues = { total: number; issues: FoundIssue[] };

/** What the babysitter, an AI model, makes of a failed check. It is advice and never a fact. */
export type Brief = { cause: string; advice: string; needsPerson: boolean };

export type FirstFailure = {
  /** The full reason from code. */
  reason: string;
  /** The rejected commit, or "" if there was none. */
  commit: string;
  /** Null if the babysitter was not asked or gave no usable answer. */
  brief: Brief | null;
  /** In words, and null if there was no second try. */
  secondTry: string | null;
};

export type Outcome = "merged" | "parked";

/** Everything a step may need from earlier steps. It is saved in the checkpoint, so it must stay plain JSON. */
export type JobState = {
  job: Job;
  attempt: number;
  worktreePath: string;
  /** The commit of the base branch that the job started from. */
  baseCommit: string;
  /** The commit the worktree is reset to before a fix: the base at first, then the last pushed commit. */
  resetTo: string;
  /** The commit the latest fix produced. */
  commit: string;
  checks: CheckResults;
  /** What the latest commit adds although the gate passed. Absent in older checkpoints. */
  newIssues?: NewIssues | null;
  /** Why the first try was rejected. Absent in older checkpoints. */
  firstFailure?: FirstFailure | null;
  prNumber: number | null;
  prUrl: string | null;
  /** Whether the latest fix, check, push or merge went well. */
  passed: boolean;
  /** Why it did not. */
  feedback: string | null;
  /** Whether that is something no second try can put right. */
  isFinal: boolean;
  canRetry: boolean;
  outcome: Outcome | null;
  parkReason: string | null;
  /** The latest fix, written by code for a person to verify. Null if no fix was ever finished. */
  summary: string | null;
  mergeCommit: string | null;
  /** How to undo the merge. */
  undo: string | null;
};

/** Job ids become file names, so only characters that are safe on Windows are allowed. */
export function assertJobId(id: string): void {
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(id)) {
    throw new Error(`Invalid job id ${JSON.stringify(id)}: use 1 to 100 lowercase letters, digits and dashes.`);
  }
}

/** Only the known fields that have a value. */
export function cleanJob({ id, title, instructions, ...rest }: Job): Job {
  const { mayMergeAlone, file, rule, issues } = rest;
  const optional = Object.entries({ mayMergeAlone, file, rule, issues }).filter(([, value]) => value !== undefined);
  return { id, title, instructions, ...Object.fromEntries(optional) };
}

export function initialState(job: Job): JobState {
  return {
    job: cleanJob(job),
    attempt: 1,
    worktreePath: "",
    baseCommit: "",
    resetTo: "",
    commit: "",
    checks: {},
    newIssues: null,
    firstFailure: null,
    prNumber: null,
    prUrl: null,
    passed: false,
    feedback: null,
    isFinal: false,
    canRetry: false,
    outcome: null,
    parkReason: null,
    summary: null,
    mergeCommit: null,
    undo: null,
  };
}
