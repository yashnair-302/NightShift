import path from "node:path";
import { readText, writeFileAtomic } from "./atomic-file.ts";
import { isSolution, type Solution } from "./solution.ts";
import { isCommitId } from "./undone.ts";

/** What became of a pull request since a report was written. */
export interface PullMark {
  is: "open" | "merged" | "closed" | "replaced";
  /** The pull request that replaced it. */
  by?: number;
  /** The newest check could not look at it, so this is from an earlier one. */
  isOld?: true;
  /** The commit that a merge made on the base branch. */
  commit?: string;
  /** When a person undid the merge. */
  undone?: string;
  /** Later merges that changed the same files, in words. */
  later?: string[];
}

/** A change that a person undid and that could be made again. NightShift asks about it and never does it by itself. */
export interface UndoneQuestion {
  /** The key of the answer. */
  key: string;
  title: string;
  /** What the change does. */
  what: string;
  /** The change on GitHub that was undone. */
  link: string;
  at: string;
  /** False if a commit only says that it undoes the change. */
  isSure: boolean;
  advice: "choose" | "approved";
}

/** What can be done about a problem. `retry`: the project changed so that the same work may fit now. */
export type Advice = "choose" | "approved" | "refused" | "none" | "retry" | "not known";

/** What is known now about a problem that the crew could not solve. */
export interface ProblemMark {
  /** `pull`: a newer pull request solves it. `closed`: a person closed that one. `newer`: a newer version of the package is other work. */
  is: "solved" | "there" | "not known" | "working" | "pull" | "closed" | "newer";
  pull?: number;
  advice: Advice;
  solution?: Solution;
  /** A solution that a person approved was tried and did not work. */
  hasFailed?: true;
  isOld?: true;
  /** The version in the lockfile of the other package that an update needs. */
  installed?: string;
}

/** The newest answers about everything that a report of any shift names. The saved facts of the shifts are never changed for them. */
export interface Marks {
  version: 1;
  /** The last check that reached GitHub, or null. */
  checkedAt: string | null;
  /** The last check at all. */
  triedAt: string;
  /** The base commit of the last check that reached GitHub. */
  base: string | null;
  /** By number. */
  pulls: Record<string, PullMark>;
  /** By the id of the job that failed. */
  problems: Record<string, ProblemMark>;
  /** Absent in older files. */
  undone?: UndoneQuestion[];
}

const PULL_STATES: unknown[] = ["open", "merged", "closed", "replaced"] satisfies PullMark["is"][];
const PROBLEM_STATES: unknown[] = ["solved", "there", "not known", "working", "pull", "closed", "newer"] satisfies ProblemMark["is"][];
const ADVICE: unknown[] = ["choose", "approved", "refused", "none", "retry", "not known"] satisfies Advice[];

const fileIn = (stateFolder: string): string => path.join(stateFolder, "marks.json");
const objectOf = (value: unknown): Record<string, unknown> | undefined =>
  (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);
const isNumberOrNone = (value: unknown): boolean => value === undefined || Number.isSafeInteger(value);
const isDateOrNull = (value: unknown): boolean => value === null || (typeof value === "string" && !Number.isNaN(Date.parse(value)));

const isPullMark = (value: unknown): boolean => {
  const mark = objectOf(value);
  const later = mark?.["later"];
  return mark !== undefined && PULL_STATES.includes(mark["is"]) && isNumberOrNone(mark["by"]) && (mark["commit"] === undefined || isCommitId(mark["commit"]))
    && (mark["undone"] === undefined || isDateOrNull(mark["undone"])) && (later === undefined || (Array.isArray(later) && later.every((one) => typeof one === "string")));
};
const isQuestion = (value: unknown): boolean => {
  const { key, title, what, link, at, isSure, advice } = objectOf(value) ?? {};
  return [key, title, what, link, at].every((one) => typeof one === "string") && isDateOrNull(at) && typeof isSure === "boolean" && (advice === "choose" || advice === "approved");
};
const isProblemMark = (value: unknown): boolean => {
  const mark = objectOf(value);
  return mark !== undefined && PROBLEM_STATES.includes(mark["is"]) && ADVICE.includes(mark["advice"]) && isNumberOrNone(mark["pull"])
    && (mark["solution"] === undefined || isSolution(mark["solution"])) && (mark["installed"] === undefined || typeof mark["installed"] === "string");
};

function isMarks(value: unknown): value is Marks {
  const { version, checkedAt, triedAt, base, pulls, problems, undone } = objectOf(value) ?? {};
  const [allPulls, allProblems] = [objectOf(pulls), objectOf(problems)];
  return version === 1 && isDateOrNull(checkedAt) && triedAt !== null && isDateOrNull(triedAt) && (base === null || typeof base === "string")
    && allPulls !== undefined && Object.values(allPulls).every(isPullMark)
    && allProblems !== undefined && Object.values(allProblems).every(isProblemMark)
    && (undone === undefined || (Array.isArray(undone) && undone.every(isQuestion)));
}

/** Undefined if there was no check yet, or if the file cannot be read. The next check writes it anew. */
export async function readMarks(stateFolder: string): Promise<Marks | undefined> {
  const text = await readText(fileIn(stateFolder));
  try {
    const value: unknown = JSON.parse(text ?? "null");
    return isMarks(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export const saveMarks = (stateFolder: string, marks: Marks): Promise<void> => writeFileAtomic(fileIn(stateFolder), `${JSON.stringify(marks, null, 2)}\n`);
