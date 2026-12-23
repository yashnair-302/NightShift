/* Everything that the app knows, read from the files on disk. All its pages are made from one such state, so two of them never disagree. */
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { readResults, type AppResults } from "./app-result.ts";
import type { Approvals, KnownCard } from "./approvals.ts";
import { createFileCheckpointStore } from "./checkpoint-store.ts";
import { readGuard } from "./guard-record.ts";
import { guardNewsIn } from "./guard-news.ts";
import type { Job } from "./job.ts";
import { readMarks, type Marks } from "./marks.ts";
import { readParagraph } from "./night-report.ts";
import { exists, unlessMissing } from "./paths.ts";
import { createFileQueue, type QueueEntry } from "./queue.ts";
import { collectFacts, type ReportFacts, type ReportPlace } from "./report-facts.ts";
import type { Paragraph } from "./report.ts";
import { describeChange } from "./sentences.ts";
import { readAutoMerge, type Settings } from "./settings.ts";
import { earlierFolders, publicFacts, readEarlier, readSaved } from "./shift-folders.ts";
import { queueFileOf, readShift, type ShiftRecord } from "./shift-record.ts";
import { createShiftWatch } from "./shift-watch.ts";
import { nameJob } from "./simple-words.ts";
import { createTally, type Spent } from "./spending.ts";
import { isStateLocked } from "./state-lock.ts";
import { readLog, type LoggedEntry } from "./step-log.ts";
import { hasWish } from "./stop-wish.ts";

/** The heartbeat comes every minute, so a longer silence is worth a word. */
export const LONGEST_SILENCE_MS = 5 * 60_000;
/** The files are not read more often than this, however many pages are open. */
const FRESH_MS = 1_000;

export interface AppPlace extends ReportPlace {
  settings: Settings;
  now: () => Date;
}

/** What goes on in a shift, from its log. */
export interface Running {
  record: ShiftRecord;
  /** What it does now, as one or two simple sentences. */
  doing: string;
  /** The job at work, its number in this shift, and since when. */
  job: { number: number; what: string; since: string } | undefined;
  done: number;
  queued: number;
  spent: Spent;
  lastSign: string;
  isSilent: boolean;
  /** A person wants it to end after the current job. */
  isEnding: boolean;
  /** It only waits for work or for its end, so no job is at work. */
  isWaiting: boolean;
}

export type Activity =
  | { is: "idle" }
  | { is: "running"; shift: Running }
  /** A button started it, and it has not shown itself yet. */
  | { is: "starting" }
  /** It stopped, and the guard starts it again. */
  | { is: "starts again"; record: ShiftRecord }
  /** Another command of NightShift is at work. */
  | { is: "busy" };

export interface ShiftInList {
  folder: string;
  facts: ReportFacts | undefined;
}

export interface AppState {
  place: AppPlace | undefined;
  /** Whether there is a settings file at all. */
  hasSettings: boolean;
  /** Why the settings cannot be used, in the words of a developer. */
  settingsProblem: string | undefined;
  autoMerge: boolean | undefined;
  activity: Activity;
  marks: Marks | undefined;
  cards: KnownCard[];
  results: AppResults;
  /** The newest first. */
  shifts: ShiftInList[];
}

export interface StateReader {
  read(): Promise<AppState>;
  /** After an action, the next look reads the files again. */
  forget(): void;
  paragraph(folder: string): Promise<Paragraph>;
  log(folder: string): Promise<LoggedEntry[]>;
}

export interface StateReaderOptions {
  settingsFile: string;
  root: string;
  loadPlace: () => Promise<AppPlace>;
  approvals: (place: AppPlace) => Pick<Approvals, "known">;
  /** Whether a button started a shift a moment ago. */
  isStarting: () => boolean;
  now: () => Date;
}

/** The newest time and the size of each file, which tell whether anything changed. */
async function marksOf(folder: string): Promise<string> {
  const found = (await unlessMissing(readdir(folder, { withFileTypes: true }))) ?? [];
  const lines = await Promise.all(found.filter((entry) => entry.isFile() && !/^(?:marks|guard|app-|stop-)/.test(entry.name)).map(async ({ name }) => {
    const file = await unlessMissing(stat(path.join(folder, name)));
    return `${name} ${file?.mtimeMs ?? 0} ${file?.size ?? 0}`;
  }));
  return lines.join("\n");
}

/** The queue of a shift, and every job that a file knows, by its id. */
export async function readJobs(stateFolder: string, record: ShiftRecord): Promise<{ queue: QueueEntry[]; jobs: Map<string, Job> }> {
  const queue = await createFileQueue({ file: path.join(stateFolder, queueFileOf(record)), hasFinished: async () => false }).entries().catch(() => []);
  const saved = await createFileCheckpointStore(stateFolder).list().catch(() => []);
  return { queue, jobs: new Map([...saved, ...queue].map(({ job }) => [job.id, job])) };
}

/** What a shift does now, as its own watch would say it, worked out from the log. */
export async function readRunning(
  record: ShiftRecord, entries: readonly LoggedEntry[], { stateFolder, now }: Pick<AppPlace, "stateFolder" | "now">,
): Promise<Running> {
  const { queue, jobs } = await readJobs(stateFolder, record);
  let time = 0;
  const watch = createShiftWatch({ write: async () => {} }, [], () => new Date(time));
  for (const entry of entries) {
    time = Date.parse(entry.time);
    await watch.log.write(entry);
  }
  // To the minute, so that the sentence does not change at every look.
  time = Math.max(time, Math.floor(now().getTime() / 60_000) * 60_000);
  const tally = createTally();
  entries.forEach((entry) => tally.add(entry));
  const lines = entries.filter(({ jobId, step, detail }) => jobId === "shift" && step === "shift" && detail?.startsWith("job ") === true);
  const last = lines.at(-1);
  const at = last?.event === "started" ? jobs.get(last.detail!.slice("job ".length)) : undefined;
  const done = queue.filter(({ status, updatedAt }) => status === "finished" && updatedAt >= record.start).length;
  const newest = entries.findLast(({ event }) => event !== "heartbeat" && event !== "setting");
  const lastSign = entries.findLast(({ event }) => event !== "guard" && event !== "setting")?.time ?? record.start;
  return {
    record, doing: watch.doing((id) => (jobs.has(id) ? nameJob(jobs.get(id)!) : undefined)), done, queued: queue.filter(({ status }) => status === "queued").length, spent: tally.spent(true), lastSign,
    job: at === undefined ? undefined : { number: done + 1, what: describeChange(at).what, since: last!.time },
    isSilent: now().getTime() - Date.parse(lastSign) > LONGEST_SILENCE_MS, isEnding: await hasWish(stateFolder, record.start),
    isWaiting: newest?.event === "waiting" || newest?.event === "cap",
  };
}

export function createStateReader(options: StateReaderOptions): StateReader {
  const { settingsFile, root, loadPlace, approvals, isStarting, now } = options;
  const [stateFolder, runsFolder] = [path.join(root, "state"), path.join(root, "runs")];
  let placeAt = "";
  let place: Promise<AppPlace> | undefined;
  let newestAt = "";
  let newest: ShiftInList | undefined;
  const old = new Map<string, { at: string; one: ShiftInList }>();
  let latest: { at: number; state: Promise<AppState> } | undefined;

  /** Loading the settings starts git, so it is only done again if the file changed. */
  const readPlace = async (): Promise<AppPlace | { problem: string }> => {
    const at = await readFile(settingsFile, "utf8").catch(() => "");
    if (place === undefined || at !== placeAt) {
      [placeAt, place] = [at, loadPlace()];
    }
    return place.catch((error: Error) => {
      // It may be a problem that goes away without a change of the file.
      place = undefined;
      return { problem: error.message };
    });
  };

  const readActivity = async (record: ShiftRecord | undefined): Promise<Activity> => {
    const isLocked = await isStateLocked(stateFolder);
    const guard = await readGuard(stateFolder);
    const entries = record === undefined ? [] : await readLog(path.join(runsFolder, record.folder));
    const isOver = record === undefined || guardNewsIn(entries)?.is === "stopped";
    // A finished shift still writes its report.
    if (isLocked && record !== undefined && !isOver && (!record.finished || guard?.shift === record.start)) {
      return { is: "running", shift: await readRunning(record, entries, { stateFolder, now }) };
    }
    if (isStarting()) {
      return { is: "starting" };
    }
    if (isLocked) {
      return { is: "busy" };
    }
    return record !== undefined && !record.finished && !isOver && guard?.hasTask === true && guard.shift === record.start ? { is: "starts again", record } : { is: "idle" };
  };

  /** The newest shift changes while it runs, so its facts are collected again as soon as a file changed. */
  const readNewest = async (found: AppPlace, folder: string): Promise<ShiftInList> => {
    const at = `${folder}\n${await marksOf(stateFolder)}\n${await marksOf(path.join(runsFolder, folder))}`;
    if (newest === undefined || newestAt !== at) {
      const facts = await collectFacts(found).then(publicFacts).catch(() => readSaved(path.join(runsFolder, folder)));
      [newestAt, newest] = [at, { folder, facts: facts ?? (newest?.folder === folder ? newest.facts : undefined) }];
    }
    return newest;
  };

  const readOld = async (found: AppPlace, folder: string): Promise<ShiftInList> => {
    const at = await marksOf(path.join(runsFolder, folder));
    const known = old.get(folder);
    if (known?.at === at) {
      return known.one;
    }
    const one = { folder, facts: await readEarlier(found, folder).catch(() => undefined) };
    old.set(folder, { at, one });
    return one;
  };

  const collect = async (): Promise<AppState> => {
    const found = await readPlace();
    const known = "problem" in found ? undefined : found;
    const record = await readShift(stateFolder).catch(() => undefined);
    const folders = await earlierFolders(runsFolder, record?.folder).catch(() => []);
    const shifts: ShiftInList[] = [];
    if (known !== undefined) {
      shifts.push(...(record === undefined ? [] : [await readNewest(known, record.folder)]));
      for (const folder of folders) {
        shifts.push(await readOld(known, folder));
      }
    }
    return {
      place: known, hasSettings: await exists(settingsFile), settingsProblem: "problem" in found ? found.problem : undefined, autoMerge: await readAutoMerge(settingsFile).catch(() => undefined),
      activity: await readActivity(record), marks: await readMarks(stateFolder), cards: known === undefined ? [] : await approvals(known).known().catch(() => []),
      results: await readResults(stateFolder), shifts,
    };
  };

  return {
    read() {
      const time = now().getTime();
      if (latest === undefined || time - latest.at >= FRESH_MS || time < latest.at) {
        const mine = { at: time, state: collect() };
        latest = mine;
        mine.state.catch(() => {
          latest = latest === mine ? undefined : latest;
        });
      }
      return latest.state;
    },
    forget() {
      latest = undefined;
    },
    paragraph: (folder) => readParagraph(path.join(runsFolder, folder)),
    log: (folder) => readLog(path.join(runsFolder, folder)),
  };
}
