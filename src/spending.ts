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
  /**
   * What the runs of unknown cost may have cost: the average of the same agent's known runs, or a careful fixed amount
   * if none is known. Only the cap uses it, and no report shows it as spent.
   */
  assumedUsd(): number;
}

/** For an agent without any known run. Code changes take many more tokens than one question. */
const ASSUMED_USD = new Map([["fixer", 0.2]]);
const ASSUMED_USD_OF_OTHERS = 0.05;

interface AgentRuns {
  micros: number;
  known: number;
  unknown: number;
}

/**
 * Adds up the log. Every question logs `asked` first and later a line with `estimatedUsd`; questions never overlap.
 * An agent's line can stand for more than one run, and then says how many of them gave no cost.
 */
export function createTally(): Tally {
  let micros = 0;
  let unknownRuns = 0;
  let isOpen = false;
  let openAgent = "";
  const agents = new Map<string, AgentRuns>();
  const count = (agent: string, { micros: more, known, unknown }: AgentRuns): void => {
    const runs = agents.get(agent) ?? { micros: 0, known: 0, unknown: 0 };
    agents.set(agent, { micros: runs.micros + more, known: runs.known + known, unknown: runs.unknown + unknown });
    micros += more;
    unknownRuns += unknown;
  };
  const closeUnfinished = (): void => {
    if (isOpen) {
      count(openAgent, { micros: 0, known: 0, unknown: 1 });
    }
    isOpen = false;
  };
  return {
    add({ event, data }) {
      if (event === "asked") {
        closeUnfinished();
        isOpen = true;
        openAgent = String(data?.["agent"]);
      } else if (event === "restarted") {
        closeUnfinished();
      } else if (data !== undefined && "estimatedUsd" in data) {
        const usd = amountOr(data["estimatedUsd"]);
        const unknown = amountOr(data["runsWithoutCost"]) ?? Number(usd === null);
        const known = Math.max(0, (amountOr(data["runs"]) ?? 1) - unknown);
        count(String(data["agent"]), { micros: Math.round((usd ?? 0) * MICROS), known, unknown });
        isOpen = false;
      }
    },
    spent: (includeOpen = false) => ({ usd: micros / MICROS, unknownRuns: unknownRuns + Number(includeOpen && isOpen) }),
    assumedUsd: () => [...agents].reduce((sum, [agent, runs]) => {
      const each = runs.known > 0 ? runs.micros / runs.known / MICROS : ASSUMED_USD.get(agent) ?? ASSUMED_USD_OF_OTHERS;
      return sum + runs.unknown * each;
    }, 0),
  };
}

const isTiny = (usd: number): boolean => usd > 0 && usd.toFixed(2) === "0.00";

/** Only exactly zero is "$0.00". */
export const dollars = (usd: number): string => (isTiny(usd) ? "under $0.01" : `$${usd.toFixed(2)}`);

export function describeSpent({ usd, unknownRuns }: Spent): string {
  const unknown = unknownRuns === 0 ? "" : `, plus ${unknownRuns} ${unknownRuns === 1 ? "run" : "runs"} with cost unknown`;
  return `${isTiny(usd) ? "" : "about "}${dollars(usd)}${unknown} (an estimate at list prices)`;
}

/** In the cap's message only if the known costs alone would not have reached the cap. */
export const ASSUMED_PART = "a part of that is assumed";

/** Why no new work may start, or undefined while the cap is not reached. */
export function whyCapped(spent: Spent, assumedUsd: number, capUsd: number): string | undefined {
  if (spent.usd + assumedUsd < capUsd) {
    return undefined;
  }
  const reached = `which reaches the cap of ${dollars(capUsd)}`;
  return spent.usd >= capUsd
    ? `the models cost ${describeSpent(spent)}, ${reached}`
    : `the models cost ${describeSpent(spent)}, and with ${dollars(assumedUsd)} for the runs with cost unknown, ${reached}; ${ASSUMED_PART}`;
}
