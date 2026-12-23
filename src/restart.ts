/* A restart of a shift, and the sentence that every report tells about it. */
import { spokenClock } from "./local-time.ts";

/** Why a shift had stopped before it was started again. "unknown" means closed or crashed, which look the same. */
const STOP_CAUSES = ["person", "laptop", "hung", "problem", "unknown"] as const;
export type StopCause = (typeof STOP_CAUSES)[number];
export type RestartedBy = "guard" | "person";

export interface Restart {
  by: RestartedBy;
  why: StopCause;
  /** The last sign of life before it, and the time of the restart. */
  stoppedAt: string;
  startedAt: string;
  /** What it went on with. `close`: the end time was over, so there was only the report left. */
  to: "job" | "work" | "close";
}

/** Undefined for a line from before the log said who started the shift again. */
export function readRestart(data: Record<string, unknown> | undefined): Pick<Restart, "by" | "why"> | undefined {
  const [by, why] = [data?.["by"], data?.["why"]];
  return (by === "guard" || by === "person") && STOP_CAUSES.includes(why as StopCause) ? { by, why: why as StopCause } : undefined;
}

const CAUSES: Record<StopCause, string> = {
  person: "A person stopped NightShift.",
  laptop: "NightShift stopped, because the computer was started again.",
  hung: "NightShift gave no sign of life any more, so it was stopped.",
  problem: "NightShift stopped because of a problem.",
  unknown: "NightShift was closed or crashed.",
};

const REST: Record<Restart["to"], string> = {
  job: "and went on with the same job", work: "and went on with its work", close: "only to check its pull requests again and to write its report",
};

/** For example: "3:12 PM: NightShift was closed or crashed. It started again by itself at 3:13 PM and went on with the same job." */
export function tellRestart({ by, why, stoppedAt, startedAt, to }: Restart): string {
  const who = by === "guard" ? "It started again by itself" : "A person started it again";
  return `${spokenClock(stoppedAt)}: ${CAUSES[why]} ${who} at ${spokenClock(startedAt)} ${REST[to]}.`;
}
