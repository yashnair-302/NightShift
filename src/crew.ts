import type { CheckpointStore, JobRecord } from "./checkpoint-store.ts";
import type { Job, JobState, StepName } from "./job.ts";
import type { Ports } from "./ports.ts";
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
  | { finished: false; jobId: string; error: string };

function loggedSteps({ ports, log }: CrewOptions): Record<StepName, Step> {
  const steps = Object.entries(createSteps(ports)) as [StepName, Step][];
  return Object.fromEntries(
    steps.map(([name, step]) => [name, withStepLog(log, name, step)]),
  ) as Record<StepName, Step>;
}

async function continueJob(record: JobRecord, options: CrewOptions): Promise<JobResult> {
  const { job } = record;
  let { checkpoint } = record;
  let error: string | undefined;
  if (finalStateOf(checkpoint) === undefined) {
    error = await runWorkflow(job, checkpoint, loggedSteps(options), async (latest) => {
      await options.checkpoints.save({ version: 1, job, checkpoint: latest });
      checkpoint = latest;
    });
  }
  const state = finalStateOf(checkpoint);
  return state === undefined
    ? { finished: false, jobId: job.id, error: error ?? "The job stopped before its last step." }
    : { finished: true, state };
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

/** Continues unfinished jobs first, then runs the new ones, one at a time. */
export async function startCrew(jobs: readonly Job[], options: CrewOptions): Promise<JobResult[]> {
  const saved = await options.checkpoints.list();
  const unfinished = saved.filter((record) => finalStateOf(record.checkpoint) === undefined);
  const resumedIds = new Set(unfinished.map((record) => record.job.id));
  const results: JobResult[] = [];
  for (const record of unfinished) {
    results.push(await continueJob(record, options));
  }
  for (const job of jobs.filter(({ id }) => !resumedIds.has(id))) {
    results.push(await runJob(job, options));
  }
  return results;
}
