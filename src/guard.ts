/* Looks after a shift from the outside, so that it goes on after whatever stopped it. What to do is decided in `guard-decision.ts`. */
import { uptime } from "node:os";
import path from "node:path";
import { createGit } from "./git.ts";
import { decide, type GuardAction, type GuardFacts, type Readiness } from "./guard-decision.ts";
import { damagedEntry, gaveUpEntry, guardNewsIn, stoppedEntry } from "./guard-news.ts";
import {
  forgetChecks, forgetGuard, forgetStop, isStopped, NO_CHECKS, readChecks, readGuard, saveChecks, saveGuard, type GuardRecord, type ProcessMark,
} from "./guard-record.ts";
import { writeReport } from "./night-report.ts";
import { currentUser, systemFolder, taskName, taskXml, type TaskAccess } from "./scheduled-task.ts";
import { lookAtServices, type TestSeams } from "./services.ts";
import { loadSettings, type Settings } from "./settings.ts";
import { SetupError } from "./setup-error.ts";
import { isSameProcess, type ShiftProcesses } from "./shift-process.ts";
import { readShift, type ShiftRecord } from "./shift-record.ts";
import { isStateLocked, lockGuard } from "./state-lock.ts";
import { createFileStepLog, readLog, type StepLog, type StepLogEntry } from "./step-log.ts";
import { hasWish } from "./stop-wish.ts";
import { systemProcesses, systemTasks } from "./system.ts";
import { systemClock } from "./clock.ts";

/** What only tests replace, so that they touch no real scheduled task and no process of someone else. */
export interface GuardSeams {
  tasks?: TaskAccess;
  processes?: ShiftProcesses;
  platform?: NodeJS.Platform;
  uptimeMs?: () => number;
  /** Calls `work` at each Ctrl+C until the returned function is called. */
  onInterrupt?: (work: () => void) => () => void;
  exit?: (code: number) => void;
}

export const partsOf = ({ guard = {}, clock = systemClock }: TestSeams) => ({
  tasks: guard.tasks ?? systemTasks,
  processes: guard.processes ?? systemProcesses,
  platform: guard.platform ?? process.platform,
  uptimeMs: guard.uptimeMs ?? (() => uptime() * 1_000),
  now: () => clock.now(),
  clock,
});

const MOST_ROUNDS = 5;
const UNLOCK_TRIES = 50;
const UNLOCK_WAIT_MS = 100;

export interface BeginOptions {
  settings: Settings;
  settingsFile: string;
  stateFolder: string;
  record: ShiftRecord;
  /** A person wants a shift that does not start again by itself. */
  noGuard: boolean;
  seams: TestSeams;
  say: (line: string) => void;
}

/** The settings that a report needs, and no others. */
const reportSettings = ({ targetRepo, githubRepo, baseBranch, sonarProjectKey, maxMergeFiles, maxMergeLines, gitExecutable }: Settings): GuardRecord["report"] =>
  ({ targetRepo, githubRepo, baseBranch, sonarProjectKey, maxMergeFiles, maxMergeLines, gitExecutable });

/**
 * Saves how to find and to repeat this shift, and creates the scheduled task. Without the task the shift runs all the same, and the
 * answer is why there is none although one was wanted.
 */
export async function beginGuard({ settings, settingsFile, stateFolder, record, noGuard, seams, say }: BeginOptions): Promise<string | undefined> {
  const { tasks, processes, platform, now } = partsOf(seams);
  if (platform !== "win32") {
    say("This shift will not start again by itself if it is stopped, because that works on Windows only.");
    return undefined;
  }
  const before = await readGuard(stateFolder);
  const withoutTask = (reason: string): string => {
    say(`This shift will not start again by itself if it is stopped, because Windows did not accept the scheduled task for it: ${reason}`);
    return reason;
  };
  let mark: ProcessMark | undefined;
  try {
    mark = await processes.describe(process.pid);
  } catch {
    mark = undefined;
  }
  if (mark === undefined) {
    // A task of an earlier shift finds no file any more and removes itself.
    await forgetGuard(stateFolder);
    return withoutTask("Windows does not say which process this is");
  }
  const root = path.dirname(stateFolder);
  const guard: GuardRecord = {
    version: 1, node: process.execPath, script: path.resolve(process.argv[1] ?? ""), settingsFile: path.resolve(settingsFile), root, end: record.end,
    shift: record.start, folder: record.folder, process: mark, runSince: now().toISOString(), restarts: before?.shift === record.start ? before.restarts : 0,
    hasTask: !noGuard, hadToken: (process.env["SONAR_TOKEN"] ?? "").trim() !== "", report: reportSettings(settings),
  };
  await saveGuard(stateFolder, guard);
  await forgetChecks(stateFolder);
  await forgetStop(stateFolder);
  const name = await taskName(stateFolder);
  if (noGuard) {
    if (before?.hasTask === true) {
      await tasks.remove(name).catch(() => {});
    }
    say("This shift will not start again by itself if it is stopped, because you asked for that with --no-guard.");
    return undefined;
  }
  try {
    await tasks.create(name, taskXml({ user: currentUser(), system: systemFolder(), node: guard.node, script: guard.script, root, now: now(), end: new Date(record.end) }));
  } catch (error) {
    await saveGuard(stateFolder, { ...guard, hasTask: false });
    return withoutTask((error as Error).message);
  }
  say("If this shift is closed or crashes, it starts again by itself until its end time. To stop it for good, press Ctrl+C here or use the stop command.");
  if (guard.hadToken) {
    say("It can only start again by itself if SONAR_TOKEN is saved for your Windows user, and not only set in this window.");
  }
  return undefined;
}

/** The shift needs nobody to look after it any more. A task that Windows keeps finds no file and tries to remove itself again. */
export async function endGuard(stateFolder: string, seams: TestSeams, log?: StepLog): Promise<void> {
  const { tasks } = partsOf(seams);
  const guard = await readGuard(stateFolder);
  await forgetGuard(stateFolder);
  if (guard?.hasTask !== true) {
    return;
  }
  try {
    await tasks.remove(await taskName(stateFolder));
  } catch (error) {
    await log?.write({ jobId: "shift", step: "shift", attempt: 1, event: "failed", detail: `the scheduled task: ${(error as Error).message}` });
  }
}

/** Whether the process that `guard.json` names still runs. With the lock held, its id is enough for a first look. */
export async function isRecordedRunning(record: GuardRecord, isLocked: boolean, processes: ShiftProcesses): Promise<boolean> {
  const { process: mark } = record;
  return processes.exists(mark.id) && (isLocked || isSameProcess(mark, await processes.describe(mark.id)));
}

/** Gives a stopped process a moment to let go of the state folder. Returns whether something still holds it. */
export async function waitForUnlock(stateFolder: string): Promise<boolean> {
  for (let attempt = 0; attempt < UNLOCK_TRIES; attempt += 1) {
    if (!(await isStateLocked(stateFolder))) {
      return false;
    }
    await systemClock.sleep(UNLOCK_WAIT_MS);
  }
  return true;
}

async function findReadiness(record: GuardRecord, isClosing: boolean, seams: TestSeams): Promise<Readiness> {
  try {
    const settings = await loadSettings(record.settingsFile);
    if (record.hadToken && (process.env["SONAR_TOKEN"] ?? "").trim() === "") {
      return { is: "person", reason: "SONAR_TOKEN is not saved for your Windows user, so a shift that starts by itself does not have it." };
    }
    return await lookAtServices(settings, seams, isClosing);
  } catch (error) {
    return error instanceof SetupError ? { is: "person", reason: error.message } : { is: "not yet" };
  }
}

interface CheckPlace {
  stateFolder: string;
  runsFolder: string;
  seams: TestSeams;
  record: GuardRecord | undefined;
  /** Undefined if no file says where the log is. */
  log: StepLog | undefined;
}

/** The report of a shift whose own process is gone. One that cannot be written is only logged. */
export async function writeLastReport({ stateFolder, runsFolder, seams, log }: Omit<CheckPlace, "record">, settings: GuardRecord["report"]): Promise<string | undefined> {
  try {
    const { file } = await writeReport({ settings, stateFolder, runsFolder, git: createGit(settings.gitExecutable), now: partsOf(seams).now });
    return file;
  } catch (error) {
    await log?.write({ jobId: "shift", step: "shift", attempt: 1, event: "failed", detail: `the report: ${(error as Error).message}` });
    return undefined;
  }
}

/** The end of the guard: one line in the log unless it is there already, the report, then no task and no file. */
async function finishGuard(place: CheckPlace, news: StepLogEntry | undefined, lastNews: string | undefined): Promise<void> {
  const { stateFolder, seams, record, log } = place;
  if (news !== undefined && news.data?.["is"] !== lastNews) {
    await log?.write(news);
  }
  if (record !== undefined) {
    await writeLastReport(place, record.report);
  }
  await endGuard(stateFolder, seams, log);
  if (record === undefined) {
    // Without a readable file `endGuard` does not know that there is a task.
    await partsOf(seams).tasks.remove(await taskName(stateFolder));
  }
}

async function readFacts(place: CheckPlace, shift: ShiftRecord | undefined): Promise<{ facts: GuardFacts; lastNews: string | undefined }> {
  const { stateFolder, runsFolder, seams, record } = place;
  const { processes, uptimeMs, now } = partsOf(seams);
  const isLocked = await isStateLocked(stateFolder);
  const isRunning = record !== undefined && (await isRecordedRunning(record, isLocked, processes));
  // While it runs, the shift comes to its end by itself. If it is gone, a wish to stop it counts like a stop.
  const isStoppedByPerson = record !== undefined && ((await isStopped(stateFolder, record.shift)) || (!isRunning && !isLocked && (await hasWish(stateFolder, record.shift))));
  const entries = shift === undefined ? [] : await readLog(path.join(runsFolder, shift.folder));
  const time = now().getTime();
  return {
    facts: {
      now: time,
      record,
      isStoppedByPerson,
      isFinished: shift?.finished === true,
      isRunning,
      isLocked,
      lastSign: entries.at(-1)?.time ?? record?.runSince ?? new Date(time).toISOString(),
      bootedAt: time - uptimeMs(),
      checks: record === undefined ? NO_CHECKS : await readChecks(stateFolder),
    },
    lastNews: guardNewsIn(entries)?.is,
  };
}

const NEWS: Partial<Record<Extract<GuardAction, { do: "remove" }>["why"], StepLogEntry>> = { stopped: stoppedEntry(), damaged: damagedEntry() };

/** One check. It returns what it did last, for the tests. */
async function check(root: string, seams: TestSeams): Promise<GuardAction> {
  const [stateFolder, runsFolder] = [path.join(root, "state"), path.join(root, "runs")];
  const { processes } = partsOf(seams);
  const shift = await readShift(stateFolder).catch(() => undefined);
  const saved = await readGuard(stateFolder);
  // A file about another shift proves nothing about this one.
  const record = saved !== undefined && saved.shift === shift?.start ? saved : undefined;
  const log = shift === undefined ? undefined : createFileStepLog(path.join(runsFolder, shift.folder), partsOf(seams).now);
  const place: CheckPlace = { stateFolder, runsFolder, seams, record, log };
  const { facts: found, lastNews } = await readFacts(place, shift);
  let facts = found;
  for (let round = 1; ; round += 1) {
    const { action, checks } = decide(facts);
    if (record !== undefined && action.do !== "remove" && action.do !== "give up") {
      // Before anything is done, so that a guard that is cut off here does not count the same thing twice.
      await saveChecks(stateFolder, checks);
    }
    facts = { ...facts, checks };
    if (action.do === "stop" && round < MOST_ROUNDS) {
      await processes.stop(record!.process);
      facts = { ...facts, isRunning: false, isLocked: await waitForUnlock(stateFolder) };
    } else if (action.do === "look" && round < MOST_ROUNDS) {
      facts = { ...facts, readiness: await findReadiness(record!, action.isClosing, seams) };
    } else {
      await act(action, place, lastNews);
      return action;
    }
  }
}

async function act(action: GuardAction, place: CheckPlace, lastNews: string | undefined): Promise<void> {
  const { stateFolder, seams, record } = place;
  if (action.do === "remove") {
    await finishGuard(place, NEWS[action.why], lastNews);
  } else if (action.do === "give up") {
    await finishGuard(place, gaveUpEntry(action.why, action.reason), lastNews);
  } else if (action.do === "start" && !(await isStopped(stateFolder, record!.shift))) {
    await partsOf(seams).processes.start({ node: record!.node, args: [record!.script, "resume", record!.root], folder: record!.root });
  }
}

/** What the scheduled task runs every minute. Undefined if another check is still at work. */
export async function runGuard(root: string, seams: TestSeams = {}): Promise<GuardAction | undefined> {
  const lock = await lockGuard(path.join(root, "state"));
  if (lock === undefined) {
    return undefined;
  }
  try {
    return await check(root, seams);
  } finally {
    await lock.release();
  }
}

export const systemInterrupt = (work: () => void): (() => void) => {
  process.on("SIGINT", work);
  return () => void process.off("SIGINT", work);
};
