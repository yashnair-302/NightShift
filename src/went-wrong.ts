import { isGroup } from "./job.ts";
import type { TroubleKind } from "./log-story.ts";
import { needsDecision, type FinishedJob, type ReportFacts } from "./report-facts.ts";
import { oneLine } from "./text.ts";

export interface Trouble {
  /** Null if no line of the log belongs to it. */
  time: string | null;
  what: string;
  /** What it means for the reader. */
  means: string;
  needsYou: boolean;
  /** What to do, or that there is nothing to do. */
  act: string;
}

type Meaning = Pick<Trouble, "means" | "needsYou" | "act">;

const nothing = (means: string, act = "You do not need to do anything."): Meaning => ({ means, needsYou: false, act });
const needsYou = (means: string, act: string): Meaning => ({ means, needsYou: true, act });

const MEANINGS: Record<TroubleKind, Meaning> = {
  crash: nothing("NightShift was not running for a while. It went on from its last saved step."),
  stopped: needsYou("The shift ended early, so the rest of its work was not done.", "Solve the problem that is named here, then start a shift again."),
  "cut short": nothing("The end time or the spending cap came while this was going on. It is no failure, and a later shift takes it up again."),
  timeout: nothing("Something took longer than its time limit, so it was stopped.", "Nothing to do now. If it happens often, raise the time limit in the settings."),
  fixer: nothing("This run of the AI model that changes the code gave no usable change."),
  scout: nothing("The search for work failed at that moment, so some work may not have been found."),
  job: nothing("This job stopped with an error, so its change was not finished then.", "Nothing to do now. NightShift tries it again when it finds the same work again."),
  damaged: needsYou("Nobody knows how far this job came, so it is held back and never started again by itself.", "Look at the file that is named here."),
  unfinished: nothing("This job was not finished when the log ended.", "Nothing to do. The next shift goes on with it first."),
  recheck: needsYou("The pull requests were not all checked again at the end, so what is said about them may be old.", "Look at a pull request's page on GitHub before you merge it."),
  report: needsYou("A report could not be written at that moment.", "Run the report command to write it again."),
  worktree: nothing(
    "An old job's worktree is still there. It only takes up space, and nothing in it was lost.",
    "Nothing you must do. Once you do not need its files, you can remove it with \"git worktree remove\".",
  ),
  "no review": nothing("The Skeptic, an AI model, gave no usable review at that moment.", "Nothing to do here. The card of a pull request says whether its commit was reviewed."),
  "no brief": nothing("The second try went on without the advice of an AI model."),
  pause: nothing("NightShift waited, and a wait does not use up a try."),
  gap: needsYou("Nothing was written in the log. The computer may have slept, or one step took very long.", "Check that the computer stays awake at night."),
  other: nothing("This part of the work failed at that moment, and the shift went on without it."),
};

export const meaningOf = (kind: TroubleKind): Meaning => MEANINGS[kind];

/** The reader must be able to decide from a park reason alone, so it stays whole. */
export const LONGEST_PARK_REASON = 600;

export const DECISION: Meaning = needsYou(
  "There is no pull request for this work, and the reason names something that you must decide.",
  "Make the change by hand, or leave the code as it is: that is your choice. If you leave it, NightShift may try again once the base branch has a new commit.",
);
const GIVEN_UP = nothing("There is no change to merge for this work.", "Nothing you must do. If it matters to you, do it by hand.");

const GROUP_GIVEN_UP = nothing("There is no pull request with all of these packages. NightShift goes on with them: together in a later shift, or each in a job of its own.");

const words = (text: string): string => oneLine(text, 220);

function describeParked(one: FinishedJob): Trouble {
  const { job, parkReason } = one.state;
  const isOpen = needsDecision(one);
  const givenUp = isGroup(job) ? GROUP_GIVEN_UP : GIVEN_UP;
  const reason = oneLine(parkReason ?? "no reason was saved", LONGEST_PARK_REASON);
  return {
    time: null,
    what: `${isOpen ? "Needs your decision" : "Given up without a pull request"}: ${words(job.title)}. Reason: ${reason}`,
    ...(isOpen ? DECISION : givenUp),
  };
}

/** Everything that did not go well, what needs the reader first and then by time. */
export function wentWrong({ troubles, rejected, parked, damaged, secondTry }: ReportFacts): Trouble[] {
  const fixedLater = new Set(secondTry.map(({ state }) => state.job.id));
  const list: Trouble[] = [
    ...damaged.map(({ jobId, reason }): Trouble => ({ time: null, what: `Job ${jobId}: ${words(reason)}`, ...MEANINGS.damaged })),
    ...parked.map(describeParked),
    ...troubles.map(({ time, kind, text }): Trouble => ({ time, what: words(text), ...MEANINGS[kind] })),
    ...rejected.map(({ jobId, title, attempt, by, reason }): Trouble => ({
      time: null,
      what: `Rejected, try ${attempt} of "${words(title)}", by ${by}: ${words(reason)}`,
      ...nothing(attempt === 1 && fixedLater.has(jobId)
        ? "The first version was refused. The second try passed every check."
        : "This version of the change was refused."),
    })),
  ];
  return [...list.filter((one) => one.needsYou), ...list.filter((one) => !one.needsYou)];
}
