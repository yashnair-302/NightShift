import { sleepUntil, type Clock } from "./clock.ts";

/** The shift's end time came during a pause. The work is not failed: it stays unfinished and continues in the next shift. */
export class ShiftOver extends Error {
  override name = "ShiftOver";
}

/** The estimated cost of the shift reached its cap, so no scout and no foreman asks a model any more. */
export class CapReached extends Error {
  override name = "CapReached";
}

/** Neither is a failure of the work it ends, so nothing may handle one as such. */
export const endsWork = (error: unknown): error is ShiftOver | CapReached => error instanceof ShiftOver || error instanceof CapReached;

/** Waits until `until`. A pause that would outlast `endsAt`, the shift's end time, ends there with a ShiftOver. */
export async function pauseUntil(until: Date, clock: Clock, endsAt?: Date): Promise<void> {
  if (endsAt === undefined || until < endsAt) {
    await sleepUntil(until, clock);
    return;
  }
  if (clock.now() < endsAt) {
    await sleepUntil(endsAt, clock);
  }
  throw new ShiftOver(`the shift ended during a pause that lasts until ${until.toISOString()}`);
}
