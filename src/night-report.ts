import { rm } from "node:fs/promises";
import path from "node:path";
import type { AskAgent } from "./agent.ts";
import { writeFileAtomic } from "./atomic-file.ts";
import { createPublicText } from "./public-text.ts";
import type { PullRequestReport } from "./pull-request-watch.ts";
import { collectFacts, readJson, RECHECK_FILE, type ReportPlace } from "./report-facts.ts";
import { writeMarkdown, type Paragraph } from "./report.ts";
import { checkParagraph, reporterData } from "./reporter.ts";
import { endsWork } from "./shift-over.ts";
import { readShift } from "./shift-record.ts";
import type { StepLog } from "./step-log.ts";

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

/** Writes `report.md` of the latest shift from the files on disk, and returns its place. */
export async function writeReport(place: ReportPlace): Promise<string> {
  const facts = await collectFacts(place);
  const folder = path.join(place.runsFolder, facts.record.folder);
  const file = path.join(folder, REPORT_FILE);
  await writePublic(file, writeMarkdown(facts, await readParagraph(folder)));
  return file;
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
