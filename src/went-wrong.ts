import type { GuardNews } from "./guard-news.ts";
import { isGroup, type Job, type JobState } from "./job.ts";
import { tellLimitPause } from "./limit-pause.ts";
import type { Event, TroubleKind } from "./log-story.ts";
import { needsDecision, type FinishedJob, type ReportFacts } from "./report-facts.ts";
import { tellRestart } from "./restart.ts";
import { nameJob, namesIn, nameWork, quoteSimple, simplify } from "./simple-words.ts";

export interface Trouble {
  /** Null if no line of the log belongs to it. */
  time: string | null;
  what: string;
  /** What it means for the reader. */
  means: string;
  needsYou: boolean;
  /** What to do, or that there is nothing to do. */
  act: string;
  /** The job that ended without a pull request, if it is about one. */
  jobId?: string;
}

type Meaning = Pick<Trouble, "means" | "needsYou" | "act">;

const nothing = (means: string, act = "You do not need to do anything."): Meaning => ({ means, needsYou: false, act });
const needsYou = (means: string, act: string): Meaning => ({ means, needsYou: true, act });

export const NO_TRY_USED = "A wait does not use up a try.";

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
  "gave up": needsYou(
    "The shift ended before its end time, and it does not start again by itself.",
    "Solve what stopped it, which is named in this list, then start a shift again. It goes on with the unfinished job first.",
  ),
  "no task": nothing("If the shift is closed or crashes, it stays stopped until a person starts it again.", "Nothing to do, as long as the shift runs to its end."),
  other: nothing("This part of the work failed at that moment, and the shift went on without it."),
};

/** What `report.md` says. It may use the words of a developer. */
export const meaningOf = (kind: TroubleKind): Meaning => MEANINGS[kind];

/** Where the pages and the issue need simpler words than `report.md`. */
const SIMPLE_MEANINGS: Partial<Record<TroubleKind, Meaning>> = {
  stopped: needsYou("The rest of its work was not done.", "Solve this problem, then start a shift again."),
  timeout: nothing("It took longer than it may.", "Nothing to do now. If it happens often, more time can be allowed in the settings."),
  fixer: nothing("This try gave nothing that could be used."),
  damaged: needsYou("Nobody knows how far this work came, so it is never started again by itself.", "Ask a developer to look at the file that report.md names."),
  unfinished: nothing("It was not finished when the shift ended.", "Nothing to do. The next shift goes on with it first."),
  report: needsYou("What you read here may not be complete.", "Have the report written again."),
  worktree: nothing("An old working copy only takes up space, and nothing in it was lost.", "Nothing you must do. A developer finds its place in report.md."),
  "no review": nothing("Nobody has reviewed that version of the change.", "Nothing to do here. The card of a pull request says whether its newest version was reviewed."),
  "no brief": nothing("The second try went on without this advice."),
  gap: needsYou("The computer may have slept, or one step took very long.", "Check that the computer stays awake at night."),
};

export const simpleMeaningOf = (kind: TroubleKind): Meaning => SIMPLE_MEANINGS[kind] ?? MEANINGS[kind];

/** The reader must be able to decide from a park reason alone, so it stays whole. */
export const LONGEST_PARK_REASON = 600;

export const DECISION: Meaning = needsYou(
  "There is no pull request for this work until you decide.",
  "Make the change by hand, or leave the code as it is: that is your choice. If you leave it, NightShift may try again once the project has changed.",
);
const GIVEN_UP = nothing("There is no change to merge for this work.", "Nothing you must do. If it matters to you, do it by hand.");

export const GROUP_GIVEN_UP = nothing("There is no pull request with all of these packages. NightShift goes on with them: together in a later shift, or each in a job of its own.");

/** The saved reason holds the reviewer's technical words, so its simple sentence is looked up in the review itself. */
export function whyParked({ job, parkReason, reviews = [] }: JobState): string {
  const review = reviews.findLast(({ verdict, reason }) => verdict === "reject" && parkReason?.includes(JSON.stringify(reason)) === true);
  return `${simplify(parkReason, "job", namesIn(job))}${quoteSimple(review?.simple)}`;
}

const HAS_SOLUTION = needsYou("There is no change to merge for this work, but there is a suggested solution.", "Decide about it with the approve command.");

function describeParked(one: FinishedJob, hasSolution: boolean): Trouble {
  const { job } = one.state;
  const isOpen = needsDecision(one);
  const withoutSolution = isGroup(job) ? GROUP_GIVEN_UP : GIVEN_UP;
  const givenUp = hasSolution ? HAS_SOLUTION : withoutSolution;
  return {
    time: null,
    jobId: job.id,
    what: `${isOpen ? "Needs your decision" : "Given up without a pull request"}: ${nameJob(job)}. ${whyParked(one.state)}`,
    ...(isOpen ? DECISION : givenUp),
  };
}

/** The cause behind the job, the step and the try that a line of `log-story.ts` starts with. */
const afterPlace = (text: string): string => text.slice(text.indexOf(": ") + 2);
const PAUSE = /^pause of ((?:\d{1,4} h )?\d{1,4} min)/;
const SILENCE = /^nothing was logged for ((?:\d{1,4} h )?\d{1,4} min)/;

/** Why nothing starts the shift again. The reason itself holds the words of a developer. */
function tellGaveUp(guard: GuardNews | undefined): string {
  if (guard?.is !== "gave up") {
    return "NightShift does not start again by itself, because its own notes for that cannot be read.";
  }
  return guard.why === "crashes"
    ? "NightShift stopped six times in a row soon after its start, so it does not try again by itself."
    : `NightShift does not start again by itself, because something needs a person. ${simplify(guard.reason, "shift")}`;
}

/** What happened, in simple words. The text of a line itself never comes out. */
function describeTrouble({ kind, text, restart, limit }: Event, jobs: readonly Job[], guard: GuardNews | undefined): string {
  const work = (): string => {
    const id = /^job ([a-z0-9-]{1,100})(?::| is )/.exec(text)?.[1];
    const job = jobs.find((one) => one.id === id);
    return job === undefined ? "One piece of work" : `"${nameJob(job)}"`;
  };
  const texts: Record<TroubleKind, () => string> = {
    crash: () => (restart === undefined ? "NightShift stopped unexpectedly and was started again." : tellRestart(restart)),
    stopped: () => `The shift stopped early. ${simplify(text, "shift")}`,
    "cut short": () => "The end time or the spending limit came while NightShift was still busy.",
    timeout: () => (text.includes("the fixer's run: ") ? "The AI ran out of time, so there is no finished change." : "The tests took too long and were stopped."),
    fixer: () => "The AI that changes the code stopped without a usable change.",
    scout: () => `A search for work failed. ${simplify(text, "scout")}`,
    job: () => `${work()} stopped before it was finished. ${simplify(text, "job")}`,
    damaged: () => `${work()} is held back. ${simplify(text, "job")}`,
    unfinished: () => `${work()} was not finished.`,
    recheck: () => `The last check of the pull requests failed. ${simplify(text, "checks")}`,
    report: () => "A report could not be written.",
    worktree: () => "An old working copy of the project could not be removed.",
    "no review": () => "The AI reviewer gave no usable answer.",
    "no brief": () => "An AI helper gave no advice for a second try.",
    pause: () => (limit !== undefined ? tellLimitPause(limit) : `NightShift waited${PAUSE.exec(text) === null ? "" : ` for ${PAUSE.exec(text)![1]}`}. ${simplify(afterPlace(text), "pause")}`),
    gap: () => `NightShift gave no sign of life${SILENCE.exec(text) === null ? "" : ` for ${SILENCE.exec(text)![1]}`}.`,
    "gave up": () => tellGaveUp(guard),
    "no task": () => "NightShift could not arrange that this shift starts again by itself.",
    other: () => simplify(text, "shift"),
  };
  // A kind that only a later version knows is still a trouble.
  return (texts[kind] ?? texts.other)();
}

function describeRejected({ title, attempt, by, reason, simple }: ReportFacts["rejected"][number], job: Job | undefined): string {
  const work = job === undefined ? nameWork(title) ?? "a piece of work" : nameJob(job);
  const why = by === "a rule in code" ? simplify(reason, "change", namesIn(job)) : `The AI reviewer found a problem in the change and refused it.${quoteSimple(simple)}`;
  return `Refused on try ${attempt}: ${work}. ${why}`;
}

/** Everything that did not go well, in simple words, what needs the reader first and then by time. `solutions` names the jobs with a suggested one. */
export function wentWrong(
  { troubles, rejected, parked, damaged, secondTry, finished, open, unfinished = [], guard }: ReportFacts, solutions: ReadonlySet<string> = new Set(),
): Trouble[] {
  const jobs = [...finished.map(({ state }) => state.job), ...open.map(({ job }) => job), ...unfinished];
  const fixedLater = new Set(secondTry.map(({ state }) => state.job.id));
  const list: Trouble[] = [
    ...damaged.map(({ reason }): Trouble => ({ time: null, what: simplify(reason, "job"), ...simpleMeaningOf("damaged") })),
    ...parked.map((one) => describeParked(one, solutions.has(one.state.job.id))),
    // The sentence about a restart starts with its own time.
    ...troubles.map((event): Trouble => ({
      time: event.restart === undefined ? event.time : null, what: describeTrouble(event, jobs, guard),
      ...(event.limit === undefined ? simpleMeaningOf(event.kind) ?? MEANINGS.other : nothing(NO_TRY_USED)),
    })),
    ...rejected.map((rejection): Trouble => ({
      time: null,
      what: describeRejected(rejection, jobs.find(({ id }) => id === rejection.jobId)),
      ...nothing(rejection.attempt === 1 && fixedLater.has(rejection.jobId)
        ? "The first version was refused. The second try passed every check."
        : "This version of the change was refused."),
    })),
  ];
  return [...list.filter((one) => one.needsYou), ...list.filter((one) => !one.needsYou)];
}
