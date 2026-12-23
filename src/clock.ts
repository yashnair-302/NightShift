import { setTimeout as delay } from "node:timers/promises";

/** A long timer can fire late after the PC slept, so a long wait is made of shorter ones. */
const LONGEST_SLEEP_MS = 60_000;

export interface Clock {
  now(): Date;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = { now: () => new Date(), sleep: (ms) => delay(ms) };

export async function sleepUntil(until: Date, clock: Clock): Promise<void> {
  for (let left = Infinity; left > 0; ) {
    left = until.getTime() - clock.now().getTime();
    await clock.sleep(Math.max(0, Math.min(left, LONGEST_SLEEP_MS)));
  }
}

/** When to try again after a temporary problem: at the reset time if one is known, else after the usual wait, which `mostWaitMs` can shorten. */
export function resumeTime({ resumeAt, mostWaitMs = Infinity }: { resumeAt?: Date | undefined; mostWaitMs?: number | undefined }, waitSeconds: number, clock: Clock): Date {
  return resumeAt ?? new Date(clock.now().getTime() + Math.min(waitSeconds * 1_000, mostWaitMs));
}
