import { readdir } from "node:fs/promises";
import path from "node:path";
import { unlessMissing } from "./paths.ts";
import { timelineIn } from "./log-story.ts";
import { createPublicText } from "./public-text.ts";
import { collectFacts, readJson, type ReportFacts, type ReportPlace } from "./report-facts.ts";
import { isShiftFolder, type ShiftRecord } from "./shift-record.ts";
import { readLog, type LoggedEntry } from "./step-log.ts";

/** The facts of a shift as its page shows them, so that the page can be made again after the state folder moved on. */
export const FACTS_FILE = "facts.json";
const VERSION = 1;

/** Long texts that no page shows. */
const NOT_SHOWN = new Set(["instructions", "summary", "worktreePath", "feedback", "earlierTry"]);

/** The facts as they may be published. They are cleaned before anything is written from them, so that every page says the same. */
export const publicFacts = (facts: ReportFacts): ReportFacts =>
  JSON.parse(createPublicText()(JSON.stringify(facts, (key, value: unknown) => (NOT_SHOWN.has(key) ? undefined : value)))) as ReportFacts;

export const factsText = (facts: ReportFacts): string => `${JSON.stringify({ version: VERSION, facts })}\n`;

export async function readSaved(folder: string): Promise<ReportFacts | undefined> {
  const { version, facts } = ((await readJson(path.join(folder, FACTS_FILE))) ?? {}) as { version?: unknown; facts?: Partial<ReportFacts> };
  const lists = [facts?.open, facts?.finished, facts?.troubles, facts?.timeline, facts?.mergeOrder, facts?.notKnown];
  return version === VERSION && typeof facts?.record?.start === "string" && lists.every(Array.isArray) ? (facts as ReportFacts) : undefined;
}

/** The saved timeline. If it is from before the steps of the jobs were in it, the log tells them, if it is still there. */
function timelineOf({ timeline }: ReportFacts, entries: readonly LoggedEntry[]): ReportFacts["timeline"] {
  const isOld = timeline.some(({ kind, steps }) => kind === "job" && steps === undefined);
  return isOld && entries.length > 0 ? timelineIn(entries) : timeline;
}

/** The start that a folder's name tells, such as "2026-12-22T22-00" or "2026-12-22T22-00-2", in local time. */
function startIn(name: string): string | undefined {
  const start = new Date(`${name.slice(0, 13)}:${name.slice(14, 16)}`);
  return Number.isNaN(start.getTime()) ? undefined : start.toISOString();
}

const RUNS_UNTIL = "the shift runs until ";

/** What the log tells about a shift whose own record is gone. An end time that it does not name stays empty. */
function recordFrom(name: string, start: string, entries: readonly LoggedEntry[]): ShiftRecord {
  const own = entries.filter(({ jobId, step }) => jobId === "shift" && step === "shift");
  const end = own.find(({ detail }) => detail?.startsWith(RUNS_UNTIL) === true)?.detail?.slice(RUNS_UNTIL.length);
  const last = own.findLast(({ event }) => event === "finished" || event === "restarted");
  const finish = last?.event === "finished" && last.detail?.includes(" jobs ran, ") === true ? last : undefined;
  return {
    version: 1, start, end: Number.isNaN(Date.parse(end ?? "")) ? "" : end!, finished: finish !== undefined, finishedAt: finish?.time ?? null, folder: name,
  };
}

/** The folders of all shifts but the newest, which `shift.json` names. The latest start comes first. */
export async function earlierFolders(runsFolder: string, newest: string | undefined): Promise<string[]> {
  const found = (await unlessMissing(readdir(runsFolder, { withFileTypes: true }))) ?? [];
  return found.filter((entry) => entry.isDirectory() && isShiftFolder(entry.name) && startIn(entry.name) !== undefined && entry.name !== newest)
    .map(({ name }) => name)
    .toSorted((one, other) => Date.parse(startIn(other)!) - Date.parse(startIn(one)!) || other.length - one.length || Number(other > one) - Number(other < one));
}

/** The facts of an earlier shift: as they were saved, or else from its log and the jobs that are still in the state folder. */
export async function readEarlier(place: ReportPlace, name: string): Promise<ReportFacts> {
  const folder = path.join(place.runsFolder, name);
  const [saved, entries] = [await readSaved(folder), await readLog(folder)];
  const lastSign = entries.findLast(({ jobId }) => jobId !== "reporter")?.time;
  if (saved !== undefined) {
    // It may have been saved while the shift still ran, or before groups could be split up.
    return {
      ...saved, timeline: timelineOf(saved, entries), splits: saved.splits ?? [], seenAt: (place.now?.() ?? new Date()).toISOString(),
      lastSign: lastSign ?? saved.lastSign,
    };
  }
  return publicFacts(await collectFacts(place, recordFrom(name, entries[0]?.time ?? startIn(name)!, entries)));
}
