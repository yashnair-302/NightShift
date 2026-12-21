import { sleepUntil, systemClock, type Clock } from "./clock.ts";

const TRIES = 5;
const FIRST_WAIT_MS = 10_000;

/** Not a failure: the same thing can be tried again later. */
export class TemporaryProblem extends Error {
  override name = "TemporaryProblem";
  readonly resumeAt: Date | undefined;

  constructor(message: string, resumeAt?: Date) {
    super(message);
    this.resumeAt = resumeAt;
  }
}

export type Patiently = <T>(work: () => Promise<T>) => Promise<T>;

/**
 * Repeats work that ran into a temporary problem, a limited number of times. The work must be safe to repeat,
 * because the lost answer may have been a yes. The last error is an ordinary one, which leaves the job unfinished.
 */
export function createPatience(clock: Clock = systemClock): Patiently {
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
        const wait = FIRST_WAIT_MS * 3 ** (attempt - 1);
        await sleepUntil(error.resumeAt ?? new Date(clock.now().getTime() + wait), clock);
      }
    }
  };
}
