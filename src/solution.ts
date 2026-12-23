import { createHash } from "node:crypto";
import type { UpdateLevel } from "./job.ts";
import { compareText } from "./text.ts";

/** The longest that an approved solution may let one test run take. */
export const LONGEST_TEST_SECONDS = 30 * 60;
const KEY_LENGTH = 24;

/**
 * The fixed sentences for a job whose change was refused: what the fixer is told, and the same for a reader who does not
 * program. No text from outside ever becomes one, and none of them loosens a check.
 */
export const RULES = {
  "checks stay on": {
    task: "Type checking, tests and checks must stay switched on: do not turn off, loosen or bypass any of them, also not in a configuration file.",
    simple: "type checking, tests and checks must stay switched on",
  },
  "tests stay strict": {
    task: "Every test must stay as strict as it is: do not delete, skip or loosen a test, and do not remove anything that it checks.",
    simple: "every test must stay as strict as it is",
  },
  "solve it": {
    task: "Solve the problem itself: do not add a comment or a setting that hides it from a check.",
    simple: "the problem must be solved and not hidden",
  },
  "only this work": {
    task: "Change only what the task needs, and leave every protected file and every setting of the quality check as it is.",
    simple: "protected files and the settings of the quality check must stay as they are",
  },
  "only these versions": {
    task: "In the package files, change only the versions that the task names, and nothing else.",
    simple: "only the versions that this work is about may change",
  },
  "follow the review": {
    task: "Solve the problem that the review below names, and keep every test and every check as strict as it is.",
    simple: "the problem that the AI reviewer found must be solved, with every check still switched on",
  },
} as const;

export type RuleName = keyof typeof RULES;

export type SolvingUpdate = {
  name: string;
  from: string;
  to: string;
  level: UpdateLevel;
};

/** The same change once more, although a person undid it. It belongs to exactly one undoing, so a second one asks anew. */
export type Again = {
  kind: "again";
  /** The commit that undid it, and when. */
  undo: string;
  at: string;
  /** The package it is about, if the undone change updated several. */
  package?: string;
};

/** What may help a job that the crew could not solve. Only code chooses one, from this list. */
export type Solution =
  | { kind: "together"; packages: SolvingUpdate[] }
  | { kind: "rule"; rule: RuleName }
  | { kind: "time"; seconds: number }
  | Again;

/** The solution that a person approved, in the job that uses it. */
export type Approved = {
  /** Of the job that failed and of this solution. */
  key: string;
  solution: Solution;
  /** What the Skeptic, an AI model, said about the refused change. Only data. */
  said?: { reason: string; advice: string };
};

export const isPackageName = (value: unknown): value is string => typeof value === "string" && /^(?:@[\w.~-]{1,60}\/)?[\w.~][\w.~-]{0,59}$/.test(value);
const isPlainVersion = (value: unknown): value is string => typeof value === "string" && /^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(value);

function isSolvingUpdate(value: unknown): value is SolvingUpdate {
  const { name, from, to, level } = (value ?? {}) as Record<string, unknown>;
  return isPackageName(name) && isPlainVersion(from) && isPlainVersion(to) && ["patch", "minor", "major"].includes(level as string);
}

/** Whether a value read from a file is a solution that this code could have chosen. */
export function isSolution(value: unknown): value is Solution {
  const { kind, packages, rule, seconds, undo, at, package: name } = (value ?? {}) as Record<string, unknown>;
  switch (kind) {
    case "together":
      return Array.isArray(packages) && packages.length === 2 && packages.every(isSolvingUpdate);
    case "rule":
      return typeof rule === "string" && Object.hasOwn(RULES, rule);
    case "time":
      return Number.isSafeInteger(seconds) && (seconds as number) >= 1 && (seconds as number) <= LONGEST_TEST_SECONDS;
    case "again":
      return typeof undo === "string" && /^[0-9a-f]{40}$/.test(undo) && typeof at === "string" && !Number.isNaN(Date.parse(at)) && (name === undefined || isPackageName(name));
    default:
      return false;
  }
}

export function isApproved(value: unknown): value is Approved {
  const { key, solution, said } = (value ?? {}) as Record<string, unknown>;
  const { reason, advice } = (said ?? {}) as Record<string, unknown>;
  return typeof key === "string" && isSolution(solution) && (said === undefined || (typeof reason === "string" && typeof advice === "string"));
}

/** What a person approves: the packages and versions, the sentence of the rule, or the time limit. */
function contentsOf(solution: Solution): unknown[] {
  switch (solution.kind) {
    case "together":
      return [solution.kind, ...solution.packages.toSorted((one, other) => compareText(one.name, other.name)).map(({ name, to }) => [name, to])];
    case "rule":
      return [solution.kind, RULES[solution.rule].task];
    case "again":
      return [solution.kind, solution.undo, solution.package ?? ""];
    default:
      return [solution.kind, solution.seconds];
  }
}

export const isSameSolution = (one: Solution, other: Solution): boolean => JSON.stringify(contentsOf(one)) === JSON.stringify(contentsOf(other));

/** The same job and the same solution always give the same key, and anything else gives another one. */
export const solutionKey = (jobId: string, solution: Solution): string =>
  createHash("sha256").update(JSON.stringify([jobId, contentsOf(solution)])).digest("hex").slice(0, KEY_LENGTH);
