import { isDeepStrictEqual } from "node:util";
import { updatesOf, type Job, type PackagePlace, type PackageUpdate } from "./job.ts";
import { isPartFile, isRecipeFile, type Project } from "./project.ts";
import { countDisabledTests, countTests, findNewHiding, isInstalled, isTestFile } from "./test-words.ts";

export interface ChangedFile {
  path: string;
  /** Git's file mode after the change; 000000 for a deleted file. */
  mode: string;
}

/** Without a job, no package file may change. */
export interface PolicyContext {
  job?: Job;
  /**
   * A file before ("old") or after ("new") the change, or undefined if it does not exist there. Leave it out only
   * when there is no change yet, because the rules about the text of a file then check nothing.
   */
  readFile?: (path: string, side: "old" | "new") => Promise<string | undefined>;
  /** Names the package files of other tools than npm. Without it there are none. */
  project?: Pick<Project, "parts"> | undefined;
}

/** Files of npm and other package managers, anywhere in the repo. */
export const PACKAGE_FILE = /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/i;
/** Files that a package manager writes, so nobody reads or writes them by hand. */
export const LOCKFILES = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|composer\.lock|Gemfile\.lock|go\.sum|packages\.lock\.json)$/i;
const DELETED = "000000";
const MANIFEST = "package.json";
const LOCKFILE = "package-lock.json";
const DEPENDENCY_LISTS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];

const LINK_MODES = new Map([["120000", "a symbolic link"], ["160000", "another git repo"]]);

const FORBIDDEN_FILES = [
  /(^|\/)\.github\//i,
  /(^|\/)(sonar-project\.properties|\.sonarcloud\.properties|sonarqube\.analysis\.xml)$/i,
  /(^|\/)\.sonar[^/]*\//i,
];

/** Build and CI files can hold SonarQube settings too, next to harmless ones. */
const CONFIG_FILE = /\.(json|ya?ml|properties|xml|gradle|kts|toml|ini|cfg|conf|env)$/i;
const SONAR_SETTING = /\bsonar\.[a-z]|"sonar"\s*:|quality[-_ .]?gate/i;

/** Windows limits a command line to about 32,000 characters. */
const PATHS_PER_DIFF = 50;

async function changesSonarSetting(
  paths: readonly string[],
  diffOf: (paths: string[]) => Promise<string>,
): Promise<boolean> {
  for (let start = 0; start < paths.length; start += PATHS_PER_DIFF) {
    const diff = await diffOf(paths.slice(start, start + PATHS_PER_DIFF));
    const changedLines = diff.split("\n").filter((line) => /^[+-](?!\+\+ |-- )/.test(line));
    if (changedLines.some((line) => SONAR_SETTING.test(line))) {
      return true;
    }
  }
  return false;
}

type Manifest = Record<string, unknown>;

function readManifest(text: string | undefined): Manifest | undefined {
  try {
    const value: unknown = JSON.parse(text ?? "");
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Manifest) : undefined;
  } catch {
    return undefined;
  }
}

function listOf(manifest: Manifest, list: string): Record<string, unknown> | undefined {
  const value = manifest[list];
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

/** The manifest without the named packages, so that everything else can be compared. */
function without(manifest: Manifest, names: ReadonlySet<string>): Manifest {
  const copy: Manifest = { ...manifest };
  for (const list of DEPENDENCY_LISTS) {
    const entries = listOf(manifest, list);
    if (entries !== undefined) {
      copy[list] = Object.fromEntries(Object.entries(entries).filter(([key]) => !names.has(key)));
    }
  }
  return copy;
}

/** "^1.2.3" and "~1.2.3" ask for 1.2.3 at least. */
function versionIn(range: unknown): string | undefined {
  if (typeof range !== "string") {
    return undefined;
  }
  return range.startsWith("^") || range.startsWith("~") ? range.slice(1) : range;
}

/** Whether one package has the job's new version in every list that named it before, and in no other. */
function versionProblem({ name, to }: PackageUpdate, before: Manifest, after: Manifest): string | undefined {
  for (const list of DEPENDENCY_LISTS) {
    const old = listOf(before, list)?.[name];
    const now = listOf(after, list)?.[name];
    if ((old === undefined) !== (now === undefined)) {
      return `${name} was added to or removed from "${list}" in ${MANIFEST}`;
    }
    if (now !== undefined && versionIn(now) !== to) {
      return `${MANIFEST} asks for ${JSON.stringify(now)} of ${name} in "${list}", but the job updates it to ${to}`;
    }
  }
  return undefined;
}

/** Only the versions of the job's own packages may differ, and each must be the job's new version. */
async function manifestProblem(updates: readonly PackageUpdate[], readFile: PolicyContext["readFile"]): Promise<string | undefined> {
  const [before, after] = await Promise.all([readFile?.(MANIFEST, "old"), readFile?.(MANIFEST, "new")]).then((texts) => texts.map(readManifest));
  if (before === undefined || after === undefined) {
    return `${MANIFEST} cannot be read as JSON before and after the change`;
  }
  const names = new Set(updates.map(({ name }) => name));
  if (!isDeepStrictEqual(without(before, names), without(after, names))) {
    return `${MANIFEST} changes more than the version of ${[...names].join(", ")}`;
  }
  return updates.map((update) => versionProblem(update, before, after)).find((problem) => problem !== undefined);
}

/** An update with another tool than npm changes only the package files of its own recipe in its own folder. The tool wrote them, and no model did. */
async function placeProblem(files: readonly ChangedFile[], place: PackagePlace, { project, readFile }: PolicyContext): Promise<string | undefined> {
  const part = project?.parts.find(({ id, folder }) => id === place.recipe && folder === place.folder);
  if (part === undefined) {
    return `the package files of ${place.tool} are not known any more`;
  }
  const isPackageFile = (path: string): boolean => PACKAGE_FILE.test(path) || isRecipeFile(project!, path);
  const outside = files.find(({ path }) => isPackageFile(path) && !isPartFile(part, path));
  if (outside !== undefined) {
    return `${outside.path} was changed, but this job may only change the package files of ${place.tool}${place.folder === "" ? "" : ` in ${place.folder}`}`;
  }
  const deleted = files.find(({ path, mode }) => isPartFile(part, path) && mode === DELETED);
  if (deleted !== undefined) {
    return `${deleted.path} was deleted`;
  }
  // A tool may write a lockfile that was not there, but it never adds a list of packages.
  for (const { path } of files.filter((file) => isPartFile({ ...part, recipe: { ...part.recipe, files: part.recipe.files.slice(0, 1) } }, file.path))) {
    if (readFile !== undefined && (await readFile(path, "old")) === undefined) {
      return `the package file ${path} was added`;
    }
  }
  return undefined;
}

/** A package file may change only in a package job, and only as that job says. */
async function packageProblem(files: readonly ChangedFile[], context: PolicyContext): Promise<string | undefined> {
  const { job, readFile, project } = context;
  const place = job?.package?.kind === "update" ? job.package.place : undefined;
  if (place !== undefined) {
    return placeProblem(files, place, context);
  }
  const ofRecipe = project === undefined ? undefined : files.find(({ path }) => isRecipeFile(project, path));
  if (ofRecipe !== undefined) {
    return `${ofRecipe.path} was changed, but only a package job may change a package file`;
  }
  const changed = files.filter(({ path }) => PACKAGE_FILE.test(path));
  if (changed.length === 0) {
    return undefined;
  }
  const change = job?.package;
  const updates = job === undefined ? [] : updatesOf(job);
  const allowed: string[] = [];
  if (updates.length > 0) {
    allowed.push(MANIFEST);
  }
  if (change !== undefined) {
    allowed.push(LOCKFILE);
  }
  const outside = changed.find(({ path }) => !allowed.includes(path));
  if (outside !== undefined) {
    const rule = change === undefined
      ? "only a package job may change a package file"
      : `this job may only change ${allowed.join(" and ")} in the top folder`;
    return `${outside.path} was changed, but ${rule}`;
  }
  const deleted = changed.find(({ mode }) => mode === DELETED);
  if (deleted !== undefined) {
    return `${deleted.path} was deleted`;
  }
  return updates.length > 0 && changed.some(({ path }) => path === MANIFEST)
    ? manifestProblem(updates, readFile)
    : undefined;
}

interface ChangedText {
  path: string;
  before: string | undefined;
  /** Undefined for a deleted file. */
  after: string | undefined;
}

function testProblem({ path, before = "", after = "" }: ChangedText): string | undefined {
  const disabled = [countDisabledTests(before), countDisabledTests(after)] as const;
  if (disabled[1] > disabled[0]) {
    return `${path} disables tests with skip, only, todo or similar: ${disabled[0]} before, ${disabled[1]} now`;
  }
  const tests = [countTests(before), countTests(after)] as const;
  return tests[1] < tests[0] ? `${path} has fewer tests than before: ${tests[0]} before, ${tests[1]} now` : undefined;
}

/** Hidden issues and weaker tests. These rules hold for every job. */
async function textProblem(files: readonly ChangedFile[], readFile: NonNullable<PolicyContext["readFile"]>): Promise<string | undefined> {
  const texts: ChangedText[] = [];
  for (const { path, mode } of files.filter((file) => !LOCKFILES.test(file.path) && !isInstalled(file.path))) {
    const before = await readFile(path, "old");
    const after = mode === DELETED ? undefined : await readFile(path, "new");
    if (mode !== DELETED && after === undefined) {
      return `${path} cannot be read after the change`;
    }
    texts.push({ path, before, after });
  }
  const added = texts.filter(({ before }) => before === undefined);
  const removed = texts.filter(({ after }) => after === undefined);
  const lost = removed.find(({ path, before }) =>
    isTestFile(path) && !added.some((file) => isTestFile(file.path) && file.after === before));
  if (lost !== undefined) {
    return `the test file ${lost.path} was deleted`;
  }
  // A file that only got another name adds nothing.
  const isRenamed = (file: ChangedText): boolean => added.includes(file) && removed.some(({ before }) => before === file.after);
  for (const file of texts.filter((one) => one.after !== undefined && !isRenamed(one))) {
    const hiding = findNewHiding(file.before ?? "", file.after ?? "");
    if (hiding !== undefined) {
      return `${file.path} adds "${hiding}", which hides a problem instead of solving it`;
    }
    // Rust keeps many of its tests in the same files as the code.
    const problem = isTestFile(file.path) || file.path.endsWith(".rs") ? testProblem(file) : undefined;
    if (problem !== undefined) {
      return problem;
    }
  }
  return undefined;
}

/** Says why a change may never be committed, or returns undefined if it may. */
export async function findForbiddenChange(
  files: readonly ChangedFile[],
  diffOf: (paths: string[]) => Promise<string>,
  context: PolicyContext = {},
): Promise<string | undefined> {
  for (const { path, mode } of files) {
    if (FORBIDDEN_FILES.some((pattern) => pattern.test(path))) {
      return `a forbidden file was changed: ${path}`;
    }
    const link = LINK_MODES.get(mode);
    if (link !== undefined) {
      return `${path} is ${link}, which is not allowed`;
    }
  }
  const configFiles = files.map((file) => file.path).filter((path) => CONFIG_FILE.test(path));
  if (await changesSonarSetting(configFiles, diffOf)) {
    return "a SonarQube or quality gate setting was changed";
  }
  const problem = await packageProblem(files, context);
  return problem ?? (context.readFile === undefined ? undefined : textProblem(files, context.readFile));
}
