import { isApproved, type Approved } from "./solution.ts";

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

/** npm audit's levels, the most severe first. */
export const SEVERITIES = ["critical", "high", "moderate", "low", "info"] as const;
export type Severity = (typeof SEVERITIES)[number];

export type UpdateLevel = "patch" | "minor" | "major";

/** A known vulnerability that an update fixes. */
export type Vulnerability = { severity: Severity; advisories: string[] };

/** Facts that code found about one package update. Tirion changes package.json; code makes the lockfile. */
export type PackageUpdate = {
  kind: "update";
  name: string;
  /** The installed version and the one to update to. */
  from: string;
  to: string;
  /** What package.json asks for now, such as "^1.2.0". */
  range: string;
  level: UpdateLevel;
  vulnerability: Vulnerability | null;
  /** When the new version was published, or null if npm did not say. */
  releasedAt: string | null;
  /** Which recipe looks after the package, and where. Absent for npm. Then a tool changes the package files, and Tirion only the code. */
  place?: PackagePlace;
};

/** The recipe by its name in the settings, what a reader calls its tool, and the folder of the package files; "" is the top one. */
export type PackagePlace = { recipe: string; tool: string; folder: string };

/** Updates only the lockfile, with npm and without Tirion, for vulnerable packages that are not direct. */
export type LockfileUpdate = { kind: "lockfile"; packages: { name: string; severity: Severity }[] };

/** Small updates that share one job and one pull request. */
export type GroupUpdate = { kind: "group"; packages: PackageUpdate[] };

export type PackageChange = PackageUpdate | LockfileUpdate | GroupUpdate;

/** An earlier job of the crew whose pull request conflicts with the base branch or is outdated, so that another job does its work again. */
export type ReplacedPull = {
  jobId: string;
  number: number;
  url: string;
  /** The base commit that the rebuild was planned for. */
  baseCommit: string;
  /** Absent if it conflicts with the base branch. */
  because?: "newer version";
};

/** An earlier job for the same work that is over without an open pull request, so that another job does it again. */
export type RepeatedJob = {
  jobId: string;
  /** The base commit that the new job was planned for. */
  baseCommit: string;
};

/** What an earlier job for the same work learned from its second try. Only a hint for the fixer: it may be outdated. */
export type EarlierTry = {
  jobId: string;
  /** What failed first, shortened. */
  reason: string;
  /** What the second try changed, shortened. */
  secondTry: string;
};

export type UndoneBefore = { at: string; version: string };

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
  /** SonarQube's type of the issues, such as BUG or CODE_SMELL. */
  sonarType?: string;
  /** True for an issue that the debt scout's agent thought risky, so a person must merge it. */
  risky?: boolean;
  /** Only a job with this may change the root package.json and package-lock.json. */
  package?: PackageChange;
  /** The pull request that this job's own one replaces. Only code sets it, and most jobs have none. */
  replaces?: ReplacedPull;
  /** The earlier job whose work this one does again. Only code sets it, and never next to `replaces`. */
  repeats?: RepeatedJob;
  /** Only code sets it, for a job that does earlier work again. */
  earlierTry?: EarlierTry;
  /** The solution that a person approved for this work. Only code sets it, and such a job is never merged without a person. */
  approved?: Approved;
  /** An earlier version of the same update that a person undid. Only code sets it, and only a report and the pull request tell it. */
  undone?: UndoneBefore;
};

/** What became of each check of the latest commit, in words. A check that did not run yet is absent. */
export type CheckResults = { tests?: string; skeptic?: string; gate?: string; others?: string };

export type FoundIssue = JobIssue & { rule: string; file: string | null };

/** What a pull request adds. Only the first issues are kept, so that a checkpoint stays small. */
export type NewIssues = { total: number; issues: FoundIssue[] };

/** What the babysitter, an AI model, makes of a failed check. It is advice and never a fact. */
export type Brief = { cause: string; advice: string; needsPerson: boolean };

/** How the park reason starts when no change to the code can settle a job. The babysitter's words follow. */
export const PERSON_DECIDES = "the babysitter, an AI model, says that a person must decide: ";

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

export type ReviewVerdict = "approve" | "person" | "reject";

/** What the Skeptic, an AI model, says about one commit, and the facts that code found about it. */
export type Review = {
  attempt: number;
  commit: string;
  verdict: ReviewVerdict;
  reason: string;
  /** One sentence for someone who does not program. Only the pages show it. Absent if there is none that may be shown. */
  simple?: string;
  /** What to change after a rejection, else "". */
  advice: string;
  /** After any of these, only a person may merge, whatever the verdict. */
  facts: string[];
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
  /** At most one for each try. Absent in older checkpoints. */
  reviews?: Review[];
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
  /** Absent if the crew merged it. It was merged already when the crew came to that step, so its commit must tell by whom. */
  mergedBy?: "not sure";
  /** How to undo the merge. */
  undo: string | null;
};

/** Job ids become file names, so only characters that are safe on Windows are allowed. */
export function assertJobId(id: string): void {
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(id)) {
    throw new Error(`Invalid job id ${JSON.stringify(id)}: use 1 to 100 lowercase letters, digits and dashes.`);
  }
}

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";
const isSeverity = (value: unknown): value is Severity => SEVERITIES.includes(value as Severity);

function isVulnerability(value: unknown): boolean {
  const { severity, advisories } = (value ?? {}) as Record<string, unknown>;
  return isSeverity(severity) && Array.isArray(advisories) && advisories.every((advisory) => typeof advisory === "string");
}

function isPlace(value: unknown): value is PackagePlace {
  const { recipe, tool, folder } = (value ?? {}) as Record<string, unknown>;
  return isText(recipe) && isText(tool) && typeof folder === "string" && !folder.startsWith("/") && !folder.split(/[/\\]/).includes("..");
}

/** The same package of the same tool in the same folder has the same key, and an npm package has its name. */
export const packageKey = ({ name, place }: Pick<PackageUpdate, "name" | "place">): string =>
  (place === undefined ? name : JSON.stringify([place.recipe, place.folder, name]));

/** Whether a value read from a file is a package change that this code could have written. */
export function isPackageChange(value: unknown): value is PackageChange {
  const fields = (value ?? {}) as Record<string, unknown>;
  if (fields["kind"] === "lockfile") {
    const { packages } = fields;
    return Array.isArray(packages) && packages.length > 0 && packages.every((entry) => {
      const { name, severity } = (entry ?? {}) as Record<string, unknown>;
      return isText(name) && isSeverity(severity);
    });
  }
  if (fields["kind"] === "group") {
    const { packages } = fields;
    return Array.isArray(packages) && packages.length > 0 && packages.every((one) => isPackageChange(one) && one.kind === "update");
  }
  const { kind, name, from, to, range, level, vulnerability, releasedAt, place } = fields;
  return kind === "update" && [name, from, to, range].every(isText) && ["patch", "minor", "major"].includes(level as string)
    && (vulnerability === null || isVulnerability(vulnerability)) && (releasedAt === null || isText(releasedAt))
    && (place === undefined || isPlace(place));
}

/** The direct packages that a job updates: none, one, or those of a group. */
export function updatesOf({ package: change }: Pick<Job, "package">): PackageUpdate[] {
  if (change === undefined || change.kind === "lockfile") {
    return [];
  }
  return change.kind === "group" ? change.packages : [change];
}

/** Small updates that share a job. The two packages of an approved solution belong together, so they are never split up. */
export const isGroup = ({ package: change, approved }: Pick<Job, "package" | "approved">): boolean => change?.kind === "group" && approved === undefined;

/** An approved job that updates two packages which need each other. */
export const isPair = ({ package: change, approved }: Pick<Job, "package" | "approved">): boolean => change?.kind === "group" && approved !== undefined;

export function isReplacedPull(value: unknown): value is ReplacedPull {
  const { jobId, number, url, baseCommit, because } = (value ?? {}) as Record<string, unknown>;
  return [jobId, url, baseCommit].every(isText) && Number.isSafeInteger(number) && (because === undefined || because === "newer version");
}

export function isEarlierTry(value: unknown): value is EarlierTry {
  const { jobId, reason, secondTry } = (value ?? {}) as Record<string, unknown>;
  return isText(jobId) && typeof reason === "string" && typeof secondTry === "string";
}

export function isRepeatedJob(value: unknown): value is RepeatedJob {
  const { jobId, baseCommit } = (value ?? {}) as Record<string, unknown>;
  return isText(jobId) && isText(baseCommit);
}

/** Whether the approval in a job is one that this code could have written. Such a job never merges by itself. */
export const hasFineApproval = ({ approved, mayMergeAlone }: { approved?: unknown; mayMergeAlone?: unknown }): boolean =>
  approved === undefined || (isApproved(approved) && mayMergeAlone !== true);

/** Only the known fields that have a value. */
export function cleanJob({ id, title, instructions, ...rest }: Job): Job {
  const { mayMergeAlone, file, rule, issues, sonarType, risky, package: change, replaces, repeats, earlierTry, approved, undone } = rest;
  const optional = Object.entries({ mayMergeAlone, file, rule, issues, sonarType, risky, package: change, replaces, repeats, earlierTry, approved, undone })
    .filter(([, value]) => value !== undefined);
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
    reviews: [],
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
