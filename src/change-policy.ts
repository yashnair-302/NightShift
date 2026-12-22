import { isDeepStrictEqual } from "node:util";
import type { Job, PackageUpdate } from "./job.ts";

export interface ChangedFile {
  path: string;
  /** Git's file mode after the change; 000000 for a deleted file. */
  mode: string;
}

/** What a check of package files needs to know. Without it, no package file may change. */
export interface PolicyContext {
  job?: Job;
  /** A file before ("old") or after ("new") the change, or undefined if it does not exist there. */
  readFile?: (path: string, side: "old" | "new") => Promise<string | undefined>;
}

/** Files of npm and other package managers, anywhere in the repo. */
export const PACKAGE_FILE = /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/i;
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

/** The manifest without the named package, so that everything else can be compared. */
function without(manifest: Manifest, name: string): Manifest {
  const copy: Manifest = { ...manifest };
  for (const list of DEPENDENCY_LISTS) {
    const entries = listOf(manifest, list);
    if (entries !== undefined) {
      copy[list] = Object.fromEntries(Object.entries(entries).filter(([key]) => key !== name));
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

/** Only the named package's version may differ, and it must be the job's new version. */
async function manifestProblem({ name, to }: PackageUpdate, readFile: PolicyContext["readFile"]): Promise<string | undefined> {
  const [before, after] = await Promise.all([readFile?.(MANIFEST, "old"), readFile?.(MANIFEST, "new")]).then((texts) => texts.map(readManifest));
  if (before === undefined || after === undefined) {
    return `${MANIFEST} cannot be read as JSON before and after the change`;
  }
  if (!isDeepStrictEqual(without(before, name), without(after, name))) {
    return `${MANIFEST} changes more than the version of ${name}`;
  }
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

/** A package file may change only in a package job, and only as that job says. */
async function packageProblem(files: readonly ChangedFile[], { job, readFile }: PolicyContext): Promise<string | undefined> {
  const changed = files.filter(({ path }) => PACKAGE_FILE.test(path));
  if (changed.length === 0) {
    return undefined;
  }
  const change = job?.package;
  const allowed: string[] = [];
  if (change?.kind === "update") {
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
  const deleted = changed.find(({ mode }) => mode === "000000");
  if (deleted !== undefined) {
    return `${deleted.path} was deleted`;
  }
  return change?.kind === "update" && changed.some(({ path }) => path === MANIFEST)
    ? manifestProblem(change, readFile)
    : undefined;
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
  return packageProblem(files, context);
}
