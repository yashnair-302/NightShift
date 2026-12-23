import { readText, writeFileAtomic } from "./atomic-file.ts";
import { DamagedCheckpoint } from "./checkpoint-store.ts";
import { systemClock, type Clock } from "./clock.ts";
import type { HeldJob } from "./foreman.ts";
import { assertJobId, cleanJob, hasFineApproval, isEarlierTry, isPackageChange, isRepeatedJob, isReplacedPull, type Job } from "./job.ts";
import type { JobQueue } from "./ports.ts";
import { SetupError } from "./setup-error.ts";

const STATUSES = ["queued", "running", "finished", "skipped"] as const;
export type QueueStatus = (typeof STATUSES)[number];

export interface QueueEntry {
  job: Job;
  status: QueueStatus;
  /** Why it was skipped, or how it finished. */
  reason: string | null;
  updatedAt: string;
}

export interface PlanResult {
  queued: string[];
  /** Jobs that finished before, also in an earlier night, and are never queued again. */
  finishedBefore: string[];
}

export interface Queue extends JobQueue {
  entries(): Promise<QueueEntry[]>;
  /**
   * Puts the foreman's order in the queue. What was queued or skipped before is replaced; running and finished jobs
   * stay as they are, and a finished job is never queued again. A job whose saved state cannot be read is held back.
   */
  plan(order: readonly Job[], held: readonly HeldJob[]): Promise<PlanResult>;
  /** The running job first, so that it continues after a crash; else the first queued one. */
  next(): Promise<QueueEntry | undefined>;
  finish(jobId: string, reason: string): Promise<void>;
  skip(jobId: string, reason: string): Promise<void>;
}

export interface QueueOptions {
  file: string;
  /** Whether a job finished, also in an earlier night, as its checkpoint says. Throws a DamagedCheckpoint if nobody knows. */
  hasFinished: (jobId: string) => Promise<boolean>;
  clock?: Clock;
}

function isEntry(value: unknown): value is QueueEntry {
  const { job, status, reason, updatedAt } = (value ?? {}) as Record<string, unknown>;
  const { id, title, instructions, package: change, replaces, repeats, earlierTry } = (job ?? {}) as Record<string, unknown>;
  try {
    assertJobId(id as string);
  } catch {
    return false;
  }
  return typeof title === "string" && typeof instructions === "string" && (change === undefined || isPackageChange(change))
    && (replaces === undefined || isReplacedPull(replaces)) && (repeats === undefined || isRepeatedJob(repeats))
    && (earlierTry === undefined || isEarlierTry(earlierTry)) && hasFineApproval(job as object)
    && STATUSES.includes(status as QueueStatus) && (reason === null || typeof reason === "string") && typeof updatedAt === "string";
}

/** One file on disk, always replaced in one move, so a crash leaves the old queue or the new one. */
export function createFileQueue({ file, hasFinished, clock = systemClock }: QueueOptions): Queue {
  const load = async (): Promise<QueueEntry[]> => {
    const text = await readText(file);
    if (text === undefined) {
      return [];
    }
    const value = ((): { version?: unknown; entries?: unknown } | null => {
      try {
        return JSON.parse(text) as { version?: unknown; entries?: unknown } | null;
      } catch {
        return null;
      }
    })();
    const entries = value?.version === 1 && Array.isArray(value.entries) ? (value.entries as unknown[]) : undefined;
    if (entries === undefined || !entries.every(isEntry) || new Set(entries.map(({ job }) => job.id)).size !== entries.length) {
      throw new SetupError(`The queue file ${file} is not a version 1 queue. Move it away; finished jobs are still known from their checkpoints.`);
    }
    return entries;
  };
  const save = (entries: readonly QueueEntry[]) => writeFileAtomic(file, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`);
  const entry = (job: Job, status: QueueStatus, reason: string | null): QueueEntry =>
    ({ job: cleanJob(job), status, reason, updatedAt: clock.now().toISOString() });

  const change = async (jobId: string, status: QueueStatus, reason: string | null, job?: Job): Promise<void> => {
    const entries = await load();
    const found = entries.find((one) => one.job.id === jobId);
    const known = found?.job ?? job;
    if (known === undefined) {
      throw new Error(`Job ${jobId} is not in the queue.`);
    }
    const updated = entry(known, status, reason);
    await save(found === undefined ? [...entries, updated] : entries.map((one) => (one === found ? updated : one)));
  };

  /** Whether it finished, or why nobody can say. */
  const standingOf = async (jobId: string): Promise<boolean | string> => {
    try {
      return await hasFinished(jobId);
    } catch (error) {
      if (error instanceof DamagedCheckpoint) {
        return error.message;
      }
      throw error;
    }
  };

  return {
    entries: load,

    async plan(order, held) {
      const entries = await load();
      const stays = entries.filter(({ status }) => status === "running" || status === "finished");
      const staying = new Set(stays.map(({ job }) => job.id));
      const queued: QueueEntry[] = [];
      const skipped: QueueEntry[] = [];
      const finishedBefore: string[] = [];
      for (const { job, reason } of [...order.map((one) => ({ job: one, reason: null })), ...held]) {
        const standing = stays.some((one) => one.job.id === job.id && one.status === "finished") || (await standingOf(job.id));
        if (standing === true) {
          finishedBefore.push(job.id);
        } else if (!staying.has(job.id)) {
          const why = typeof standing === "string" ? standing : reason;
          (why === null ? queued : skipped).push(entry(job, why === null ? "queued" : "skipped", why));
        }
      }
      await save([...stays, ...queued, ...skipped]);
      return { queued: queued.map(({ job }) => job.id), finishedBefore };
    },

    async next() {
      const entries = await load();
      return entries.find(({ status }) => status === "running") ?? entries.find(({ status }) => status === "queued");
    },

    async claim(job) {
      const found = (await load()).find((one) => one.job.id === job.id);
      if (found?.status === "finished") {
        throw new Error(`Job ${job.id} already finished, so it does not run again.`);
      }
      // A repeat after a crash finds it running already.
      if (found?.status !== "running") {
        await change(job.id, "running", null, job);
      }
    },

    finish: (jobId, reason) => change(jobId, "finished", reason),
    skip: (jobId, reason) => change(jobId, "skipped", reason),
  };
}
