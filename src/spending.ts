import type { StepLogEntry } from "./step-log.ts";

const MICROS = 1_000_000;

/** What the models of a shift cost, as an estimate at list prices: the Claude plan is not billed per request. */
export interface Spent {
  usd: number;
  /** Runs that gave no number, such as one that a crash cut off. */
  unknownRuns: number;
}

/** A usable amount, or null, which means that the cost is unknown. */
export const amountOr = (value: unknown): number | null =>
  (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);

export interface Tally {
  add(entry: Pick<StepLogEntry, "event" | "data">): void;
  /** `includeOpen` also counts a run that has not ended, as one of unknown cost. */
  spent(includeOpen?: boolean): Spent;
}

/**
 * Adds up the log. Every question logs `asked` first and later a line with `estimatedUsd`; questions never overlap.
 * An agent's line can stand for more than one run, and then says how many of them gave no cost.
 */
export function createTally(): Tally {
  let micros = 0;
  let unknownRuns = 0;
  let isOpen = false;
  const closeUnfinished = (): void => {
    unknownRuns += Number(isOpen);
    isOpen = false;
  };
  return {
    add({ event, data }) {
      if (event === "asked") {
        closeUnfinished();
        isOpen = true;
      } else if (event === "restarted") {
        closeUnfinished();
      } else if (data !== undefined && "estimatedUsd" in data) {
        const usd = amountOr(data["estimatedUsd"]);
        micros += Math.round((usd ?? 0) * MICROS);
        unknownRuns += amountOr(data["runsWithoutCost"]) ?? Number(usd === null);
        isOpen = false;
      }
    },
    spent: (includeOpen = false) => ({ usd: micros / MICROS, unknownRuns: unknownRuns + Number(includeOpen && isOpen) }),
  };
}

const isTiny = (usd: number): boolean => usd > 0 && usd.toFixed(2) === "0.00";

/** Only exactly zero is "$0.00". */
export const dollars = (usd: number): string => (isTiny(usd) ? "under $0.01" : `$${usd.toFixed(2)}`);

export function describeSpent({ usd, unknownRuns }: Spent): string {
  const unknown = unknownRuns === 0 ? "" : `, plus ${unknownRuns} ${unknownRuns === 1 ? "run" : "runs"} with cost unknown`;
  return `${isTiny(usd) ? "" : "about "}${dollars(usd)}${unknown} (an estimate at list prices)`;
}
