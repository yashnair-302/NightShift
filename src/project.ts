/* What a project is made of: its languages, whether npm looks after its packages, and the folders with the package files of other tools. */
import path from "node:path";
import { ANSWER_LIMIT_MS, type Container } from "./docker.ts";
import { GitHubRefusal, type GitHub } from "./github.ts";
import { hasNpmLanguage, recipesFor, recipesWith, type Recipe, type Recipes } from "./recipes.ts";
import type { Settings } from "./settings.ts";
import { SetupError } from "./setup-error.ts";
import { compareText } from "./text.ts";

/** A folder of the repo with the package files of one recipe. The top folder is "". */
export interface Part {
  id: string;
  recipe: Recipe;
  folder: string;
}

export interface Project {
  /** As GitHub or the settings name them. */
  languages: string[];
  /** Whether the npm code looks after the top folder, as it does for every npm project. */
  hasNpm: boolean;
  parts: Part[];
  /** Languages for which no package files were found, so that they get no updates. */
  withoutPackages: string[];
  /** Package files of npm outside the top folder, which nobody updates. */
  leftAlone: string[];
}

export const NPM_PROJECT: Project = { languages: [], hasNpm: true, parts: [], withoutPackages: [], leftAlone: [] };

const INSTALLED = new Set(["node_modules", "vendor", "site-packages", ".venv", "venv", "target", "bin", "obj"]);
const MANIFEST = "package.json";

/** Whether a name fits one with `*` in it, which stands for any text. */
export function fitsName(pattern: string, name: string): boolean {
  const [first = "", ...rest] = pattern.split("*");
  if (rest.length === 0) {
    return pattern === name;
  }
  const last = rest.pop()!;
  if (!name.startsWith(first) || !name.endsWith(last) || name.length < first.length + last.length) {
    return false;
  }
  const end = name.length - last.length;
  let place = first.length;
  return rest.every((part) => {
    const found = name.indexOf(part, place);
    place = found + part.length;
    return found !== -1 && place <= end;
  });
}

/** Whether a file fits a pattern such as "app/**". Two stars stand for any number of folders. */
export function fitsPath(pattern: string, file: string): boolean {
  const [parts, folders] = [pattern.split("/"), file.split("/")];
  // Which places of the file the pattern can have reached so far, so that many stars never make it slow.
  let reached = new Set([0]);
  for (const part of parts) {
    const next = new Set<number>();
    for (const place of reached) {
      if (part === "**") {
        for (let index = place; index <= folders.length; index += 1) {
          next.add(index);
        }
      } else if (place < folders.length && fitsName(part, folders[place]!)) {
        next.add(place + 1);
      }
    }
    reached = next;
  }
  return reached.has(folders.length);
}

const folderOf = (file: string): string => (file.includes("/") ? path.posix.dirname(file) : "");
const isIn = (folder: string, outer: string): boolean => outer === "" || folder === outer || folder.startsWith(`${outer}/`);
const isOwnFile = (file: string): boolean => !file.split("/").slice(0, -1).some((name) => INSTALLED.has(name));

/** Whether a file is one of the package files of a part. Those of its subfolders count if the tool treats them as one project. */
export const isPartFile = ({ recipe, folder }: Pick<Part, "recipe" | "folder">, file: string): boolean =>
  recipe.files.some((name) => fitsName(name, path.posix.basename(file))) && (recipe.takesSubfolders ? isIn(folderOf(file), folder) : folderOf(file) === folder);

/** Whether a file is a package file of any recipe of the project, wherever it is. */
export const isRecipeFile = ({ parts }: Pick<Project, "parts">, file: string): boolean =>
  parts.some(({ recipe }) => recipe.files.some((name) => fitsName(name, path.posix.basename(file))));

function foldersFor({ files, takesSubfolders }: Recipe, all: readonly string[]): string[] {
  const folders = [...new Set(all.filter((file) => fitsName(files[0]!, path.posix.basename(file))).map(folderOf))].toSorted(compareText);
  return takesSubfolders ? folders.filter((folder) => !folders.some((other) => other !== folder && isIn(folder, other))) : folders;
}

/** Where the package files of the languages are. A language without any is no error. */
export function findParts(languages: readonly string[], recipes: Recipes, files: Iterable<string>): Project {
  const all = [...files].filter(isOwnFile);
  const found = recipesFor(languages, recipes);
  // Some projects name their files only by one of the later names, such as `build.gradle.kts`.
  const parts = found.flatMap(([id, recipe]) => {
    const marker = recipe.files.find((name) => all.some((file) => fitsName(name, path.posix.basename(file))));
    const ordered = marker === undefined ? recipe : { ...recipe, files: [marker, ...recipe.files.filter((name) => name !== marker)] };
    return foldersFor(ordered, all).map((folder): Part => ({ id, recipe, folder }));
  });
  const isWithout = (name: string): boolean => {
    const own = recipesFor([name], recipes);
    return own.length > 0 && !own.some(([id]) => parts.some((part) => part.id === id));
  };
  const isNpm = hasNpmLanguage(languages);
  return {
    languages: [...languages], hasNpm: all.includes(MANIFEST), parts, withoutPackages: languages.filter(isWithout),
    leftAlone: isNpm ? all.filter((file) => file !== MANIFEST && path.posix.basename(file) === MANIFEST).toSorted(compareText) : [],
  };
}

/** Both reasons for "Not Found", because GitHub does not tell them apart. */
export const notFound = (repo: string): string =>
  `GitHub does not find ${repo}. Either the name is wrong, or it is a private repository that this account may not open. Check the name, or sign in to GitHub with an account that may open it.`;

export const isNotFound = (error: unknown): boolean => error instanceof GitHubRefusal && /HTTP 404|Not Found/i.test(error.message);

export interface FindProjectOptions {
  settings: Settings;
  /** Asked only if the settings name no language. It waits out temporary problems. */
  languages: () => ReturnType<GitHub["languages"]>;
  /** The files of the base commit. They are only read if npm alone does not settle it. */
  files: () => Promise<Iterable<string>>;
  container: Pick<Container, "exec">;
}

export const recipesOf = ({ recipes }: Pick<Settings, "recipes">): Recipes => recipesWith(recipes);

/** What an npm project names as its tests itself. */
const NPM_TEST = ["npm", "test"];

/** The test commands of the settings, else the usual ones of the package tools, each with the folder in which it runs. */
export const testsOf = ({ hasNpm = false, parts }: Partial<Pick<Project, "hasNpm">> & Pick<Project, "parts">, commands: Settings["testCommands"]): { command: string[]; folder: string }[] =>
  (commands.length > 0
    ? commands.map((command) => ({ command, folder: "" }))
    : [...(hasNpm ? [{ command: NPM_TEST, folder: "" }] : []), ...parts.map(({ recipe, folder }) => ({ command: recipe.test, folder }))]);

/** The programs that the container must have. A path such as `vendor/bin/phpunit` belongs to the project itself. */
export function programsOf({ parts }: Pick<Project, "parts">, commands: Settings["testCommands"]): string[] {
  const own = commands.map(([program = ""]) => program).filter((program) => /^[\w.+-]+$/.test(program));
  return [...new Set([...parts.flatMap(({ recipe }) => recipe.programs), ...own])];
}

export async function findMissing(container: Pick<Container, "exec">, programs: readonly string[]): Promise<string[]> {
  const missing: string[] = [];
  for (const program of programs) {
    const run = await container.exec({ command: ["sh", "-c", 'command -v -- "$1"', "nightshift-find", program], timeLimitMs: ANSWER_LIMIT_MS });
    if (run.exitCode !== 0) {
      missing.push(program);
    }
  }
  return missing;
}

async function readLanguages({ settings, languages }: Pick<FindProjectOptions, "settings" | "languages">): Promise<string[]> {
  if (settings.languages.length > 0) {
    return settings.languages;
  }
  try {
    return Object.keys(await languages());
  } catch (error) {
    throw isNotFound(error) ? new SetupError(notFound(settings.githubRepo)) : error;
  }
}

/** Finds out what the project is made of, and stops with one simple sentence if a shift could not work with it. */
export async function findProject(options: FindProjectOptions): Promise<Project> {
  const { settings, files, container } = options;
  const languages = await readLanguages(options);
  // An npm project without any other known language stays exactly as it always was.
  const isNpmOnly = hasNpmLanguage(languages) && recipesFor(languages, recipesOf(settings)).length === 0;
  const project = isNpmOnly ? { ...NPM_PROJECT, languages } : findParts(languages, recipesOf(settings), await files());
  if (testsOf(project, settings.testCommands).length === 0) {
    throw new SetupError('NightShift does not know how to test this project. Name its test commands as "testCommands" in the settings file.');
  }
  if (project.hasNpm && settings.containerProjectFolder === "") {
    throw new SetupError('This is an npm project, so the settings file needs "containerProjectFolder": the folder in the container that holds its installed packages.');
  }
  const missing = project.parts.length === 0 && project.hasNpm ? [] : await findMissing(container, programsOf(project, settings.testCommands));
  if (missing.length > 0) {
    throw new SetupError(`The container ${settings.containerName} has no ${missing.join(" and no ")}, which this project needs for its tests. Use a container that has it.`);
  }
  return project;
}

/** The variables for every command of the parts, with the run's own cache folder. */
export function variablesFor({ parts }: Pick<Project, "parts">, cache: string): Record<string, string> {
  return Object.fromEntries(parts.flatMap(({ recipe }) => Object.entries(recipe.variables).map(([name, text]) => [name, text.replaceAll("{cache}", cache)])));
}

const CODE_OF_NPM = /\.[cm]?[jt]sx?$/i;

/** Whether the project's tests are known to cover a file. For anything but npm, only the settings can say that. */
export const isCovered = ({ hasNpm, parts }: Pick<Project, "hasNpm" | "parts">, file: string): boolean =>
  (hasNpm && CODE_OF_NPM.test(file)) || parts.some(({ recipe }) => recipe.covers.some((pattern) => fitsPath(pattern, file)));

/** What the log and the report say about the languages. */
export function describeProject({ languages, hasNpm, parts, withoutPackages, leftAlone }: Project): string {
  const tools = parts.map(({ recipe, folder }) => `${recipe.tool}${folder === "" ? "" : ` in ${folder}`}`);
  const names = [...new Set(parts.map(({ recipe }) => recipe.tool))].join(", ");
  const uncovered = new Map(parts.filter(({ recipe }) => recipe.covers.length === 0).map(({ id, recipe }) => [id, recipe.languages.join(" or ")]));
  return [
    `Languages: ${languages.length === 0 ? "none known" : languages.join(", ")}.`,
    `Package tools: ${[...(hasNpm ? ["npm"] : []), ...new Set(tools)].join(", ") || "none"}.`,
    ...(withoutPackages.length === 0 ? [] : [`No package file was found for ${withoutPackages.join(", ")}, so it gets no package updates.`]),
    ...(leftAlone.length === 0 ? [] : [`npm packages are only looked after in the top folder, so these are left alone: ${leftAlone.join(", ")}.`]),
    ...(names === "" ? [] : [`Whether packages of ${names} have known security holes was not checked.`]),
    ...[...uncovered].map(([id, language]) => `Changes to ${language} wait for you, because the settings do not say which files the tests cover. To change that, name those files in the settings file under "recipes", "${id}", "covers".`),
  ].join(" ");
}
