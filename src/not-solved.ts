/*
 * What the reports and the approve command say about work that the crew could not solve, and what became since then of
 * everything that a report names. The sentences are for someone who does not program.
 */
import { findCause, isUnsolved } from "./cause.ts";
import type { JobState } from "./job.ts";
import type { Marks, ProblemMark } from "./marks.ts";
import type { ReportFacts } from "./report-facts.ts";
import type { Questions } from "./sentences.ts";
import { nameJob, shownName, USES_OLDER } from "./simple-words.ts";
import { spokenDay, spokenTime } from "./local-time.ts";
import { RULES, type Again, type Solution } from "./solution.ts";
import { whyParked } from "./went-wrong.ts";

export const NOT_SOLVED = "Not solved, and what could help";
export const APPROVE_COMMAND = "node dist/main.js approve settings.json";
export const APPROVE_HINT = "Use the name of your own settings file. It asks you about each solution, and nothing is applied without your yes.";
export const ALREADY_SOLVED = "Already solved, nothing to do.";
const NO_SOLUTION = "No safe solution is known. A person has to do this by hand.";
const NOT_CHECKED = "Not checked again.";
const YOU_MERGE = "You merge it yourself, so nothing reaches your project without you.";
const NO_CHANGE = "Then there is again no change to merge, and the try has used some of the AI usage.";

/** The question about a change that a person undid. */
export const askAgain = ({ at }: Pick<Again, "at">, isSure = true): string => (isSure
  ? `You undid this change on ${spokenDay(at)}. Do you want to apply it again?`
  : `This change may have been undone on ${spokenDay(at)}. Do you want to apply it again?`);

/** What a solution does, and what could go wrong with it. */
export function tellSolution(solution: Solution): { suggestion: string; risk: string } {
  if (solution.kind === "rule") {
    return {
      suggestion: `Try the same work again with one clear rule: ${RULES[solution.rule].simple}.`,
      risk: `The work may not be possible with this rule. ${NO_CHANGE}`,
    };
  }
  if (solution.kind === "time") {
    return {
      suggestion: `Try the same work again and allow the tests more time: up to ${Math.round(solution.seconds / 60)} minutes for one run.`,
      risk: `The tests may still take too long. ${NO_CHANGE}`,
    };
  }
  if (solution.kind === "again") {
    return { suggestion: askAgain(solution), risk: `What made you undo it may happen again. ${YOU_MERGE}` };
  }
  const [one, other] = solution.packages.map(({ name, from, to }) => ({ name: shownName(name), from: shownName(from), to: shownName(to) })) as [Record<"name" | "from" | "to", string>, Record<"name" | "from" | "to", string>];
  const major = solution.packages.filter(({ level }) => level === "major").map(({ name }) => shownName(name));
  const size = major.length === 1
    ? `The update of ${major[0]} is a major update, which may change how the package works.`
    : "Both are major updates, which may change how the packages work.";
  return {
    suggestion: `Update both packages in one change: ${one.name} from ${one.from} to ${one.to} and ${other.name} from ${other.from} to ${other.to}.`,
    risk: `${major.length === 0 ? "Neither of them is a major update." : size} Other parts of your project may need changes too. ${YOU_MERGE}`,
  };
}

/** Why the work failed, about the failure that a solution would be for. `installed` is the lockfile's version of the package that npm asked for. */
export function tellProblem(state: JobState, installed?: string): string {
  const text = whyParked({ ...state, parkReason: findCause(state, 1).reason });
  return installed === undefined ? text : text.replace(USES_OLDER, () => `your project uses ${shownName(installed)}`);
}

export const UNDONE = "Changes that you undid";

export interface ToldQuestion {
  key: string;
  title: string;
  question: string;
  what: string;
  link: string;
  note: string;
}

/** The undone changes that wait for an answer or were asked for again. */
export const tellUndone = (marks: Marks | undefined): ToldQuestion[] => (marks?.undone ?? []).map((one) => ({
  key: one.key, title: one.title, question: askAgain(one, one.isSure), what: `What it changes: ${one.what}`, link: one.link,
  note: one.advice === "approved" ? "You said yes. It is made in the next shift, and you merge it yourself." : "To answer, run the approve command. Without a clear yes it is not made again.",
}));

export interface NotSolved {
  jobId: string;
  title: string;
  problem: string;
  suggestion?: string;
  risk?: string;
  /** What to do, or that there is nothing to do. */
  note: string;
  canApprove: boolean;
}

const FIXED_NOTES: Partial<Record<ProblemMark["is"], string>> = {
  solved: ALREADY_SOLVED,
  working: "NightShift is working on this again.",
  closed: "A person closed the pull request for this work, so NightShift does not do it again.",
  newer: "There is a newer version of this package now, which is work of its own.",
};

const ADVICE_NOTES: Record<ProblemMark["advice"], string> = {
  choose: "To apply it, run the approve command.",
  approved: "You approved this solution. It is used in the next shift.",
  refused: "You said no to this solution, so it is not used.",
  none: NO_SOLUTION,
  retry: "The project has changed since then, so NightShift tries this work again by itself.",
  "not known": "It could not be checked whether there is a safe solution.",
};

/** What a mark says about a problem, with the solution only if it still matters. */
function readMark(mark: ProblemMark): Pick<NotSolved, "suggestion" | "risk" | "note" | "canApprove"> {
  const old = mark.isOld === true || mark.is === "not known" ? ` ${NOT_CHECKED}` : "";
  const fixed = mark.is === "pull" ? `Pull request ${mark.pull ?? "of NightShift"} solves it once you merge it.` : FIXED_NOTES[mark.is];
  if (fixed !== undefined) {
    return { note: `${fixed}${old}`, canApprove: false };
  }
  const failed = mark.hasFailed === true ? "The solution that you approved did not work, so it is not offered again. " : "";
  return {
    ...(mark.solution === undefined || !["choose", "approved", "refused"].includes(mark.advice) ? {} : tellSolution(mark.solution)),
    note: `${failed}${ADVICE_NOTES[mark.advice]}${old}`, canApprove: mark.advice === "choose",
  };
}

/** Without a check, code only knows whether the fixed list has anything for this cause. */
const withoutMark = (state: JobState, wasChecked: boolean): Pick<NotSolved, "note" | "canApprove"> => ({
  note: `${findCause(state, 1).suggestion === undefined ? NO_SOLUTION : "It has not been checked yet whether there is a safe solution."}${wasChecked ? ` ${NOT_CHECKED}` : ""}`,
  canApprove: false,
});

/** Every job of a shift that ended without a pull request because the crew could not solve it. */
export const findNotSolved = ({ parked }: Pick<ReportFacts, "parked">, marks: Marks | undefined): NotSolved[] =>
  parked.map(({ state }) => state).filter(isUnsolved).map((state) => {
    const { id } = state.job;
    const mark = marks?.problems[id];
    return { jobId: id, title: nameJob(state.job), problem: tellProblem(state, mark?.installed), ...(mark === undefined ? withoutMark(state, marks !== undefined) : readMark(mark)) };
  });

/** What waits for an answer in the approve command. Only the newest report asks about undone changes. */
export const questionsIn = (facts: Pick<ReportFacts, "parked">, marks: Marks | undefined, isNewest = true): Questions => ({
  solutions: new Set(findNotSolved(facts, marks).filter(({ canApprove }) => canApprove).map(({ jobId }) => jobId)),
  undone: isNewest ? (marks?.undone ?? []).filter(({ advice }) => advice === "choose").length : 0,
});

export const isSolvedNow = (marks: Marks | undefined, jobId: string | undefined): boolean => jobId !== undefined && marks?.problems[jobId]?.is === "solved";

/** What became of a pull request since the report, or undefined if it is still open. `by` replaced it. */
export function tellPull(marks: Marks | undefined, number: number): { isDone: boolean; text: string; by?: number } | undefined {
  if (marks === undefined) {
    return undefined;
  }
  const mark = marks.pulls[number];
  const old = mark === undefined || mark.isOld === true ? ` ${NOT_CHECKED}` : "";
  switch (mark?.is) {
    case "merged":
      return { isDone: true, text: `${mark.undone === undefined ? "Already merged, nothing to do." : `Merged, and undone on ${spokenTime(mark.undone)}.`}${old}` };
    case "closed":
      return { isDone: true, text: `Closed, nothing to do.${old}` };
    case "replaced":
      return { isDone: true, text: `Replaced by pull request ${mark.by ?? "of NightShift"}.${old}`, ...(mark.by === undefined ? {} : { by: mark.by }) };
    default:
      return old === "" ? undefined : { isDone: false, text: NOT_CHECKED };
  }
}

const isDone = (marks: Marks | undefined, number: number): boolean => tellPull(marks, number)?.isDone === true;

/** The facts without what is solved since then, for the steps alone. The headline and the numbers keep telling what happened that night. */
export function stillToDo(facts: ReportFacts, marks: Marks | undefined): ReportFacts {
  const isLeft = facts.open.map(({ number }) => !isDone(marks, number));
  return {
    ...facts,
    open: facts.open.filter((_, index) => isLeft[index]),
    // It has one entry for each pull request that is not to be closed, in the same order.
    mergeOrder: facts.mergeOrder.filter((_, index) => isLeft[index]),
    parked: facts.parked.filter(({ state }) => !isSolvedNow(marks, state.job.id)),
  };
}

/** "3 of the 5 things in this report are solved since then.", or undefined if none is. */
export function countSolved(facts: ReportFacts, marks: Marks | undefined): string | undefined {
  const problems = findNotSolved(facts, marks);
  const total = facts.open.length + problems.length;
  const done = facts.open.filter(({ number }) => isDone(marks, number)).length + problems.filter(({ jobId }) => isSolvedNow(marks, jobId)).length;
  if (done === 0) {
    return undefined;
  }
  return total === 1 ? "The one thing in this report is solved since then." : `${done} of the ${total} things in this report ${done === 1 ? "is" : "are"} solved since then.`;
}
