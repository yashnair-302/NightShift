/*
 * What the guard and the shift tell each other in the state folder. Each file has one writer, so no two of them can overwrite each
 * other: the shift writes `guard.json` while it holds the lock, the guard its own checks, and a person the stop.
 */
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { readText, writeFileAtomic } from "./atomic-file.ts";
import type { Settings } from "./settings.ts";
import { isShiftFolder } from "./shift-record.ts";

/** What tells one process from every other one, also from a later one with the same id. */
export interface ProcessMark {
  id: number;
  startedAt: string;
  command: string;
}

/** The settings without which nobody can write a report. None of them is a secret. */
export type ReportSettings = Pick<
  Settings, "targetRepo" | "githubRepo" | "baseBranch" | "sonarProjectKey" | "maxMergeFiles" | "maxMergeLines" | "gitExecutable"
>;

export interface GuardRecord {
  version: 1;
  node: string;
  script: string;
  settingsFile: string;
  root: string;
  /** The exact end time. */
  end: string;
  /** The start of the shift and the name of its folder. */
  shift: string;
  folder: string;
  process: ProcessMark;
  /** When this process took over the shift. */
  runSince: string;
  /** How often the guard has started the shift again. */
  restarts: number;
  /** Whether a scheduled task looks after the shift. Without one this file only helps the stop command. */
  hasTask: boolean;
  /** Whether SONAR_TOKEN was set. Its value is never saved. */
  hadToken: boolean;
  report: ReportSettings;
  /** A start that the guard made ended before any work, because something was not there yet. That is no crash. */
  notReady?: true;
}

/** What the guard remembers from one of its checks to the next one. */
export interface GuardChecks {
  version: 1;
  checkedAt: string | null;
  /** The time of the newest line of the log at that check. */
  lastSign: string | null;
  silentMs: number;
  /** The latest check at which the recorded process ran, and which process that was. */
  aliveAt: string | null;
  alive: string | null;
  crashes: number;
  waitUntil: string | null;
  /** The process whose end is counted already. */
  counted: string | null;
  /** When the guard started the shift, until that start is known to have worked or not. */
  startedAt: string | null;
  /** The process that the guard stopped because it hung. */
  hung: string | null;
  /** Since when the internet has been missing after the end time. */
  offlineSince: string | null;
}

export const NO_CHECKS: GuardChecks = {
  version: 1, checkedAt: null, lastSign: null, silentMs: 0, aliveAt: null, alive: null, crashes: 0, waitUntil: null, counted: null, startedAt: null,
  hung: null, offlineSince: null,
};

const GUARD_FILE = "guard.json";
const CHECKS_FILE = "guard-checks.json";
const STOP_FILE = "guard-stop.json";

const textOf = (value: object): string => `${JSON.stringify(value, null, 2)}\n`;
const isText = (value: unknown): value is string => typeof value === "string" && value !== "";
const isDate = (value: unknown): value is string => isText(value) && !Number.isNaN(Date.parse(value));
const isDateOrNull = (value: unknown): boolean => value === null || isDate(value);
const isTextOrNull = (value: unknown): boolean => value === null || isText(value);
const isCount = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) >= 0;
const isLimit = (value: unknown): boolean => value === null || isCount(value);

function isMark(value: unknown): value is ProcessMark {
  const { id, startedAt, command } = (value ?? {}) as Record<string, unknown>;
  return Number.isSafeInteger(id) && (id as number) > 0 && isDate(startedAt) && isText(command);
}

function isReportSettings(value: unknown): value is ReportSettings {
  const { targetRepo, githubRepo, baseBranch, sonarProjectKey, gitExecutable, maxMergeFiles, maxMergeLines } = (value ?? {}) as Record<string, unknown>;
  return [targetRepo, githubRepo, baseBranch, sonarProjectKey, gitExecutable].every(isText) && isLimit(maxMergeFiles) && isLimit(maxMergeLines);
}

function isGuardRecord(value: unknown): value is GuardRecord {
  const { version, node, script, settingsFile, root, end, shift, folder, process, runSince, restarts, hasTask, hadToken, report, notReady } = (value ?? {}) as Record<string, unknown>;
  return version === 1 && [node, script, settingsFile, root].every((one) => isText(one) && path.isAbsolute(one)) && isDate(end) && isDate(shift)
    && isText(folder) && isShiftFolder(folder) && isMark(process) && isDate(runSince) && isCount(restarts) && typeof hasTask === "boolean"
    && typeof hadToken === "boolean" && isReportSettings(report) && (notReady === undefined || notReady === true);
}

function isChecks(value: unknown): value is GuardChecks {
  const fields = (value ?? {}) as Record<string, unknown>;
  const dates = ["checkedAt", "lastSign", "aliveAt", "waitUntil", "startedAt", "offlineSince"];
  return fields["version"] === 1 && dates.every((name) => isDateOrNull(fields[name])) && ["alive", "counted", "hung"].every((name) => isTextOrNull(fields[name]))
    && isCount(fields["crashes"]) && typeof fields["silentMs"] === "number" && fields["silentMs"] >= 0;
}

async function readParsed(stateFolder: string, name: string): Promise<unknown> {
  try {
    return JSON.parse((await readText(path.join(stateFolder, name))) ?? "null");
  } catch {
    return undefined;
  }
}

/** Undefined if there is none or if it cannot be read. Nothing may be started or stopped from such a file. */
export async function readGuard(stateFolder: string): Promise<GuardRecord | undefined> {
  const value = await readParsed(stateFolder, GUARD_FILE);
  return isGuardRecord(value) ? value : undefined;
}

export const saveGuard = (stateFolder: string, record: GuardRecord): Promise<void> => writeFileAtomic(path.join(stateFolder, GUARD_FILE), textOf(record));

export async function readChecks(stateFolder: string): Promise<GuardChecks> {
  const value = await readParsed(stateFolder, CHECKS_FILE);
  return isChecks(value) ? value : NO_CHECKS;
}

export const saveChecks = (stateFolder: string, checks: GuardChecks): Promise<void> => writeFileAtomic(path.join(stateFolder, CHECKS_FILE), textOf(checks));

/**
 * Notes that a person stopped the shift with this start. It is done in one go, because after Ctrl+C the process may not live
 * long enough for anything that waits.
 */
export function saveStop(stateFolder: string, shift: string, now: Date): void {
  const file = path.join(stateFolder, STOP_FILE);
  const temporary = `${file}.${process.pid}.tmp`;
  mkdirSync(stateFolder, { recursive: true });
  writeFileSync(temporary, textOf({ version: 1, shift, at: now.toISOString() }));
  renameSync(temporary, file);
}

/** Whether a person stopped the shift with this start. A stop of an earlier shift says nothing about it. */
export async function isStopped(stateFolder: string, shift: string): Promise<boolean> {
  const { version, shift: stopped } = ((await readParsed(stateFolder, STOP_FILE)) ?? {}) as Record<string, unknown>;
  return version === 1 && stopped === shift;
}

export const forgetStop = (stateFolder: string): Promise<void> => rm(path.join(stateFolder, STOP_FILE), { force: true });
export const forgetChecks = (stateFolder: string): Promise<void> => rm(path.join(stateFolder, CHECKS_FILE), { force: true });

/** Removes all three files. `guard.json` goes first, because without it nothing can be started any more. */
export async function forgetGuard(stateFolder: string): Promise<void> {
  await rm(path.join(stateFolder, GUARD_FILE), { force: true });
  await forgetChecks(stateFolder);
  await forgetStop(stateFolder);
}
