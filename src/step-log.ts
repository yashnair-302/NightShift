import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { JobState, StepName } from "./job.ts";
import type { Step } from "./steps.ts";

export interface StepLogEntry {
  /** The scouts, the foreman and the shift run outside a job, so they use their own name as job id and step. */
  jobId: string;
  step: StepName | "scout" | "dependency-scout" | "foreman" | "queue" | "shift";
  attempt: number;
  /** `tirion` and `changed` report a fixer run, `agent` an agent's answer, `reviewed` the Skeptic's verdict; `paused` and `resumed` surround a wait. */
  event: "started" | "finished" | "failed" | "tirion" | "changed" | "npm" | "agent" | "reviewed" | "paused" | "resumed" | "waiting" | "changed-order";
  detail?: string;
  data?: Record<string, unknown>;
}

export interface StepLog {
  write(entry: StepLogEntry): Promise<void>;
}

/** Appends one JSON line per entry to `steps.jsonl` in `directory`. */
export function createFileStepLog(directory: string, now: () => Date = () => new Date()): StepLog {
  return {
    async write(entry) {
      await mkdir(directory, { recursive: true });
      const line = JSON.stringify({ time: now().toISOString(), ...entry });
      await appendFile(path.join(directory, "steps.jsonl"), `${line}\n`, "utf8");
    },
  };
}

function detailOf(step: StepName, state: JobState): { detail?: string } {
  if (step === "log" && state.outcome !== null) {
    return { detail: state.outcome };
  }
  if ((step === "push" || step === "merge") && !state.passed) {
    return { detail: `needs a person: ${state.feedback}` };
  }
  const isCheck = step === "fix" || step === "tests" || step === "skeptic" || step === "babysit";
  return isCheck && !state.passed ? { detail: `rejected: ${state.feedback}` } : {};
}

/** Wraps a step so that its start and its end, or its failure, are logged. */
export function withStepLog(log: StepLog, step: StepName, run: Step): Step {
  return async (state) => {
    const entry = { jobId: state.job.id, step, attempt: state.attempt };
    await log.write({ ...entry, event: "started" });
    try {
      const next = await run(state);
      await log.write({ ...entry, event: "finished", ...detailOf(step, next) });
      return next;
    } catch (error) {
      await log.write({ ...entry, event: "failed", detail: String(error) });
      throw error;
    }
  };
}
