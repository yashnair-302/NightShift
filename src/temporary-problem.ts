import { sleepUntil, systemClock, type Clock } from "./clock.ts";
import { pauseUntil } from "./shift-over.ts";

const TRIES = 5;
const FIRST_WAIT_MS = 10_000;

/** Not a failure: the same thing can be tried again later. */
export class TemporaryProblem extends Error {
  override name = "TemporaryProblem";
  readonly resumeAt: Date | undefined;
  /** The usual wait is not longer than this, because the problem must end any moment. */
  readonly mostWaitMs: number | undefined;

  constructor(message: string, resumeAt?: Date, mostWaitMs?: number) {
    super(message);
    this.resumeAt = resumeAt;
    this.mostWaitMs = mostWaitMs;
  }
}

export type Patiently = <T>(work: () => Promise<T>) => Promise<T>;

/**
 * Repeats work that ran into a temporary problem, a limited number of times. The work must be safe to repeat,
 * because the lost answer may have been a yes. The last error is an ordinary one, which leaves the job unfinished.
 * A named reset time after `endsAt`, the shift's end time, is not waited for.
 */
export function createPatience(clock: Clock = systemClock, endsAt?: Date): Patiently {
  return async (work) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await work();
      } catch (error) {
        if (!(error instanceof TemporaryProblem)) {
          throw error;
        }
        if (attempt >= TRIES) {
          throw new Error(`Gave up after ${TRIES} tries: ${error.message}`, { cause: error });
        }
        if (error.resumeAt === undefined) {
          await sleepUntil(new Date(clock.now().getTime() + FIRST_WAIT_MS * 3 ** (attempt - 1)), clock);
        } else {
          await pauseUntil(error.resumeAt, clock, endsAt);
        }
      }
    }
  };
}
