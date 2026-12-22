import { sleepUntil, type Clock } from "./clock.ts";
import { ContainerAway, ContainerRestarted, type Container } from "./docker.ts";
import { ShiftOver } from "./shift-over.ts";
import type { StepLog, StepLogEntry } from "./step-log.ts";

const LOOK_AGAIN_MS = 60_000;
/** Tests that end the container themselves would otherwise do so all night. */
const MOST_REPEATS = 3;

export type LoggedPlace = Pick<StepLogEntry, "jobId" | "step" | "attempt">;

/** Does work that needs the container, and that is safe to repeat. */
export type WithContainer = <T>(place: LoggedPlace, work: () => Promise<T>) => Promise<T>;

/** Outside a shift nobody waits: the work's own error says what is missing. */
export const withoutWaiting: WithContainer = (_place, work) => work();

export interface ContainerPatienceOptions {
  container: Pick<Container, "startedAt">;
  clock: Clock;
  log: StepLog;
  /** The shift's end time, which no pause may outlast. */
  endsAt: Date;
}

/**
 * Waits while Docker or the container is away, then does the interrupted work again. It never starts a container
 * itself. A missing Docker program is not waited for.
 */
export function createContainerPatience({ container, clock, log, endsAt }: ContainerPatienceOptions): WithContainer {
  const isOver = (): boolean => clock.now() >= endsAt;

  const isBack = async (): Promise<boolean> => {
    try {
      await container.startedAt();
      return true;
    } catch (error) {
      if (error instanceof ContainerAway) {
        return false;
      }
      throw error;
    }
  };

  const pause = async (place: LoggedPlace, problem: string, mayBeBack: boolean): Promise<void> => {
    const shiftOver = () => new ShiftOver(`the shift ended while it waited for Docker or the container: ${problem}`);
    if (isOver()) {
      throw shiftOver();
    }
    const since = clock.now().toISOString();
    await log.write({ ...place, event: "paused", detail: `it waits for Docker or the container: ${problem}`, data: { waitsFor: "Docker or the container", since } });
    for (let isReady = mayBeBack && (await isBack()); !isReady; isReady = await isBack()) {
      await sleepUntil(new Date(Math.min(clock.now().getTime() + LOOK_AGAIN_MS, endsAt.getTime())), clock);
      if (isOver()) {
        throw shiftOver();
      }
    }
    await log.write({ ...place, event: "resumed", detail: "the container answers again, so the interrupted work is repeated" });
  };

  return async (place, work) => {
    for (let repeats = 0; ; repeats += 1) {
      try {
        return await work();
      } catch (error) {
        const wasRestarted = error instanceof ContainerRestarted;
        if (!wasRestarted && !(error instanceof ContainerAway)) {
          throw error;
        }
        if (repeats >= MOST_REPEATS) {
          throw new Error(`The container went away ${repeats + 1} times during the same work: ${error.message}`, { cause: error });
        }
        await pause(place, wasRestarted ? error.message : error.problem, wasRestarted);
      }
    }
  };
}
