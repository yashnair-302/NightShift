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
import type { SeenPulls } from "./approvals.ts";
import { readMarks, type Marks } from "./marks.ts";
import { questionsIn } from "./not-solved.ts";
import type { Questions } from "./sentences.ts";
import { earlierFolders, FACTS_FILE, factsText, publicFacts, readEarlier, readSaved } from "./shift-folders.ts";
import { endsWork } from "./shift-over.ts";
import { readShift } from "./shift-record.ts";
import { writeShiftPage, type PageView } from "./shift-page.ts";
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

export async function readParagraph(folder: string): Promise<Paragraph> {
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
  /** What waits for an answer in the approve command. */
  questions: Questions;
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

/** An earlier shift asks only about its own work. */
const withQuestions = (shift: ListedShift, marks: Marks | undefined): ListedShift =>
  (shift.facts === undefined ? shift : { ...shift, questions: questionsIn(shift.facts, marks, false) });

const writeIndex = (place: ReportPlace, shifts: readonly ListedShift[], attempt: Attempt): Promise<void> =>
  attempt(INDEX_PAGE, () => writePublic(path.join(place.runsFolder, INDEX_PAGE), writeIndexPage(shifts)));

/** The pull requests that the saved facts of all shifts name, for a check of what became of them. A folder that cannot be read is left out. */
export async function findSeenPulls({ runsFolder }: Pick<ReportPlace, "runsFolder">): Promise<SeenPulls> {
  const numbers = new Set<number>();
  const replaced = new Map<number, number>();
  for (const folder of await earlierFolders(runsFolder, undefined).catch(() => [])) {
    const facts = await readSaved(path.join(runsFolder, folder)).catch(() => undefined);
    for (const { number } of facts?.open ?? []) {
      if (Number.isSafeInteger(number)) {
        numbers.add(number);
      }
    }
    for (const { outcome, number, newNumber } of facts?.rebuilds ?? []) {
      if (outcome === "replaced" && newNumber !== undefined) {
        replaced.set(number, newNumber);
      }
    }
  }
  return { numbers: [...numbers], replaced };
}

/** The page of an earlier shift again, from its saved facts and the newest marks. Its other files stay as they are. */
async function writeOldPages(place: ReportPlace, shifts: readonly ListedShift[], view: PageView, attempt: Attempt): Promise<void> {
  for (const { folder, facts } of shifts) {
    if (facts !== undefined) {
      await attempt(`${folder}/${REPORT_PAGE}`, async () =>
        writePublic(pageOf(place, folder), writeShiftPage(facts, await readParagraph(path.join(place.runsFolder, folder)), view)));
    }
  }
}

/** `report.md`, the page and the saved facts of the newest shift, all from the same facts. */
async function writeNewest(place: ReportPlace, marks: Marks | undefined, attempt: Attempt): Promise<{ file: string; facts: ReportFacts }> {
  const facts = publicFacts(await collectFacts(place));
  const folder = path.join(place.runsFolder, facts.record.folder);
  const paragraph = await readParagraph(folder);
  const file = path.join(folder, REPORT_FILE);
  await writePublic(file, writeMarkdown(facts, paragraph, marks));
  await attempt(FACTS_FILE, () => writePublic(path.join(folder, FACTS_FILE), factsText(facts)));
  await attempt(REPORT_PAGE, () => writePublic(path.join(folder, REPORT_PAGE), writeShiftPage(facts, paragraph, { marks })));
  return { file, facts };
}

/** Writes `report.md` and the page of the newest shift, the pages of all others and the list of them, from the files on disk. */
export async function writeReport(place: ReportPlace): Promise<WrittenReport> {
  const { problems, attempt } = collectProblems();
  const marks = await readMarks(place.stateFolder);
  const { file, facts } = await writeNewest(place, marks, attempt);
  const { folder } = facts.record;
  const earlier = await listEarlier(place, folder, attempt);
  await writeOldPages(place, earlier, { marks, newest: folder }, attempt);
  const questions = questionsIn(facts, marks);
  await writeIndex(place, [{ folder, facts, questions }, ...earlier.map((one) => withQuestions(one, marks))], attempt);
  await logProblems(path.dirname(file), problems, place.now);
  return { file, facts, questions, problems };
}

/** Writes the pages of every shift again, also of those from before there were pages. Without any shift there is only the list. */
export async function writeDashboard(place: ReportPlace): Promise<{ index: string; problems: string[] }> {
  if ((await readShift(place.stateFolder)) !== undefined) {
    const { problems } = await writeReport(place);
    return { index: path.join(place.runsFolder, INDEX_PAGE), problems };
  }
  const { problems, attempt } = collectProblems();
  const marks = await readMarks(place.stateFolder);
  const all = await listEarlier(place, undefined, attempt);
  // No file says which shift is the newest, so the folders do.
  const newest = all.find(({ facts }) => facts !== undefined);
  await writeOldPages(place, all.filter((one) => one === newest), { marks }, attempt);
  await writeOldPages(place, all.filter((one) => one !== newest), { marks, newest: newest?.folder }, attempt);
  await writeIndex(place, all.map((one) => withQuestions(one, marks)), attempt);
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
