import path from "node:path";
import { readText, writeFileAtomic } from "./atomic-file.ts";
import { assertJobId } from "./job.ts";

/** What the tests of one job already used up. It is on disk, so that a crash gives nothing back. */
export interface TestRecord {
  /** Installs in the job's own folder that failed or that a crash cut off, although the job changed no package file. */
  installs: number;
  /** The end of the last failed install. */
  installFailure: string;
  /** How often every failed command only ran out of time, for one commit. */
  timeouts: { commit: string; runs: number; reason: string } | null;
}

export interface TestRecords {
  read(jobId: string): Promise<TestRecord>;
  change(jobId: string, changes: Partial<TestRecord>): Promise<void>;
}

const EMPTY: TestRecord = { installs: 0, installFailure: "", timeouts: null };

function isRecord(value: unknown): value is TestRecord {
  const { installs, installFailure, timeouts } = (value ?? {}) as Record<string, unknown>;
  const { commit, runs, reason } = (timeouts ?? {}) as Record<string, unknown>;
  return Number.isSafeInteger(installs) && typeof installFailure === "string"
    && (timeouts === null || (typeof commit === "string" && Number.isSafeInteger(runs) && typeof reason === "string"));
}

export function createTestRecords(folder: string): TestRecords {
  const fileOf = (jobId: string): string => {
    assertJobId(jobId);
    return path.join(folder, `${jobId}.json`);
  };
  const read = async (jobId: string): Promise<TestRecord> => {
    const file = fileOf(jobId);
    const text = await readText(file);
    if (text === undefined) {
      return EMPTY;
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      value = undefined;
    }
    if (!isRecord(value)) {
      throw new Error(`The file ${file} does not say how often the tests of job ${jobId} already ran.`);
    }
    return value;
  };
  return {
    read,
    change: async (jobId, changes) => writeFileAtomic(fileOf(jobId), JSON.stringify({ ...(await read(jobId)), ...changes })),
  };
}
