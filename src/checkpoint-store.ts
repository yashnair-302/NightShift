import { readdir } from "node:fs/promises";
import path from "node:path";
import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";
import { readText, writeFileAtomic } from "./atomic-file.ts";
import { assertJobId, type Job } from "./job.ts";
import { unlessMissing } from "./paths.ts";
import { compareText } from "./text.ts";

export interface JobRecord {
  version: 1;
  job: Job;
  /** Null until the first step has finished. */
  checkpoint: AgentWorkflowCheckpoint | null;
}

/**
 * The saved state of one job cannot be read. Nobody knows how far the job came, so it must not start from the
 * beginning. The file stays as it is.
 */
export class DamagedCheckpoint extends Error {
  override name = "DamagedCheckpoint";
}

export interface DamagedJob {
  jobId: string;
  reason: string;
}

export interface CheckpointStore {
  save(record: JobRecord): Promise<void>;
  /** Throws a DamagedCheckpoint if there is a file that cannot be read. */
  load(jobId: string): Promise<JobRecord | undefined>;
  /** Every job whose file can be read. */
  list(): Promise<JobRecord[]>;
  /** Every other job. */
  damaged(): Promise<DamagedJob[]>;
}

const FILE_NAME = /^job-(.+)\.json$/;

function parseRecord(text: string, file: string, jobId: string): JobRecord {
  let record: Partial<JobRecord> | null;
  try {
    record = JSON.parse(text) as Partial<JobRecord> | null;
  } catch (cause) {
    throw new Error(`Checkpoint file ${file} is not valid JSON.`, { cause });
  }
  if (record?.version !== 1 || record.job?.id !== jobId || typeof record.checkpoint !== "object"
    || typeof record.job.instructions !== "string") {
    throw new Error(`Checkpoint file ${file} is not a version 1 record of job ${jobId}.`);
  }
  return record as JobRecord;
}

/** Keeps one file per job in `directory`. */
export function createFileCheckpointStore(directory: string): CheckpointStore {
  const fileOf = (jobId: string): string => {
    assertJobId(jobId);
    return path.join(directory, `job-${jobId}.json`);
  };
  const load = async (jobId: string): Promise<JobRecord | undefined> => {
    const file = fileOf(jobId);
    try {
      const text = await readText(file);
      return text === undefined ? undefined : parseRecord(text, file, jobId);
    } catch (cause) {
      throw new DamagedCheckpoint(`its saved state cannot be read, so it is held back and not started again. ${(cause as Error).message}`, { cause });
    }
  };
  const loadAll = async (): Promise<(JobRecord | DamagedJob | undefined)[]> => {
    const names = (await unlessMissing(readdir(directory))) ?? [];
    const ids = names.flatMap((name) => FILE_NAME.exec(name)?.[1] ?? []).sort(compareText);
    return Promise.all(ids.map((jobId) => load(jobId).catch((error: unknown) => ({ jobId, reason: (error as Error).message }))));
  };
  return {
    load,
    save: (record) => writeFileAtomic(fileOf(record.job.id), JSON.stringify(record)),
    list: async () => (await loadAll()).filter((one) => one !== undefined && "job" in one),
    damaged: async () => (await loadAll()).filter((one) => one !== undefined && "reason" in one),
  };
}
