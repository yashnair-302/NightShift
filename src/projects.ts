/*
 * The notes and reports of each repository stay in a folder of their own. Those of the current one are in `state` and `runs`, and those of
 * all others in `projects/<owner_name>`. A change of the repository moves whole folders. A crash in between is finished at the next start.
 */
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { readText, renameWithRetry, writeFileAtomic } from "./atomic-file.ts";
import { exists } from "./paths.ts";
import { SetupError } from "./setup-error.ts";

const PROJECTS = "projects";
const FOLDERS = ["state", "runs"];
const PROJECT_NAME = /^[a-z\d][\w.-]{0,150}$/;

/** What a change does, saved before its first step. */
interface Move {
  version: 1;
  /** The folder of the repository that is left, or null if its notes stay where they are. */
  from: string | null;
  to: string;
  /** The new text of the settings file. */
  settings: string;
  /** `out`: the old notes are moved away. `in`: those of the new repository, if there are any, are moved to their place. */
  step: "out" | "in";
}

const moveFile = (root: string): string => path.join(root, PROJECTS, "moving.json");
export const projectFolder = (root: string, name: string): string => path.join(root, PROJECTS, name);
/** The settings with which a repository was left, for when it comes back. */
export const savedSettings = (root: string, name: string): string => path.join(projectFolder(root, name), "settings.json");

function isMove(value: unknown): value is Move {
  const { version, from, to, settings, step } = (value ?? {}) as Record<string, unknown>;
  return version === 1 && (from === null || (typeof from === "string" && PROJECT_NAME.test(from))) && typeof to === "string" && PROJECT_NAME.test(to)
    && typeof settings === "string" && (step === "out" || step === "in");
}

async function moveFolders(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  for (const name of FOLDERS) {
    const [old, next] = [path.join(from, name), path.join(to, name)];
    if ((await exists(old)) && !(await exists(next))) {
      await renameWithRetry(old, next);
    }
  }
}

/** Does the steps that are left. Each can be repeated, and none ever puts two repositories together. */
async function carryOn(root: string, settingsFile: string, given: Move): Promise<void> {
  const save = (move: Move) => writeFileAtomic(moveFile(root), `${JSON.stringify(move)}\n`);
  let move = given;
  if (move.step === "out") {
    if (move.from !== null) {
      await moveFolders(root, projectFolder(root, move.from));
    }
    await writeFileAtomic(settingsFile, move.settings);
    move = { ...move, step: "in" };
    await save(move);
  }
  // Only what is missing is moved, so notes that stayed where they are stay as they are.
  await moveFolders(projectFolder(root, move.to), root);
  await rm(moveFile(root), { force: true });
}

/** Nothing may work with the notes while it is not certain whose they are. */
export async function assertNotMoving(root: string): Promise<void> {
  if (await exists(moveFile(root))) {
    throw new SetupError("The change to another repository was cut off. Open the NightShift app once, which finishes it.");
  }
}

/** Finishes a change that was cut off. A file that cannot be read is left for a person, because nobody knows what it wanted. */
export async function finishMove(root: string, settingsFile: string): Promise<void> {
  const text = await readText(moveFile(root));
  if (text === undefined) {
    return;
  }
  let move: unknown;
  try {
    move = JSON.parse(text);
  } catch {
    move = undefined;
  }
  if (!isMove(move)) {
    throw new Error(`${moveFile(root)} cannot be read, so it is not known which repository the notes in "state" belong to.`);
  }
  await carryOn(root, settingsFile, move);
}

/** Whether the notes of a repository can be put away without meeting others there. */
export async function canLeave(root: string, name: string): Promise<boolean> {
  const found = await Promise.all(FOLDERS.map(async (folder) => (await exists(path.join(root, folder))) && exists(path.join(projectFolder(root, name), folder))));
  return !found.includes(true);
}

/** Writes the new settings and, for another repository, swaps the notes. `from` is null if the repository stays the same. */
export async function changeProject(root: string, settingsFile: string, { from, to, settings }: Pick<Move, "from" | "to" | "settings">): Promise<void> {
  const move: Move = { version: 1, from, to, settings, step: "out" };
  if (!isMove(move)) {
    throw new Error("The name of a repository is not one that can be a folder.");
  }
  await writeFileAtomic(moveFile(root), `${JSON.stringify(move)}\n`);
  await carryOn(root, settingsFile, move);
}
