import { OmegaRuntime, ProviderRegistry, type ModelProvider } from "@future-agi/omega-core";
import { resumeTime, sleepUntil, systemClock, type Clock } from "./clock.ts";
import type { StepLog, StepLogEntry } from "./step-log.ts";
import { TemporaryProblem } from "./temporary-problem.ts";

export interface AgentOptions {
  id: string;
  name: string;
  instructions: string;
  provider: ModelProvider;
  log: StepLog;
  /** How long to wait after a temporary problem that names no reset time. */
  waitSeconds: number;
  clock?: Clock;
}

export type AskAgent = (input: string, logged: Pick<StepLogEntry, "jobId" | "step" | "attempt">) => Promise<string>;

/** An Omega agent without tools. A usage limit is waited out, and the same question is asked again. */
export function createAgent(options: AgentOptions): AskAgent {
  const { id, name, instructions, provider, log, waitSeconds, clock = systemClock } = options;

  const askOnce = async (input: string): Promise<{ answer: string; usage: unknown }> => {
    // Omega may wrap an error, so the provider's own one is kept to tell a pause from a failure.
    let failure: unknown;
    let usage: unknown = null;
    const providers = new ProviderRegistry().register({
      id: provider.id,
      supports: provider.supports,
      async generate(request) {
        try {
          const response = await provider.generate(request);
          usage = response.usage;
          return response;
        } catch (error) {
          failure = error;
          throw error;
        }
      },
    });
    const runtime = new OmegaRuntime({ providers, modelRetry: false });
    try {
      const { content } = await runtime.run({ id, name, instructions, model: provider.id, tools: [], skills: [] }, { input });
      return { answer: typeof content === "string" ? content : JSON.stringify(content), usage };
    } catch (error) {
      throw failure ?? error;
    }
  };

  return async (input, logged) => {
    for (;;) {
      try {
        const { answer, usage } = await askOnce(input);
        await log.write({ ...logged, event: "agent", detail: "answered", data: { model: provider.id, usage } });
        return answer;
      } catch (error) {
        if (!(error instanceof TemporaryProblem)) {
          throw error;
        }
        const until = resumeTime(error.resumeAt, waitSeconds, clock);
        await log.write({ ...logged, event: "paused", detail: error.message, data: { until: until.toISOString() } });
        await sleepUntil(until, clock);
        await log.write({ ...logged, event: "resumed" });
      }
    }
  };
}
