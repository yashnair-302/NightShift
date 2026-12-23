import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { createGit } from "./git.ts";
import { cleanJob, isPackageChange, type Job } from "./job.ts";
import { isInside, isSamePath, realLocation, unlessMissing } from "./paths.ts";
import { possibleNames, problemsInRecipes, recipesWith, type Recipe } from "./recipes.ts";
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
  babysitterModel: string;
  skepticModel: string;
  /** Who the crew's commits are by. */
  authorName: string;
  authorEmail: string;
  /** How long to wait for the quality gate and the other checks of one commit. */
  gateTimeLimitSeconds: number;
  /** The fork that the crew works on, as `owner/name`. */
  githubRepo: string;
  ghExecutable: string;
  dockerExecutable: string;
  containerName: string;
  /** Where the target and its installed packages are inside the container. */
  containerProjectFolder: string;
  /** Each command is a list of arguments. They run at the same time. Empty if the recipes say how to test. */
  testCommands: string[][];
  testTimeLimitSeconds: number;
  /** How long one npm install in the container may take. */
  installTimeLimitSeconds: number;
  /** How long the shift waits before it looks for work again when there is none. */
  idleWaitSeconds: number;
  /** The shortest time between the starts of two flaky test checks. 0 switches them off. */
  flakyCheckSeconds: number;
  /** Once the models of one shift cost this much, no new job starts. An estimate at list prices, in US dollars. */
  maxShiftUsd: number;
  /** The largest change that may merge by itself, or null for no limit. Lines are the added and the removed ones together. */
  maxMergeFiles: number | null;
  maxMergeLines: number | null;
  /** While this is false, the crew never merges anything. */
  autoMerge: boolean;
  /** Whether each shift opens one issue with its report in the fork. A file without it means false. */
  reportIssue: boolean;
  /** Whether small, safe updates share one pull request. A file without it means false. */
  groupSmallUpdates: boolean;
  /** Used instead of GitHub's answer. Empty means that GitHub is asked. */
  languages: string[];
  /** What differs from the built-in recipes, and recipes for other languages. */
  recipes: Record<string, Partial<Recipe>>;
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
const secondsOrOff: Check = (value) =>
  value === 0 || seconds(value) === undefined ? undefined : `must be 0, or a whole number of seconds up to ${WEEK_SECONDS}`;

const projectKey: Check = (value) =>
  typeof value === "string" && /^[\w.:-]+$/.test(value) ? undefined : "must be a SonarQube project key";
/** Git drops angle brackets and line breaks from a name, and refuses one without a letter or digit. */
const personName: Check = (value) =>
  typeof value === "string" && /[\p{L}\p{N}]/u.test(value) && !/[<>\p{Cc}]/u.test(value)
    ? undefined
    : "must be a name on one line, without < or >";
const emailAddress: Check = (value) =>
  typeof value === "string" && /^[^\s<>@]+@[^\s<>@]+$/.test(value) ? undefined : "must be an email address";

const repoName: Check = (value) =>
  typeof value === "string" && /^[a-z\d][a-z\d-]*\/[\w.-]+$/i.test(value) && !/(\.git|\/\.{1,2})$/i.test(value)
    ? undefined
    : 'must be a GitHub repo as "owner/name"';
const containerName: Check = (value) =>
  typeof value === "string" && /^[a-z\d][\w.-]*$/i.test(value) ? undefined : "must be the name of a container";
const containerFolder: Check = (value) =>
  typeof value === "string" && value.length > 1 && path.posix.isAbsolute(value) && path.posix.normalize(value) === value
    ? undefined
    : 'must be a full path inside the container, such as "/work/project"';
const isCommand = (value: unknown): boolean =>
  Array.isArray(value) && value.length > 0 && value.every((part) => typeof part === "string" && !part.includes("\0"))
  && word(value[0]) === undefined;
const commands: Check = (value) =>
  Array.isArray(value) && value.length > 0 && value.every(isCommand)
    ? undefined
    : 'must be a list of commands, each a list of arguments such as ["npx", "tsc"]';
const wholeNumber: Check = (value) =>
  Number.isSafeInteger(value) && (value as number) >= 1 ? undefined : "must be a whole number of at least 1";
const wholeNumberOrNone: Check = (value) =>
  value === null || wholeNumber(value) === undefined ? undefined : "must be a whole number of at least 1, or null for no limit";
const amount: Check = (value) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? undefined : "must be a number of US dollars above 0";
const yesOrNo: Check = (value) => (typeof value === "boolean" ? undefined : "must be true or false");

const names: Check = (value) =>
  Array.isArray(value) && value.every((name) => typeof name === "string" && name !== "") ? undefined : 'must be a list of names such as ["python", "typescript"]';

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
  babysitterModel: word,
  skepticModel: word,
  authorName: personName,
  authorEmail: emailAddress,
  gateTimeLimitSeconds: seconds,
  githubRepo: repoName,
  ghExecutable: absolutePath,
  dockerExecutable: absolutePath,
  containerName,
  containerProjectFolder: containerFolder,
  testCommands: commands,
  testTimeLimitSeconds: seconds,
  installTimeLimitSeconds: seconds,
  idleWaitSeconds: seconds,
  flakyCheckSeconds: secondsOrOff,
  maxShiftUsd: amount,
  maxMergeFiles: wholeNumberOrNone,
  maxMergeLines: wholeNumberOrNone,
  autoMerge: yesOrNo,
  reportIssue: yesOrNo,
  groupSmallUpdates: yesOrNo,
  languages: names,
  // Each problem in them is told on its own.
  recipes: () => undefined,
};

/** What a file may leave out: settings that came later, and those that only an npm project needs. */
const DEFAULTS = { reportIssue: false, groupSmallUpdates: false, languages: [], recipes: {}, testCommands: [], containerProjectFolder: "" };

function problemsInFields(values: Record<string, unknown>): string[] {
  const unknown = Object.keys(values).filter((name) => !Object.hasOwn(CHECKS, name));
  const wrong = Object.entries(CHECKS).flatMap(([name, check]) => {
    if (values[name] === undefined) {
      return Object.hasOwn(DEFAULTS, name) ? [] : [`"${name}" is missing`];
    }
    const problem = check(values[name]);
    return problem === undefined ? [] : [`"${name}" ${problem}`];
  });
  return [...wrong, ...problemsInLanguages(values), ...unknown.map((name) => `"${name}" is not a setting`)];
}

/** Wrong recipes, and names of languages that no recipe knows. */
function problemsInLanguages({ languages = [], recipes = {} }: Record<string, unknown>): string[] {
  const wrong = problemsInRecipes(recipes);
  if (wrong.length > 0 || names(languages) !== undefined) {
    return wrong;
  }
  const possible = possibleNames(recipesWith(recipes as Settings["recipes"]));
  return (languages as string[]).filter((name) => !possible.includes(name.toLowerCase()))
    .map((name) => `"languages" has ${JSON.stringify(name)}, which NightShift does not know. Possible names: ${possible.join(", ")}`);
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

async function repoProblem({ targetRepo, gitExecutable }: Settings): Promise<string | undefined> {
  const git = createGit(gitExecutable);
  let top: string;
  try {
    top = (await git(["rev-parse", "--show-toplevel"], { cwd: targetRepo })).trim();
  } catch {
    return `"targetRepo" is not a git repo: ${targetRepo}`;
  }
  return isSamePath(await realLocation(top), await realLocation(targetRepo))
    ? undefined
    : `"targetRepo" must be the top folder of the repo: ${top}`;
}

async function folderProblem({ targetRepo, worktreesFolder }: Settings): Promise<string | undefined> {
  const [repo, folder] = await Promise.all([realLocation(targetRepo), realLocation(worktreesFolder)]);
  if (isSamePath(repo, folder) || isInside(repo, folder) || isInside(folder, repo)) {
    return `"worktreesFolder" and "targetRepo" must not contain each other`;
  }
  const found = await unlessMissing(stat(folder));
  return found === undefined || found.isDirectory() ? undefined : `"worktreesFolder" is not a folder: ${folder}`;
}

async function programProblem(
  settings: Settings, name: "tirionExecutable" | "ghExecutable" | "dockerExecutable",
): Promise<string | undefined> {
  const found = await unlessMissing(stat(settings[name]));
  return found?.isFile() ? undefined : `"${name}" was not found: ${settings[name]}`;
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
  const settings = { ...DEFAULTS, ...values } as unknown as Settings;
  const gitTrouble = await gitProblem(settings);
  const problems = await Promise.all([
    gitTrouble,
    // Without a working git, this check would blame the repo.
    gitTrouble === undefined ? repoProblem(settings) : undefined,
    folderProblem(settings),
    programProblem(settings, "tirionExecutable"),
    programProblem(settings, "ghExecutable"),
    programProblem(settings, "dockerExecutable"),
    claudeProblem(settings),
  ]);
  refuse(file, problems.filter((problem) => problem !== undefined));
  return settings;
}

/** Reads only `autoMerge`, which may change while the crew runs. */
export async function readAutoMerge(file: string): Promise<boolean> {
  const { autoMerge } = await readObject(file);
  if (typeof autoMerge !== "boolean") {
    throw new SetupError(`Settings file ${file} needs true or false for "autoMerge".`);
  }
  return autoMerge;
}

function isIssue(value: unknown): boolean {
  const { line, message } = (value ?? {}) as Record<string, unknown>;
  return (line === null || Number.isSafeInteger(line)) && typeof message === "string";
}

/** Reads a job file: an object with an id, a title, instructions and perhaps the optional fields of a job. */
export async function loadJob(file: string): Promise<Job> {
  const values = await readObject(file);
  const { id, title, instructions, mayMergeAlone, issues, risky } = values;
  for (const [name, value] of Object.entries({ id, title, instructions })) {
    if (typeof value !== "string" || value.trim() === "") {
      throw new SetupError(`Job file ${file} needs a "${name}" text.`);
    }
  }
  for (const [name, value] of Object.entries({ mayMergeAlone, risky })) {
    if (value !== undefined && typeof value !== "boolean") {
      throw new SetupError(`Job file ${file} needs true or false for "${name}".`);
    }
  }
  if (values["package"] !== undefined && !isPackageChange(values["package"])) {
    throw new SetupError(`Job file ${file} has a "package" that is not a package update or a lockfile update.`);
  }
  if (values["replaces"] !== undefined) {
    throw new SetupError(`Job file ${file} must not have "replaces": only a shift decides which pull request a job replaces.`);
  }
  if (values["repeats"] !== undefined) {
    throw new SetupError(`Job file ${file} must not have "repeats": only a shift decides which work is done again.`);
  }
  if (values["earlierTry"] !== undefined) {
    throw new SetupError(`Job file ${file} must not have "earlierTry": only a shift knows what an earlier job tried.`);
  }
  if (values["approved"] !== undefined) {
    throw new SetupError(`Job file ${file} must not have "approved": only the approve command can approve a solution.`);
  }
  for (const name of ["file", "rule", "sonarType"]) {
    if (values[name] !== undefined && typeof values[name] !== "string") {
      throw new SetupError(`Job file ${file} needs a text for "${name}".`);
    }
  }
  if (issues !== undefined && !(Array.isArray(issues) && issues.every(isIssue))) {
    throw new SetupError(`Job file ${file} needs a list for "issues", each with a "line" and a "message".`);
  }
  return cleanJob(values as Job);
}
