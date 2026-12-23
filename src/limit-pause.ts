/* A wait for the AI's usage limit, told once for the log and for every report. */
import { spokenClock } from "./local-time.ts";
import { findUsageLimit } from "./outcome.ts";

/** Whether a pause with this reason waited for the usage limit of the AI. */
export const isLimitPause = (reason: string): boolean => findUsageLimit(reason, new Date(0)) !== undefined;

/** The agents outside a job use their own name as job id and step. */
export const isJobStep = ({ jobId, step }: { jobId: string; step: string }): boolean => jobId !== step;

export interface LimitPause {
  from: string;
  to: string;
  /** `cut off`: the shift ended during the wait. `open`: nothing says yet how it ended. */
  end: "went on" | "cut off" | "open";
  /** Whether it was in the middle of a job. */
  isJob: boolean;
}

/** For example: "The AI usage limit was reached. NightShift waited from 3:10 PM to 5:51 PM and then went on with the same job." */
export function tellLimitPause({ from, to, end, isJob }: LimitPause): string {
  const reached = "The AI usage limit was reached.";
  if (end === "open") {
    return `${reached} NightShift has been waiting since ${spokenClock(from)}.`;
  }
  const rest = end === "went on" ? `and then went on with the same ${isJob ? "job" : "work"}` : "until the shift ended";
  return `${reached} NightShift waited from ${spokenClock(from)} to ${spokenClock(to)} ${rest}.`;
}

/** What the log says at the end of a pause. Any other pause than one for the usage limit has said everything at its start. */
export const resumedDetail = (reason: string, pause: Omit<LimitPause, "end">): { detail?: string } =>
  (isLimitPause(reason) ? { detail: tellLimitPause({ ...pause, end: "went on" }) } : {});
