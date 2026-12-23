/* When the app asks GitHub and SonarQube again: once for all open pages together, and never while none is open. */

const MINUTE_MS = 60_000;
const LONGEST_WAIT_MS = 30 * MINUTE_MS;
/** Two looks are never closer together than this, whatever is pressed. */
const SHORTEST_GAP_MS = 5_000;
/** The shift needs the rest of GitHub's hourly allowance for itself. */
const KEPT_REQUESTS = 300;

export interface Looks {
  /** A visible page is there, so a look starts if one is due. */
  pageIsOpen(): void;
  /** Something changed or the user came back, so the next look is due now. After an error it still waits. */
  soon(): void;
  /** Why the last look did not go well, and when the next one is due. */
  problem(): { nextAt: Date } | undefined;
  isLooking(): boolean;
  /** Waits until no look is under way and lets none start until the returned function is called, because a look writes notes. */
  hold(): Promise<() => void>;
}

export interface LooksOptions {
  /** Brings the marks up to date. It returns or throws what went wrong. */
  look: () => Promise<string | undefined>;
  /** What is left of GitHub's hourly allowance, and when it starts anew. */
  allowance: () => Promise<{ remaining: number; resetAt: Date }>;
  now: () => Date;
  /** Called after each look. */
  onEnd?: () => void;
}

export function createLooks({ look, allowance, now, onEnd = () => {} }: LooksOptions): Looks {
  let nextAt = 0;
  let lastAt = Number.NEGATIVE_INFINITY;
  let failures = 0;
  let isLooking = false;
  let isHeld = false;
  let latest: Promise<void> = Promise.resolve();

  const run = async (): Promise<void> => {
    try {
      const { remaining, resetAt } = await allowance();
      if (remaining < KEPT_REQUESTS) {
        failures = Math.max(1, failures);
        nextAt = Math.max(resetAt.getTime(), now().getTime() + MINUTE_MS);
        return;
      }
      failures = (await look()) === undefined ? 0 : failures + 1;
    } catch {
      failures += 1;
    }
    nextAt = now().getTime() + Math.min(MINUTE_MS * 2 ** failures, LONGEST_WAIT_MS);
  };

  return {
    pageIsOpen() {
      const time = now().getTime();
      if (isLooking || isHeld || time < nextAt || time - lastAt < SHORTEST_GAP_MS) {
        return;
      }
      isLooking = true;
      lastAt = time;
      latest = run().finally(() => {
        isLooking = false;
        onEnd();
      });
    },
    soon() {
      nextAt = failures === 0 ? 0 : nextAt;
    },
    problem: () => (failures === 0 ? undefined : { nextAt: new Date(nextAt) }),
    isLooking: () => isLooking,
    async hold() {
      isHeld = true;
      await latest;
      return () => {
        isHeld = false;
        nextAt = 0;
      };
    },
  };
}
