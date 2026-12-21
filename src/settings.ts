import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { createGit } from "./git.ts";
import type { Job } from "./job.ts";
import { isInside, isSamePath, realLocation, unlessMissing } from "./paths.ts";
import { SetupError } from "./setup-error.ts";

export interface Settings {
  targetRepo: string;
  worktreesFolder: string;
  baseBranch: string;
  gitExecutable: string;
  tirionExecutable: string;
  model: string;
  effort: string;
  /** How long one Tirion run may take. */
  timeLimitSeconds: number;
  /** How long to wait after a temporary problem that names no reset time. */
  waitSeconds: number;
  sonarProjectKey: string;
  /** Claude Code runs the Omega agents. */
  claudeExecutable: string;
  scoutModel: string;
  /** Who the crew's commits are by. */
  authorName: string;
  authorEmail: string;
  /** How long to wait for the quality gate of one commit. */
  gateTimeLimitSeconds: number;
}

const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const WEEK_SECONDS = 7 * 24 * 60 * 60;

/** Returns what is wrong with a value, or undefined if it is fine. */
type Check = (value: unknown) => string | undefined;

const absolutePath: Check = (value) =>
  typeof value === "string" && path.isAbsolute(value) ? undefined : "must be a full path";
/** These values become command arguments, so one that starts with a dash would be read as an option. */
const word: Check = (value) =>
  typeof value === "string" && /^[^\s-]\S*$/.test(value) ? undefined : "must be a name without spaces";
const effort: Check = (value) =>
  EFFORTS.includes(value as string) ? undefined : `must be one of ${EFFORTS.join(", ")}`;
const seconds: Check = (value) =>
  Number.isInteger(value) && (value as number) >= 1 && (value as number) <= WEEK_SECONDS
    ? undefined
    : `must be a whole number of seconds from 1 to ${WEEK_SECONDS}`;

const projectKey: Check = (value) =>
  typeof value === "string" && /^[\w.:-]+$/.test(value) ? undefined : "must be a SonarQube project key";
/** Git drops angle brackets and line breaks from a name, and refuses one without a letter or digit. */
const personName: Check = (value) =>
  typeof value === "string" && /[\p{L}\p{N}]/u.test(value) && !/[<>\p{Cc}]/u.test(value)
    ? undefined
    : "must be a name on one line, without < or >";
const emailAddress: Check = (value) =>
  typeof value === "string" && /^[^\s<>@]+@[^\s<>@]+$/.test(value) ? undefined : "must be an email address";

const CHECKS: Record<keyof Settings, Check> = {
  targetRepo: absolutePath,
  worktreesFolder: absolutePath,
  baseBranch: word,
  gitExecutable: absolutePath,
  tirionExecutable: absolutePath,
  model: word,
  effort,
  timeLimitSeconds: seconds,
  waitSeconds: seconds,
  sonarProjectKey: projectKey,
  claudeExecutable: absolutePath,
  scoutModel: word,
  authorName: personName,
  authorEmail: emailAddress,
  gateTimeLimitSeconds: seconds,
};

function problemsInFields(values: Record<string, unknown>): string[] {
  const unknown = Object.keys(values).filter((name) => !Object.hasOwn(CHECKS, name));
  const wrong = Object.entries(CHECKS).flatMap(([name, check]) => {
    const problem = values[name] === undefined ? "is missing" : check(values[name]);
    return problem === undefined ? [] : [`"${name}" ${problem}`];
  });
  return [...wrong, ...unknown.map((name) => `"${name}" is not a setting`)];
}

async function gitProblem({ gitExecutable }: Settings): Promise<string | undefined> {
  const found = await unlessMissing(stat(gitExecutable));
  if (!found?.isFile()) {
    return `"gitExecutable" was not found: ${gitExecutable}`;
  }
  try {
    const version = await createGit(gitExecutable)(["--version"], { cwd: path.dirname(gitExecutable) });
    return version.startsWith("git version ") ? undefined : `"gitExecutable" is not git: ${gitExecutable}`;
  } catch {
    return `"gitExecutable" does not run as git: ${gitExecutable}`;
  }
}

async function repoProblem({ targetRepo, baseBranch, gitExecutable }: Settings): Promise<string | undefined> {
  const git = createGit(gitExecutable);
  let top: string;
  try {
    top = (await git(["rev-parse", "--show-toplevel"], { cwd: targetRepo })).trim();
  } catch {
    return `"targetRepo" is not a git repo: ${targetRepo}`;
  }
  if (!isSamePath(await realLocation(top), await realLocation(targetRepo))) {
    return `"targetRepo" must be the top folder of the repo: ${top}`;
  }
  try {
    await git(["rev-parse", "--verify", "--quiet", `refs/heads/${baseBranch}^{commit}`], { cwd: targetRepo });
    return undefined;
  } catch {
    return `"baseBranch" does not exist in the target repo: ${baseBranch}`;
  }
}

async function folderProblem({ targetRepo, worktreesFolder }: Settings): Promise<string | undefined> {
  const [repo, folder] = await Promise.all([realLocation(targetRepo), realLocation(worktreesFolder)]);
  if (isSamePath(repo, folder) || isInside(repo, folder) || isInside(folder, repo)) {
    return `"worktreesFolder" and "targetRepo" must not contain each other`;
  }
  const found = await unlessMissing(stat(folder));
  return found === undefined || found.isDirectory() ? undefined : `"worktreesFolder" is not a folder: ${folder}`;
}

async function tirionProblem({ tirionExecutable }: Settings): Promise<string | undefined> {
  const found = await unlessMissing(stat(tirionExecutable));
  return found?.isFile() ? undefined : `"tirionExecutable" was not found: ${tirionExecutable}`;
}

async function claudeProblem({ claudeExecutable }: Settings): Promise<string | undefined> {
  const found = await unlessMissing(stat(claudeExecutable));
  if (!found?.isFile()) {
    return `"claudeExecutable" was not found: ${claudeExecutable}`;
  }
  // npm puts a claude.cmd on the PATH, which Windows can only start through a shell.
  return process.platform === "win32" && path.extname(claudeExecutable).toLowerCase() !== ".exe"
    ? `"claudeExecutable" must be claude.exe itself, not a script that starts it: ${claudeExecutable}`
    : undefined;
}

async function readObject(file: string): Promise<Record<string, unknown>> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(file, "utf8"));
  } catch (cause) {
    throw new SetupError(`Cannot read ${file}: ${(cause as Error).message}`, { cause });
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SetupError(`${file} must hold one JSON object.`);
  }
  return value as Record<string, unknown>;
}

function refuse(file: string, problems: readonly string[]): void {
  if (problems.length > 0) {
    throw new SetupError(`Settings file ${file} needs fixing:\n${problems.map((text) => `- ${text}`).join("\n")}`);
  }
}

/** Reads and checks the settings, and reports every problem it finds at once. */
export async function loadSettings(file: string): Promise<Settings> {
  const values = await readObject(file);
  refuse(file, problemsInFields(values));
  const settings = values as unknown as Settings;
  const gitTrouble = await gitProblem(settings);
  const problems = await Promise.all([
    gitTrouble,
    // Without a working git, this check would blame the repo.
    gitTrouble === undefined ? repoProblem(settings) : undefined,
    folderProblem(settings),
    tirionProblem(settings),
    claudeProblem(settings),
  ]);
  refuse(file, problems.filter((problem) => problem !== undefined));
  return settings;
}

/** Reads a job file: an object with an id, a title, instructions and perhaps `mayMergeAlone`. */
export async function loadJob(file: string): Promise<Job> {
  const { id, title, instructions, mayMergeAlone } = await readObject(file);
  for (const [name, value] of Object.entries({ id, title, instructions })) {
    if (typeof value !== "string" || value.trim() === "") {
      throw new SetupError(`Job file ${file} needs a "${name}" text.`);
    }
  }
  if (mayMergeAlone !== undefined && typeof mayMergeAlone !== "boolean") {
    throw new SetupError(`Job file ${file} needs true or false for "mayMergeAlone".`);
  }
  return { id, title, instructions, ...(mayMergeAlone === undefined ? {} : { mayMergeAlone }) } as Job;
}
