import path from "node:path";
import { readText, writeFileAtomic } from "./atomic-file.ts";
import { exists } from "./paths.ts";
import { SetupError } from "./setup-error.ts";
import { lastSignIn } from "./log-story.ts";
import { readLog, type LoggedEntry } from "./step-log.ts";

/** The latest shift, as saved in `shift.json`. */
export interface ShiftRecord {
  version: 1;
  start: string;
  /** The end time that `--until` named. */
  end: string;
  finished: boolean;
  /** When it really ended, or null. */
  finishedAt: string | null;
  /** The name of its folder in `runs`. */
  folder: string;
  /** Set for a shift that works only on approved solutions. */
  only?: "approved";
}

/** The queue of such a shift is a file of its own, so that an unfinished job of a night stays where it is. */
export const queueFileOf = ({ only }: Pick<ShiftRecord, "only">): string => (only === undefined ? "queue.json" : "approved-queue.json");

export interface OpenShift {
  record: ShiftRecord;
  /** The full path of its folder. */
  folder: string;
  /** What its log already holds after a crash, else empty. */
  earlier: LoggedEntry[];
  /** How long nothing ran before this restart, or null for a new shift. */
  goneMs: number | null;
}

const fileIn = (stateFolder: string): string => path.join(stateFolder, "shift.json");
const isDate = (value: unknown): boolean => typeof value === "string" && !Number.isNaN(Date.parse(value));

/** Whether a name can be that of a shift's folder. It also becomes part of a link. */
export const isShiftFolder = (name: string): boolean => /^[\dT-]{1,40}$/.test(name);

function isRecord(value: unknown): value is ShiftRecord {
  const { version, start, end, finished, finishedAt, folder, only } = (value ?? {}) as Record<string, unknown>;
  return version === 1 && isDate(start) && isDate(end) && typeof finished === "boolean" && (finishedAt === null || isDate(finishedAt))
    && typeof folder === "string" && isShiftFolder(folder) && (only === undefined || only === "approved");
}

export async function readShift(stateFolder: string): Promise<ShiftRecord | undefined> {
  const file = fileIn(stateFolder);
  const text = await readText(file);
  if (text === undefined) {
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  if (!isRecord(value)) {
    throw new SetupError(`The shift file ${file} is not a version 1 shift. Move it away to start a new shift.`);
  }
  return value;
}

const save = (stateFolder: string, record: ShiftRecord) => writeFileAtomic(fileIn(stateFolder), `${JSON.stringify(record, null, 2)}\n`);

/** Local time, as in "2026-12-22T22-00". */
export function folderName(start: Date): string {
  const two = (value: number): string => String(value).padStart(2, "0");
  return `${start.getFullYear()}-${two(start.getMonth() + 1)}-${two(start.getDate())}T${two(start.getHours())}-${two(start.getMinutes())}`;
}

async function freeFolderName(runsFolder: string, start: Date): Promise<string> {
  const name = folderName(start);
  let free = name;
  for (let number = 2; await exists(path.join(runsFolder, free)); number += 1) {
    free = `${name}-${number}`;
  }
  return free;
}

/** Continues the unfinished shift with the same end time, or starts a new one. */
export async function openShift({ stateFolder, runsFolder, until, now, only }: {
  stateFolder: string; runsFolder: string; until: Date; now: Date; only?: ShiftRecord["only"];
}): Promise<OpenShift> {
  const saved = await readShift(stateFolder);
  if (saved !== undefined && !saved.finished && Date.parse(saved.end) === until.getTime() && saved.only === only) {
    const folder = path.join(runsFolder, saved.folder);
    const earlier = await readLog(folder);
    const lastSign = lastSignIn(earlier) ?? saved.start;
    return { record: saved, folder, earlier, goneMs: Math.max(0, now.getTime() - Date.parse(lastSign)) };
  }
  const record: ShiftRecord = {
    version: 1, start: now.toISOString(), end: until.toISOString(), finished: false, finishedAt: null, folder: await freeFolderName(runsFolder, now),
    ...(only === undefined ? {} : { only }),
  };
  await save(stateFolder, record);
  return { record, folder: path.join(runsFolder, record.folder), earlier: [], goneMs: null };
}

export async function finishShift(stateFolder: string, record: ShiftRecord, now: Date): Promise<ShiftRecord> {
  const finished = { ...record, finished: true, finishedAt: now.toISOString() };
  await save(stateFolder, finished);
  return finished;
}
