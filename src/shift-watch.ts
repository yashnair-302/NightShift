import { createTally, type Spent } from "./spending.ts";
import type { LoggedEntry, StepLog, StepLogEntry } from "./step-log.ts";

export interface ShiftWatch {
  /** Writes to the given log and keeps count on the way. */
  log: StepLog;
  spent(): Spent;
  /** What is going on now, in words. */
  doing(): string;
}

function placeOf({ jobId, step, attempt, event }: StepLogEntry): string {
  if (step === "flaky-tests" && event === "started") {
    return "running the tests of the base commit again, to find flaky ones";
  }
  if (jobId === "shift") {
    return "between two jobs";
  }
  return jobId === step || jobId === "scout" ? step : `job ${jobId}, step ${step}, try ${attempt}`;
}

function describeNow(entry: StepLogEntry): string {
  const { event, data } = entry;
  const until = String(data?.["until"] ?? "an unknown time");
  if (event === "paused") {
    return `paused until ${until} (${placeOf(entry)})`;
  }
  if (event === "waiting") {
    return `waiting until ${until}, because there is nothing to do`;
  }
  return event === "cap" ? `waiting until ${until}, because the spending cap is reached` : placeOf(entry);
}

/** Follows the log of a shift. `earlier` is what the log held before a restart, so that the sum goes on. */
export function createShiftWatch(inner: StepLog, earlier: readonly LoggedEntry[] = []): ShiftWatch {
  const tally = createTally();
  earlier.forEach((entry) => tally.add(entry));
  let now = "starting";
  return {
    log: {
      async write(entry) {
        tally.add(entry);
        if (entry.event !== "heartbeat") {
          now = describeNow(entry);
        }
        await inner.write(entry);
      },
    },
    spent: () => tally.spent(),
    doing: () => now,
  };
}
