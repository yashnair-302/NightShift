/* What the log tells about stops, restarts and the guard, as far as the files prove it. */
import { lastSignIn, stopReason } from "./log-story.ts";
import type { StopCause } from "./restart.ts";
import type { LoggedEntry, StepLogEntry } from "./step-log.ts";


/** Why the shift will not start again by itself. */
export type GuardNews =
  /** A person ended the shift. */
  | { is: "stopped"; time: string }
  | { is: "gave up"; time: string; why: "crashes" | "person"; reason: string }
  /** `guard.json` could not be read. */
  | { is: "damaged"; time: string }
  /** There is no scheduled task, although one was wanted. */
  | { is: "no task"; time: string; reason: string };

const SHIFT = { jobId: "shift", step: "shift", attempt: 1, event: "guard" } as const;

export const stoppedEntry = (): StepLogEntry => ({ ...SHIFT, detail: "a person stopped the shift, so it does not start again by itself", data: { is: "stopped" } });
export const gaveUpEntry = (why: "crashes" | "person", reason: string): StepLogEntry =>
  ({ ...SHIFT, detail: `the shift is not started again by itself: ${reason}`, data: { is: "gave up", why, reason } });
export const damagedEntry = (): StepLogEntry =>
  ({ ...SHIFT, detail: "guard.json is missing, damaged or about another shift, so nothing is started and the scheduled task is removed", data: { is: "damaged" } });
export const noTaskEntry = (reason: string): StepLogEntry =>
  ({ ...SHIFT, detail: `the shift will not start again by itself, because there is no scheduled task: ${reason}`, data: { is: "no task", reason } });

function newsFrom({ time, data = {} }: LoggedEntry): GuardNews | undefined {
  const { is, why } = data;
  const reason = typeof data["reason"] === "string" ? data["reason"] : "no reason given";
  switch (is) {
    case "stopped":
    case "damaged":
      return { is, time };
    case "gave up":
      return { is, time, why: why === "crashes" ? "crashes" : "person", reason };
    case "no task":
      return { is, time, reason };
    default:
      return undefined;
  }
}

/** The latest news about the guard. A restart after it makes it history. */
export function guardNewsIn(entries: readonly LoggedEntry[]): GuardNews | undefined {
  const last = entries.findLast(({ event }) => event === "guard" || event === "restarted");
  return last?.event === "guard" ? newsFrom(last) : undefined;
}

/** Why the shift with this log had stopped. Only what the files prove is said. */
export function causeOf(earlier: readonly LoggedEntry[], isHung: boolean, bootedAt: number): StopCause {
  if (guardNewsIn(earlier)?.is === "stopped") {
    return "person";
  }
  if (isHung) {
    return "hung";
  }
  if (stopReason(earlier) !== undefined) {
    return "problem";
  }
  const lastSign = lastSignIn(earlier);
  return lastSign !== undefined && bootedAt > Date.parse(lastSign) ? "laptop" : "unknown";
}
