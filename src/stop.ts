/*
 * Stops a shift for good, because a person wants it. Nothing in here prints or needs a terminal, so a button can use it as well as
 * the stop command and Ctrl+C.
 */
import path from "node:path";
import { keepForNextShift } from "./choices.ts";
import { endGuard, isRecordedRunning, partsOf, waitForUnlock, writeLastReport } from "./guard.ts";
import { stoppedEntry } from "./guard-news.ts";
import { forgetStop, readGuard, saveStop, type GuardRecord } from "./guard-record.ts";
import type { TestSeams } from "./services.ts";
import type { ShiftProcesses } from "./shift-process.ts";
import { readShift, type ShiftRecord } from "./shift-record.ts";
import { isStateLocked } from "./state-lock.ts";
import { createFileStepLog, type StepLog } from "./step-log.ts";

/** The guard may start the shift again in the very moment in which it is stopped, so stopping looks more than once. */
const TRIES = 4;

export interface StopPlace {
  stateFolder: string;
  runsFolder: string;
  /** Without them, the ones that the shift saved are used for the report. */
  settings?: GuardRecord["report"] | undefined;
  seams?: TestSeams;
}

export type StopResult =
  /** No shift runs, and none would start by itself. */
  | { is: "nothing" }
  /** `wasRunning` is false if the shift was only waiting to be started again. */
  | { is: "stopped"; wasRunning: boolean; report: string | undefined; isOtherAtWork: boolean }
  /** Something holds the state folder, but no file says which process it is, so nothing was touched. */
  | { is: "not known" };

/** What is left to do once the shift does not run any more: the log, the answers of `approve`, the report and the task. */
export async function finishStop({ stateFolder, runsFolder, settings, seams = {} }: StopPlace, record: ShiftRecord, log?: StepLog): Promise<string | undefined> {
  const saved = (await readGuard(stateFolder))?.report;
  const own = log ?? createFileStepLog(path.join(runsFolder, record.folder), partsOf(seams).now);
  await own.write(stoppedEntry());
  await keepForNextShift(stateFolder);
  const usable = settings ?? saved;
  const report = usable === undefined ? undefined : await writeLastReport({ stateFolder, runsFolder, seams, log: own }, usable);
  await endGuard(stateFolder, seams, own);
  return report;
}

/** Stops the recorded process and any that the guard starts meanwhile. `isLocked`: something still holds the state folder. */
async function stopProcesses(stateFolder: string, processes: ShiftProcesses): Promise<{ wasRunning: boolean; isLocked: boolean }> {
  let wasRunning = false;
  for (let attempt = 1; attempt <= TRIES; attempt += 1) {
    const guard = await readGuard(stateFolder);
    if (guard !== undefined && (await isRecordedRunning(guard, false, processes))) {
      wasRunning = (await processes.stop(guard.process)) || wasRunning;
    }
    if (!(await waitForUnlock(stateFolder))) {
      return { wasRunning, isLocked: false };
    }
  }
  return { wasRunning, isLocked: true };
}

export async function stopShift(place: StopPlace): Promise<StopResult> {
  const { stateFolder, seams = {} } = place;
  const { processes, now } = partsOf(seams);
  const record = await readShift(stateFolder);
  if (record === undefined || record.finished) {
    return { is: "nothing" };
  }
  const first = await readGuard(stateFolder);
  const isWatched = first?.shift === record.start;
  if (!isWatched) {
    return { is: (await isStateLocked(stateFolder)) ? "not known" : "nothing" };
  }
  // Before anything else, so that the guard cannot start it again in between.
  saveStop(stateFolder, record.start, now());
  const { wasRunning, isLocked } = await stopProcesses(stateFolder, processes);
  // The shift may have come to its own end meanwhile.
  if ((await readShift(stateFolder))?.finished === true) {
    await forgetStop(stateFolder);
    return { is: "nothing" };
  }
  if (!wasRunning && !first.hasTask) {
    await endGuard(stateFolder, seams);
    return { is: isLocked ? "not known" : "nothing" };
  }
  return { is: "stopped", wasRunning, report: await finishStop(place, record), isOtherAtWork: isLocked };
}

/** What stopping did, in simple words. */
export function tellStop(result: StopResult): string[] {
  switch (result.is) {
    case "nothing":
      return ["No shift is running, and none is waiting to start again. There was nothing to stop."];
    case "not known":
      return ["NightShift is at work, but it is not known in which window, so nothing was stopped. Press Ctrl+C in its window."];
    default:
      return [
        result.wasRunning
          ? "The shift was stopped. It does not start again by itself."
          : "No shift was running, but one was waiting to start again. It does not start by itself any more.",
        "What was not finished is kept. A new shift goes on with it first.",
        ...(result.isOtherAtWork ? ["Another NightShift command is still at work. It was left alone."] : []),
        result.report === undefined ? "The report could not be written." : `The report is in ${result.report}`,
      ];
  }
}
