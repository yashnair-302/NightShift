import { rm } from "node:fs/promises";
import path from "node:path";
import type { AskAgent } from "./agent.ts";
import { writeFileAtomic } from "./atomic-file.ts";
import { INDEX_PAGE, REPORT_PAGE } from "./html.ts";
import { writeIndexPage, type ListedShift } from "./index-page.ts";
import { createPublicText } from "./public-text.ts";
import type { PullRequestReport } from "./pull-request-watch.ts";
import { collectFacts, readJson, RECHECK_FILE, type ReportFacts, type ReportPlace } from "./report-facts.ts";
import { writeMarkdown, type Paragraph } from "./report.ts";
import { checkParagraph, reporterData } from "./reporter.ts";
import { earlierFolders, FACTS_FILE, factsText, publicFacts, readEarlier } from "./shift-folders.ts";
import { endsWork } from "./shift-over.ts";
import { readShift } from "./shift-record.ts";
import { writeShiftPage } from "./shift-page.ts";
import { createFileStepLog, type StepLog } from "./step-log.ts";

export const REPORT_FILE = "report.md";
const PARAGRAPH_FILE = "reporter.json";
const LOGGED = { jobId: "reporter", step: "reporter", attempt: 1 } as const;

/** The shift's folder is public, so everything in it is cleaned first. */
const writePublic = (file: string, text: string): Promise<void> => writeFileAtomic(file, createPublicText()(text));

export const saveRecheck = (folder: string, time: Date, pullRequests: readonly PullRequestReport[]): Promise<void> =>
  writePublic(path.join(folder, RECHECK_FILE), `${JSON.stringify({ time: time.toISOString(), pullRequests }, null, 2)}\n`);

/** An earlier paragraph is about older facts, for example from before a restart. */
export const forgetParagraph = (folder: string): Promise<void> => rm(path.join(folder, PARAGRAPH_FILE), { force: true });

async function readParagraph(folder: string): Promise<Paragraph> {
  const { text, why } = ((await readJson(path.join(folder, PARAGRAPH_FILE))) ?? {}) as Record<string, unknown>;
  if (typeof text === "string") {
    return { text };
  }
  return { why: typeof why === "string" ? why : "it has not been asked" };
}

export interface WrittenReport {
  /** The place of `report.md`. */
  file: string;
  facts: ReportFacts;
  /** The pages that could not be written, and why. */
  problems: string[];
}

type Attempt = <T>(name: string, work: () => Promise<T>) => Promise<T | undefined>;

/** Pages are an extra, so one that fails is only noted. */
function collectProblems(): { problems: string[]; attempt: Attempt } {
  const problems: string[] = [];
  return {
    problems,
    async attempt(name, work) {
      try {
        return await work();
      } catch (error) {
        problems.push(`the page ${name}: ${(error as Error).message}`);
        return undefined;
      }
    },
  };
}

async function logProblems(folder: string, problems: readonly string[], now: ReportPlace["now"]): Promise<void> {
  const log = createFileStepLog(folder, now);
  for (const detail of problems) {
    // A folder that cannot be written to can have no line about it either; the caller still gets the problem.
    await log.write({ ...LOGGED, event: "failed", detail }).catch(() => {});
  }
}

const pageOf = (place: ReportPlace, folder: string): string => path.join(place.runsFolder, folder, REPORT_PAGE);

/** Every earlier shift for the list. One that cannot be read stays in it without facts. */
async function listEarlier(place: ReportPlace, newest: string | undefined, attempt: Attempt): Promise<ListedShift[]> {
  const shifts: ListedShift[] = [];
  for (const folder of (await attempt(INDEX_PAGE, () => earlierFolders(place.runsFolder, newest))) ?? []) {
    shifts.push({ folder, facts: await attempt(`${folder}/${REPORT_PAGE}`, () => readEarlier(place, folder)) });
  }
  return shifts;
}

const writeIndex = (place: ReportPlace, shifts: readonly ListedShift[], attempt: Attempt): Promise<void> =>
  attempt(INDEX_PAGE, () => writePublic(path.join(place.runsFolder, INDEX_PAGE), writeIndexPage(shifts)));

/** `report.md`, the page and the saved facts of the newest shift, all from the same facts. */
async function writeNewest(place: ReportPlace, attempt: Attempt): Promise<{ file: string; facts: ReportFacts }> {
  const facts = publicFacts(await collectFacts(place));
  const folder = path.join(place.runsFolder, facts.record.folder);
  const paragraph = await readParagraph(folder);
  const file = path.join(folder, REPORT_FILE);
  await writePublic(file, writeMarkdown(facts, paragraph));
  await attempt(FACTS_FILE, () => writePublic(path.join(folder, FACTS_FILE), factsText(facts)));
  await attempt(REPORT_PAGE, () => writePublic(path.join(folder, REPORT_PAGE), writeShiftPage(facts, paragraph)));
  return { file, facts };
}

/** Writes `report.md` and the page of the newest shift, and the list of all shifts, from the files on disk. */
export async function writeReport(place: ReportPlace): Promise<WrittenReport> {
  const { problems, attempt } = collectProblems();
  const { file, facts } = await writeNewest(place, attempt);
  const { folder } = facts.record;
  await writeIndex(place, [{ folder, facts }, ...(await listEarlier(place, folder, attempt))], attempt);
  await logProblems(path.dirname(file), problems, place.now);
  return { file, facts, problems };
}

/** Writes the pages of every shift again, also of those from before there were pages. Without any shift there is only the list. */
export async function writeDashboard(place: ReportPlace): Promise<{ index: string; problems: string[] }> {
  const { problems, attempt } = collectProblems();
  const newest = (await readShift(place.stateFolder)) === undefined ? undefined : await writeNewest(place, attempt);
  const folder = newest?.facts.record.folder;
  const earlier = await listEarlier(place, folder, attempt);
  for (const { folder: name, facts } of earlier) {
    if (facts !== undefined) {
      await attempt(`${name}/${REPORT_PAGE}`, async () =>
        writePublic(pageOf(place, name), writeShiftPage(facts, await readParagraph(path.join(place.runsFolder, name)))));
    }
  }
  await writeIndex(place, [...(newest === undefined ? [] : [{ folder: folder!, facts: newest.facts }]), ...earlier], attempt);
  if (newest !== undefined) {
    await logProblems(path.dirname(newest.file), problems, place.now);
  }
  return { index: path.join(place.runsFolder, INDEX_PAGE), problems };
}

export interface ReporterOptions extends ReportPlace {
  ask: AskAgent;
  log: StepLog;
  /** Why the reporter may not be asked, or undefined if it may. */
  whyNot: string | undefined;
}

/** Asks for the paragraph once, and saves it or why there is none. */
export async function askReporter({ ask, log, whyNot, ...place }: ReporterOptions): Promise<void> {
  const record = await readShift(place.stateFolder);
  const answer = async (): Promise<Paragraph> => {
    if (whyNot !== undefined) {
      return { why: whyNot };
    }
    // Cleaned like the report, so that both say the same.
    const data = createPublicText()(reporterData(await collectFacts(place)));
    try {
      return checkParagraph(await ask(data, LOGGED), data);
    } catch (error) {
      return { why: endsWork(error) ? "its model had reached a limit or was not available" : `it failed: ${(error as Error).message}` };
    }
  };
  const paragraph = await answer();
  if ("why" in paragraph) {
    await log.write({ ...LOGGED, event: "failed", detail: `no paragraph: ${paragraph.why}` });
  }
  await writePublic(path.join(place.runsFolder, record!.folder, PARAGRAPH_FILE), `${JSON.stringify(paragraph)}\n`);
}
