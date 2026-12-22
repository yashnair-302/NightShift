import type { CheckpointStore, JobRecord } from "./checkpoint-store.ts";
import type { Job, JobState, StepName } from "./job.ts";
import type { Ports } from "./ports.ts";
import { SetupError } from "./setup-error.ts";
import { ShiftOver } from "./shift-over.ts";
import { withStepLog, type StepLog } from "./step-log.ts";
import { createSteps, type Step } from "./steps.ts";
import { finalStateOf, runWorkflow } from "./workflow.ts";

export interface CrewOptions {
  ports: Ports;
  checkpoints: CheckpointStore;
  log: StepLog;
}

/** An unfinished job keeps its checkpoint and continues at the next start. */
export type JobResult =
  | { finished: true; state: JobState }
  /** `stopsCrew` marks a setup problem that every other job would hit too. */
  | { finished: false; jobId: string; error: string; stopsCrew: boolean; /** The shift's end time came during a pause. */ shiftOver?: true };

type Notice = (error: SetupError | ShiftOver) => void;

/** Omega reports a failed step only as text, so an error that means more is passed to `notice` on the way. */
function noticeErrors(step: Step, notice: Notice): Step {
  return async (state) => {
    try {
      return await step(state);
    } catch (error) {
      if (error instanceof SetupError || error instanceof ShiftOver) {
        notice(error);
      }
      throw error;
    }
  };
}

function loggedSteps({ ports, log }: CrewOptions, notice: Notice): Record<StepName, Step> {
  const steps = Object.entries(createSteps(ports)) as [StepName, Step][];
  return Object.fromEntries(
    steps.map(([name, step]) => [name, withStepLog(log, name, noticeErrors(step, notice))]),
  ) as Record<StepName, Step>;
}

async function continueJob(record: JobRecord, options: CrewOptions): Promise<JobResult> {
  const { job } = record;
  let { checkpoint } = record;
  let error: string | undefined;
  let noticed: SetupError | ShiftOver | undefined;
  if (finalStateOf(checkpoint) === undefined) {
    const steps = loggedSteps(options, (found) => {
      noticed = found;
    });
    error = await runWorkflow(job, checkpoint, steps, async (latest) => {
      await options.checkpoints.save({ version: 1, job, checkpoint: latest });
      checkpoint = latest;
    });
  }
  const state = finalStateOf(checkpoint);
  if (state !== undefined) {
    return { finished: true, state };
  }
  return {
    finished: false,
    jobId: job.id,
    error: noticed?.message ?? error ?? "The job stopped before its last step.",
    stopsCrew: noticed instanceof SetupError,
    ...(noticed instanceof ShiftOver ? { shiftOver: true as const } : {}),
  };
}

/** Starts a job, continues it from its checkpoint, or returns its result if it already finished. */
export async function runJob(job: Job, options: CrewOptions): Promise<JobResult> {
  const existing = await options.checkpoints.load(job.id);
  if (existing !== undefined) {
    return continueJob(existing, options);
  }
  const record: JobRecord = { version: 1, job, checkpoint: null };
  await options.checkpoints.save(record);
  return continueJob(record, options);
}

/**
 * Continues unfinished jobs first, then runs the new ones, one at a time. A setup problem ends the run. A job whose saved
 * state cannot be read is only named.
 */
export async function startCrew(jobs: readonly Job[], options: CrewOptions): Promise<JobResult[]> {
  const saved = await options.checkpoints.list();
  const damaged = await options.checkpoints.damaged();
  const unfinished = saved.filter((record) => finalStateOf(record.checkpoint) === undefined);
  const resumedIds = new Set([...unfinished.map((record) => record.job.id), ...damaged.map(({ jobId }) => jobId)]);
  const runs = [
    ...unfinished.map((record) => () => continueJob(record, options)),
    ...jobs.filter(({ id }) => !resumedIds.has(id)).map((job) => () => runJob(job, options)),
  ];
  const results: JobResult[] = damaged.map(({ jobId, reason }) => ({ finished: false, jobId, error: reason, stopsCrew: false }));
  for (const run of runs) {
    const result = await run();
    results.push(result);
    if (!result.finished && result.stopsCrew) {
      break;
    }
  }
  return results;
}
