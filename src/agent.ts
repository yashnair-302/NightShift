import { OmegaRuntime, ProviderRegistry, type ModelProvider, type ModelUsage } from "@future-agi/omega-core";
import { resumeTime, systemClock, type Clock } from "./clock.ts";
import { isJobStep, resumedDetail } from "./limit-pause.ts";
import { pauseUntil, ShiftOver } from "./shift-over.ts";
import type { StepLog, StepLogEntry } from "./step-log.ts";
import { TemporaryProblem } from "./temporary-problem.ts";

export interface AgentOptions {
  id: string;
  name: string;
  instructions: string;
  /** `lastCostUsd` is the estimated cost of its latest run, or null if that is unknown. */
  provider: ModelProvider & { lastCostUsd?: () => number | null };
  log: StepLog;
  /** How long to wait after a temporary problem that names no reset time. */
  waitSeconds: number;
  clock?: Clock;
  /** The shift's end time. A pause that would last longer ends there with a ShiftOver. */
  endsAt?: Date;
  /** A pause that would last longer than until then is not begun, and the question ends with a ShiftOver at once. */
  waitsUntil?: Date;
  /** Runs before every question, and throws if the agent may not be asked. */
  beforeAsking?: () => void;
}

/** `isUsable` says whether the asker can use an answer. Only an agent that remembers its answers needs it. */
export type AskAgent = (
  input: string, logged: Pick<StepLogEntry, "jobId" | "step" | "attempt">, isUsable?: (answer: string) => boolean,
) => Promise<string>;

/** One run of the model. What it did not report is null. */
interface ModelRun {
  usage: ModelUsage | null;
  usd: number | null;
}

function addUsage(usages: readonly ModelUsage[]): Record<string, number> {
  const sum: Record<string, number> = {};
  for (const [name, value] of usages.flatMap((usage) => Object.entries(usage))) {
    if (typeof value === "number") {
      sum[name] = (sum[name] ?? 0) + value;
    }
  }
  return sum;
}

/** Adds up the runs behind one question: Omega asks once more by itself after an empty answer. */
function sumOf(runs: readonly ModelRun[]): Record<string, unknown> {
  const usages = runs.flatMap(({ usage }) => usage ?? []);
  const costs = runs.flatMap(({ usd }) => usd ?? []);
  return {
    runs: runs.length,
    usage: usages.length === 0 ? null : addUsage(usages),
    runsWithoutUsage: runs.length - usages.length,
    estimatedUsd: runs.length > 0 && costs.length === 0 ? null : costs.reduce((sum, usd) => sum + usd, 0),
    runsWithoutCost: runs.length - costs.length,
  };
}

/** An Omega agent without tools. A usage limit is waited out, and the same question is asked again. */
export function createAgent(options: AgentOptions): AskAgent {
  const { id, name, instructions, provider, log, waitSeconds, clock = systemClock, endsAt, waitsUntil, beforeAsking = () => {} } = options;

  const askOnce = async (input: string): Promise<({ answer: string } | { failure: unknown }) & { runs: ModelRun[] }> => {
    // Omega may wrap an error, so the provider's own one is kept to tell a pause from a failure.
    let failure: unknown;
    const runs: ModelRun[] = [];
    const providers = new ProviderRegistry().register({
      id: provider.id,
      supports: provider.supports,
      async generate(request) {
        let usage: ModelUsage | null = null;
        try {
          const response = await provider.generate(request);
          usage = response.usage ?? null;
          return response;
        } catch (error) {
          failure = error;
          throw error;
        } finally {
          runs.push({ usage, usd: provider.lastCostUsd?.() ?? null });
        }
      },
    });
    const runtime = new OmegaRuntime({ providers, modelRetry: false });
    try {
      const { content } = await runtime.run({ id, name, instructions, model: provider.id, tools: [], skills: [] }, { input });
      return { answer: typeof content === "string" ? content : JSON.stringify(content), runs };
    } catch (error) {
      return { failure: failure ?? error, runs };
    }
  };

  return async (input, logged) => {
    for (;;) {
      beforeAsking();
      const about = { agent: id, model: provider.id };
      await log.write({ ...logged, event: "asked", data: about });
      const result = await askOnce(input);
      const data = { ...about, ...sumOf(result.runs) };
      if ("answer" in result) {
        await log.write({ ...logged, event: "agent", detail: "answered", data });
        return result.answer;
      }
      const { failure } = result;
      await log.write({ ...logged, event: "agent", detail: `no answer: ${(failure as Error).message}`, data });
      if (!(failure instanceof TemporaryProblem)) {
        throw failure;
      }
      const until = resumeTime(failure, waitSeconds, clock);
      if (waitsUntil !== undefined && until > waitsUntil) {
        throw new ShiftOver(`it would have to wait until ${until.toISOString()}`);
      }
      const from = clock.now().toISOString();
      await log.write({ ...logged, event: "paused", detail: failure.message, data: { until: until.toISOString() } });
      await pauseUntil(until, clock, endsAt);
      await log.write({ ...logged, event: "resumed", ...resumedDetail(failure.message, { from, to: clock.now().toISOString(), isJob: isJobStep(logged) }) });
    }
  };
}
