import { spokenClock } from "./local-time.ts";
import { describeGone } from "./log-story.ts";
import { simplify } from "./simple-words.ts";
import { createTally, type Spent } from "./spending.ts";
import type { LoggedEntry, StepLog, StepLogEntry } from "./step-log.ts";

/** The name of a job for someone who does not program, or undefined if it is not known. */
export type NameOf = (jobId: string) => string | undefined;

export interface ShiftWatch {
  /** Writes to the given log and keeps count on the way. */
  log: StepLog;
  spent(): Spent;
  /** What the runs of unknown cost may have cost, for the cap alone. */
  assumedUsd(): number;
  /** What is going on now and for how long, as one or two simple sentences. */
  doing(nameOf?: NameOf): string;
}

/** What goes on in each step of a job. The name of the work follows. */
const JOB_STEPS: Partial<Record<StepLogEntry["step"], string>> = {
  claim: "getting ready for", worktree: "getting ready for", fix: "making the change for", tests: "testing the change for",
  skeptic: "having the AI reviewer look at the change for", push: "sending GitHub the change for", babysit: "waiting for the checks on GitHub for",
  retry: "finding out what went wrong with", merge: "finishing the pull request for", park: "finishing the work on", log: "finishing the work on",
};

/** What goes on outside a job. */
const OTHER_STEPS: Partial<Record<StepLogEntry["step"], string>> = {
  scout: "looking for problems in the code that it can solve", "dependency-scout": "looking for package updates", foreman: "putting the work in order",
  reporter: "writing the report", rebuild: "looking after the open pull requests", worktrees: "removing old working copies",
  approvals: "checking the solutions that you approved", "flaky-tests": "running the tests again on the unchanged project, to find unreliable ones",
};

/** How the shift's own lines about a longer piece of work start or end, as `shift.ts` and `cli.ts` write them. */
const SHIFT_WORK: [fits: (detail: string, event: StepLogEntry["event"]) => boolean, words: string][] = [
  [(detail) => detail === "both scouts look for work", "looking for work"],
  [(detail) => detail.endsWith("the pull requests are checked again"), "checking its pull requests again"],
  [(detail, event) => (event === "finished" && detail.includes(" jobs ran, ")) || detail.startsWith("the shift stopped: "), "writing the report"],
];

export function activityOf({ jobId, step, attempt, event, detail = "" }: StepLogEntry, nameOf: NameOf): string {
  if (jobId === "shift") {
    return SHIFT_WORK.find(([fits]) => fits(detail, event))?.[1] ?? "choosing what to do next";
  }
  const work = JOB_STEPS[step];
  if (work === undefined) {
    return OTHER_STEPS[step] ?? "working";
  }
  const name = nameOf(jobId);
  return `${work} ${name === undefined ? "one piece of work" : `"${name}"`}${attempt > 1 ? " (second try)" : ""}`;
}

const untilOf = ({ data }: StepLogEntry): string => {
  const until = data?.["until"];
  return typeof until === "string" && !Number.isNaN(Date.parse(until)) ? `, until ${spokenClock(until)}` : "";
};

/** What a line says about now: the activity, and what follows its length. */
function describeNow(entry: StepLogEntry, nameOf: NameOf): { what: string; after: string } {
  const { event, data, detail } = entry;
  if (event === "paused") {
    return typeof data?.["waitsFor"] === "string"
      ? { what: `waiting until ${data["waitsFor"]} answers again`, after: "." }
      : { what: "waiting", after: `${untilOf(entry)}. ${simplify(detail, "pause")}` };
  }
  if (event === "waiting") {
    return { what: "waiting for new work", after: `${untilOf(entry)}, because there is nothing to do.` };
  }
  return event === "cap"
    ? { what: "waiting for the end of the shift", after: `${untilOf(entry)}, because its spending limit is reached.` }
    : { what: activityOf(entry, nameOf), after: "." };
}

const WAITS = new Set<StepLogEntry["event"]>(["paused", "waiting", "cap"]);

/** Follows the log of a shift. `earlier` is what the log held before a restart, so that the sum goes on. */
export function createShiftWatch(inner: StepLog, earlier: readonly LoggedEntry[] = [], now: () => Date = () => new Date()): ShiftWatch {
  const tally = createTally();
  earlier.forEach((entry) => tally.add(entry));
  let latest: StepLogEntry | undefined;
  /** The step that goes on, and since when. A wait in it has its own start and does not end it. */
  let current = { key: "", since: now().getTime() };
  let waitsSince: number | undefined;
  const follow = (entry: StepLogEntry): void => {
    latest = entry;
    const key = JSON.stringify([entry.jobId, entry.step, entry.attempt, entry.jobId === "shift" ? activityOf(entry, () => undefined) : ""]);
    const time = now().getTime();
    if (key !== current.key) {
      current = { key, since: time };
    }
    waitsSince = WAITS.has(entry.event) ? time : undefined;
  };
  return {
    log: {
      async write(entry) {
        tally.add(entry);
        if (entry.event !== "heartbeat") {
          follow(entry);
        }
        await inner.write(entry);
      },
    },
    spent: () => tally.spent(),
    assumedUsd: () => tally.assumedUsd(),
    doing(nameOf = () => undefined) {
      const { what, after } = latest === undefined ? { what: "starting", after: "." } : describeNow(latest, nameOf);
      const length = describeGone(Math.max(0, now().getTime() - (waitsSince ?? current.since)));
      return `NightShift has been ${what} for ${length}${after}`;
    },
  };
}
