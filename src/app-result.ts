/* What became of work that a button started. The app shows it, and it stays on disk, because the app may be closed meanwhile. */
import path from "node:path";
import { readText, writeFileAtomic } from "./atomic-file.ts";

export interface SolveResult {
  title: string;
  /** What came out of it, or null while it is not finished. */
  text: string | null;
  at: string;
}

export interface AppResults {
  version: 1;
  /** Why a shift that a button started did not begin. */
  problem: { at: string; text: string } | null;
  /** By the key of the answer. */
  solved: Record<string, SolveResult>;
}

const MOST_RESULTS = 20;
export const KEY = /^[0-9a-f]{24}$/;
const fileIn = (stateFolder: string): string => path.join(stateFolder, "app-result.json");
const isText = (value: unknown): value is string => typeof value === "string";
const fieldsOf = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {});

const isResult = (value: unknown): value is SolveResult => {
  const { title, text, at } = fieldsOf(value);
  return isText(title) && (text === null || isText(text)) && isText(at) && !Number.isNaN(Date.parse(at));
};

export async function readResults(stateFolder: string): Promise<AppResults> {
  let value: Record<string, unknown> = {};
  try {
    value = fieldsOf(JSON.parse((await readText(fileIn(stateFolder))) ?? "{}"));
  } catch {
    // Without it, only old results are gone.
  }
  const problem = fieldsOf(value["problem"]);
  const solved = Object.entries(fieldsOf(value["solved"])).filter((one): one is [string, SolveResult] => KEY.test(one[0]) && isResult(one[1]));
  return {
    version: 1, solved: Object.fromEntries(solved),
    problem: isText(problem["text"]) && isText(problem["at"]) && !Number.isNaN(Date.parse(problem["at"])) ? { at: problem["at"], text: problem["text"] } : null,
  };
}

const save = (stateFolder: string, results: AppResults): Promise<void> => {
  const newest = Object.entries(results.solved).toSorted(([, one], [, other]) => Date.parse(other.at) - Date.parse(one.at)).slice(0, MOST_RESULTS);
  return writeFileAtomic(fileIn(stateFolder), `${JSON.stringify({ ...results, solved: Object.fromEntries(newest) }, null, 2)}\n`);
};

export const saveProblem = async (stateFolder: string, problem: AppResults["problem"]): Promise<void> =>
  save(stateFolder, { ...(await readResults(stateFolder)), problem });

export async function saveSolved(stateFolder: string, key: string, result: SolveResult): Promise<void> {
  const results = await readResults(stateFolder);
  await save(stateFolder, { ...results, solved: { ...results.solved, [key]: result } });
}
