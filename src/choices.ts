import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { readText, writeFileAtomic } from "./atomic-file.ts";
import { assertJobId } from "./job.ts";
import { unlessMissing } from "./paths.ts";
import { isSolution, solutionKey, type Solution } from "./solution.ts";
import { compareText } from "./text.ts";

/** What a person answered about one solution. Only the approve command writes one, and only from a person's own answer. */
export interface SavedChoice {
  version: 1;
  /** Of exactly this job and this solution. */
  key: string;
  jobId: string;
  solution: Solution;
  /** `now` stays only until the shift that was started for it ends. */
  choice: "now" | "next" | "no";
  /** The newest base commit when the person answered, or null if it was not known. */
  base: string | null;
  /** Pull requests of other people for the same package that the person was told about and accepted. */
  despite: number[];
  at: string;
}

/** What was not used stays approved, but for the next shift. */
export async function keepForNextShift(stateFolder: string): Promise<void> {
  const choices = createChoices(stateFolder);
  for (const choice of (await choices.read()).choices.filter((one) => one.choice === "now")) {
    await choices.save({ ...choice, choice: "next" });
  }
}

export interface Choices {
  /** Every choice that can be read, and how many cannot. One that cannot be read counts as no answer. */
  read(): Promise<{ choices: SavedChoice[]; damaged: number }>;
  save(choice: SavedChoice): Promise<void>;
  remove(key: string): Promise<void>;
}

const FILE_NAME = /^([0-9a-f]{24})\.json$/;

function isChoice(value: unknown, key: string): value is SavedChoice {
  const { version, key: own, jobId, solution, choice, base, despite, at } = (value ?? {}) as Record<string, unknown>;
  try {
    assertJobId(jobId as string);
  } catch {
    return false;
  }
  return version === 1 && own === key && isSolution(solution) && solutionKey(jobId as string, solution) === key
    && ["now", "next", "no"].includes(choice as string) && (base === null || typeof base === "string")
    && Array.isArray(despite) && despite.every(Number.isSafeInteger) && typeof at === "string" && !Number.isNaN(Date.parse(at));
}

/** One file for each choice, always replaced in one move, so the approve command can save one while a shift reads the others. */
export function createChoices(stateFolder: string): Choices {
  const folder = path.join(stateFolder, "approvals");
  const fileOf = (key: string): string => path.join(folder, `${key}.json`);
  const load = async (key: string): Promise<SavedChoice | undefined> => {
    try {
      const value: unknown = JSON.parse((await readText(fileOf(key))) ?? "null");
      return isChoice(value, key) ? value : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    async read() {
      const keys = ((await unlessMissing(readdir(folder))) ?? []).flatMap((name) => FILE_NAME.exec(name)?.[1] ?? []).toSorted(compareText);
      const found = await Promise.all(keys.map(load));
      const choices = found.filter((one) => one !== undefined);
      return { choices, damaged: found.length - choices.length };
    },
    save: (choice) => writeFileAtomic(fileOf(choice.key), `${JSON.stringify(choice, null, 2)}\n`),
    remove: (key) => rm(fileOf(key), { force: true }),
  };
}
