import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";
import { writeFileAtomic } from "./atomic-file.ts";
import { assertJobId, type Job } from "./job.ts";
import { unlessMissing } from "./paths.ts";
import { compareText } from "./text.ts";

export interface JobRecord {
  version: 1;
  job: Job;
  /** Null until the first step has finished. */
  checkpoint: AgentWorkflowCheckpoint | null;
}

export interface CheckpointStore {
  save(record: JobRecord): Promise<void>;
  load(jobId: string): Promise<JobRecord | undefined>;
  list(): Promise<JobRecord[]>;
}

const FILE_NAME = /^job-(.+)\.json$/;

function parseRecord(text: string, file: string, jobId: string): JobRecord {
  let record: Partial<JobRecord> | null;
  try {
    record = JSON.parse(text) as Partial<JobRecord> | null;
  } catch (cause) {
    throw new Error(`Checkpoint file ${file} is not valid JSON.`, { cause });
  }
  if (record?.version !== 1 || record.job?.id !== jobId || record.checkpoint === undefined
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
    const text = await unlessMissing(readFile(file, "utf8"));
    return text === undefined ? undefined : parseRecord(text, file, jobId);
  };
  return {
    load,
    save: (record) => writeFileAtomic(fileOf(record.job.id), JSON.stringify(record)),
    async list() {
      const names = (await unlessMissing(readdir(directory))) ?? [];
      const ids = names.flatMap((name) => FILE_NAME.exec(name)?.[1] ?? []).sort(compareText);
      const records = await Promise.all(ids.map(load));
      return records.filter((record) => record !== undefined);
    },
  };
}
