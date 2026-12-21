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

export type Job = {
  id: string;
  title: string;
  /** The full task text for the fixer. */
  instructions: string;
  /** False if a person must merge it, whatever the checks say. Absent in a job written by hand. */
  mayMergeAlone?: boolean;
};

export type Outcome = "merged" | "parked";

/** Everything a step may need from earlier steps. It is saved in the checkpoint, so it must stay plain JSON. */
export type JobState = {
  job: Job;
  attempt: number;
  worktreePath: string;
  /** The commit the worktree is reset to before a fix: main at first, then the last pushed commit. */
  resetTo: string;
  /** The commit the latest fix produced. */
  commit: string;
  prNumber: number | null;
  /** Whether the latest fix or check (tests, skeptic or PR checks) passed. */
  passed: boolean;
  /** Why the latest fix or check was rejected. */
  feedback: string | null;
  canRetry: boolean;
  outcome: Outcome | null;
};

/** Job ids become file names, so only characters that are safe on Windows are allowed. */
export function assertJobId(id: string): void {
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(id)) {
    throw new Error(`Invalid job id ${JSON.stringify(id)}: use 1 to 100 lowercase letters, digits and dashes.`);
  }
}

export function initialState({ id, title, instructions, mayMergeAlone }: Job): JobState {
  return {
    job: { id, title, instructions, ...(mayMergeAlone === undefined ? {} : { mayMergeAlone }) },
    attempt: 1,
    worktreePath: "",
    resetTo: "",
    commit: "",
    prNumber: null,
    passed: false,
    feedback: null,
    canRetry: false,
    outcome: null,
  };
}
