/* Looks at everything that NightShift needs for a repository. It only reads, on this computer, on GitHub, on SonarQube Cloud and in the container. */
import { ANSWER_LIMIT_MS, createContainer, type Container } from "./docker.ts";
import type { Account, GitHub, RepoFacts } from "./github.ts";
import { PROGRAMS, type ProgramSetting } from "./programs.ts";
import type { RunProgram } from "./program.ts";
import { findMissing, findParts, isNotFound, NPM_PROJECT, programsOf, recipesOf, testsOf, type Project } from "./project.ts";
import { hasNpmLanguage, recipesFor } from "./recipes.ts";
import { suggestedKey } from "./repo-name.ts";
import type { Settings } from "./settings.ts";
import type { SonarClient } from "./sonar.ts";

export interface CheckLine {
  name: string;
  isFine: boolean;
  /** What was found, or what to do. */
  text: string;
  /** The button that helps. */
  help?: "sign in";
}

/** What a person chose on the page. Each value was checked for its characters already. */
export interface Choice {
  repo: string;
  sonarKey: string;
  container: string;
}

export type SetupGitHub = Pick<GitHub, "account" | "facts" | "languages" | "filesOf">;

export interface CheckTools {
  find: (setting: ProgramSetting) => Promise<string | undefined>;
  github: (gh: string, repo: string) => SetupGitHub;
  docker: (executable: string) => RunProgram;
  sonar: (key: string) => Pick<SonarClient, "latestAnalysis">;
}

/** Everything that a good check found, from which the settings are written. */
export interface Found {
  programs: Record<ProgramSetting, string>;
  account: Account;
  facts: RepoFacts;
  containerProjectFolder: string | undefined;
}

export interface CheckResult {
  lines: CheckLine[];
  containers: string[];
  /** Set only if every line is fine. */
  found: Found | undefined;
}

export const CONTAINER_NAME = /^[a-z\d][\w.-]{0,127}$/i;
/** Where the packages of an npm project usually are in a container. Only fixed places are looked at. */
const FIND_PACKAGES = `
for folder in "$PWD" "$HOME/work" "$HOME/app" /home/node/work /work /app /usr/src/app /workspace; do
  if [ -d "$folder/node_modules" ] && [ -f "$folder/package-lock.json" ]; then cd "$folder" && pwd -P; exit 0; fi
done
exit 1
`;
const START_DOCKER = "Start Docker Desktop and the container for the tests, then press Check again. README.md says under \"How to run it\" how a person who knows computers makes that container.";

const good = (name: string, text: string): CheckLine => ({ name, isFine: true, text });
const bad = (name: string, text: string): CheckLine => ({ name, isFine: false, text });

async function checkPrograms({ find }: CheckTools, known: Partial<Settings>): Promise<{ line: CheckLine; programs: Partial<Record<ProgramSetting, string>> }> {
  const programs: Partial<Record<ProgramSetting, string>> = {};
  const missing: string[] = [];
  for (const setting of Object.keys(PROGRAMS) as ProgramSetting[]) {
    // What the settings name already was chosen by a person.
    const place = known[setting] ?? (await find(setting));
    if (place === undefined) {
      missing.push(PROGRAMS[setting].name);
    } else {
      programs[setting] = place;
    }
  }
  return {
    programs, line: missing.length === 0 ? good("Programs", "Every program that NightShift needs is installed.")
      : bad("Programs", `Not found on this computer: ${missing.join(", ")}. Install ${missing.length === 1 ? "it" : "them"}, then open NightShift again.`),
  };
}

async function checkAccount(github: SetupGitHub): Promise<{ line: CheckLine; account?: Account }> {
  try {
    const account = await github.account();
    return { account, line: good("Sign-in to GitHub", `Signed in as ${account.login}.`) };
  } catch (error) {
    const isSignedOut = (error as Error).name === "SetupError";
    return { line: { ...bad("Sign-in to GitHub", isSignedOut ? "Nobody is signed in to GitHub. Press \"Sign in to GitHub\", follow its window, then press Check again." : "GitHub could not be reached. Look at the internet connection, then press Check again."), ...(isSignedOut ? { help: "sign in" as const } : {}) } };
  }
}

async function checkRepo(github: SetupGitHub, repo: string, { login }: Account): Promise<{ line: CheckLine; facts?: RepoFacts }> {
  const name = "Repository";
  let facts: RepoFacts;
  try {
    facts = await github.facts();
  } catch (error) {
    return { line: bad(name, isNotFound(error)
      ? `GitHub does not find ${repo}. Either the name is wrong, or it is private and ${login} may not open it. Check the name, or sign in with an account that may open it.`
      : "GitHub gave no usable answer about it. Press Check again in a moment.") };
  }
  const [owner = ""] = repo.split("/");
  if (facts.isArchived) {
    return { line: bad(name, `${repo} is archived, so nobody can change it. Choose another repository.`) };
  }
  if (!facts.canPush) {
    return { line: bad(name, `${repo} exists, but ${login} may not change it. Make a fork of it on GitHub and use that one, or ask its owner for the right to push.`) };
  }
  if (owner.toLowerCase() !== login.toLowerCase()) {
    return { line: bad(name, `${repo} belongs to ${owner}, but you are signed in as ${login}. NightShift only works on repositories of the account that is signed in.`) };
  }
  return { facts, line: good(name, `${facts.name} exists${facts.isPrivate ? ", is private" : ""}, and ${login} may change it. Its main branch is ${facts.defaultBranch}.`) };
}

/** The same as a shift finds later. Without files, nothing is downloaded for it. */
async function checkLanguages(github: SetupGitHub, branch: string, settings: Pick<Settings, "languages" | "recipes">): Promise<{ line: CheckLine; project?: Project }> {
  const name = "Languages";
  try {
    const languages = settings.languages.length > 0 ? settings.languages : Object.keys(await github.languages());
    const recipes = recipesOf(settings);
    const isNpmOnly = hasNpmLanguage(languages) && recipesFor(languages, recipes).length === 0;
    const project = isNpmOnly ? { ...NPM_PROJECT, languages } : findParts(languages, recipes, await github.filesOf(branch));
    return { project, line: languages.length === 0 ? bad(name, "The repository holds no code yet. Put your project in it first.") : good(name, `${languages.join(", ")}.`) };
  } catch {
    return { line: bad(name, "GitHub gave no usable answer about them. Press Check again in a moment.") };
  }
}

async function checkSonar(sonar: Pick<SonarClient, "latestAnalysis">, key: string): Promise<CheckLine> {
  const name = "SonarQube Cloud";
  try {
    return (await sonar.latestAnalysis()) === undefined
      ? bad(name, `The project ${key} exists, but SonarQube Cloud has not looked at its code yet. Start its analysis on sonarcloud.io, then press Check again.`)
      : good(name, `The project ${key} was found.`);
  } catch (error) {
    const { message } = error as Error;
    if (message.includes("(404)")) {
      return bad(name, `There is no project with the key ${key}. Add the repository on sonarcloud.io, or copy the right key from "Project Information" there.`);
    }
    return bad(name, message.includes("(401)") || message.includes("(403)")
      ? "This project is private. Its token is set outside of this app: a person who knows computers saves it for your Windows user under the name SONAR_TOKEN. Then open NightShift again. Never type a token on this page."
      : "SonarQube Cloud could not be reached. Press Check again in a moment.");
  }
}

async function listContainers(docker: RunProgram): Promise<string[] | undefined> {
  const run = await docker(["ps", "--format", "{{.Names}}"], { timeLimitMs: ANSWER_LIMIT_MS });
  return run.exitCode === 0 ? run.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => CONTAINER_NAME.test(line)) : undefined;
}

async function checkContainer(
  container: Pick<Container, "exec">, name: string, project: Project, settings: Pick<Settings, "testCommands" | "containerProjectFolder">,
): Promise<{ line: CheckLine; folder?: string }> {
  const missing = await findMissing(container, [...new Set([...(project.hasNpm ? ["npm"] : []), ...programsOf(project, settings.testCommands)])]);
  if (missing.length > 0) {
    return { line: bad("Container for the tests", `${name} has no ${missing.join(" and no ")}, which this project needs. Choose another container.`) };
  }
  if (!project.hasNpm) {
    return { line: good("Container for the tests", `${name} has everything that this project needs.`) };
  }
  const run = await container.exec({ command: ["sh", "-c", FIND_PACKAGES], timeLimitMs: ANSWER_LIMIT_MS });
  const folder = run.stdout.trim();
  return run.exitCode === 0 && /^\/[^\s\p{Cc}]+$/u.test(folder)
    ? { folder, line: good("Container for the tests", `${name} has the installed packages of a project.`) }
    : { line: bad("Container for the tests", `${name} does not hold the installed packages of this project. README.md says under "How to run it" how a person who knows computers puts them in.`) };
}

type UsedSettings = Pick<Settings, "languages" | "recipes" | "testCommands" | "containerProjectFolder">;

const later = (name: string, first: string): CheckLine => bad(name, `Not checked yet. ${first}`);

/** The account, the repository and its languages, each only if the one before it is fine. */
async function checkGitHub(github: SetupGitHub | undefined, repo: string, settings: UsedSettings): Promise<{ lines: CheckLine[]; account?: Account; facts?: RepoFacts; project?: Project }> {
  const waiting = later("Languages", "The repository comes first.");
  const signedIn = github === undefined ? undefined : await checkAccount(github);
  if (github === undefined || signedIn?.account === undefined) {
    return { lines: [...(signedIn === undefined ? [] : [signedIn.line]), waiting] };
  }
  const { account } = signedIn;
  const found = await checkRepo(github, repo, account);
  if (found.facts === undefined) {
    return { lines: [signedIn.line, found.line, waiting], account };
  }
  const { line, project } = await checkLanguages(github, found.facts.defaultBranch, settings);
  return { lines: [signedIn.line, found.line, line], account, facts: found.facts, ...(project === undefined ? {} : { project }) };
}

/** The running containers, and whether the chosen one fits the project. */
async function checkDocker(
  docker: RunProgram | undefined, chosen: string, project: Project | undefined, settings: UsedSettings,
): Promise<{ line: CheckLine; containers: string[]; folder?: string }> {
  const name = "Container for the tests";
  const containers = docker === undefined ? undefined : await listContainers(docker);
  if (docker === undefined || containers === undefined) {
    return { containers: [], line: bad(name, `Docker does not answer. ${START_DOCKER}`) };
  }
  if (containers.length === 0) {
    return { containers, line: bad(name, `No container is running. ${START_DOCKER}`) };
  }
  if (!containers.includes(chosen)) {
    return { containers, line: bad(name, "Choose one from the list, then press Check again.") };
  }
  return project === undefined
    ? { containers, line: later(name, "The languages come first.") }
    : { containers, ...(await checkContainer(createContainer(docker, chosen), chosen, project, settings)) };
}

/** The test commands are only shown. */
function tellTests(project: Project | undefined, { testCommands }: UsedSettings): CheckLine {
  const name = "Tests";
  if (project === undefined) {
    return later(name, "The languages come first.");
  }
  const told = testsOf(project, testCommands).map(({ command, folder }) => `${command.join(" ")}${folder === "" ? "" : ` in ${folder}`}`).join("; ");
  if (told === "") {
    return bad(name, "NightShift does not know how to test a project in these languages. A person who knows computers can name the test commands in the settings file.");
  }
  return good(name, testCommands.length === 0 ? `Run in the container with: ${told}.` : `Run in the container as the settings file says: ${told}.`);
}

/** One line for each thing that is needed. A thing that needs another one first is only looked at once that one is fine. */
export async function checkAll({ repo, sonarKey, container }: Choice, known: Partial<Settings>, tools: CheckTools): Promise<CheckResult> {
  const { line, programs } = await checkPrograms(tools, known);
  const settings: UsedSettings = { languages: known.languages ?? [], recipes: known.recipes ?? {}, testCommands: known.testCommands ?? [], containerProjectFolder: known.containerProjectFolder ?? "" };
  const { ghExecutable, dockerExecutable } = programs;
  const online = await checkGitHub(ghExecutable === undefined ? undefined : tools.github(ghExecutable, repo), repo, settings);
  const { account, facts, project } = online;
  const key = sonarKey || suggestedKey(repo);
  const sonar = await checkSonar(tools.sonar(key), key);
  const box = await checkDocker(dockerExecutable === undefined ? undefined : tools.docker(dockerExecutable), container, project, settings);
  const lines = [line, ...online.lines, sonar, box.line, tellTests(project, settings)];
  const isAll = account !== undefined && facts !== undefined && lines.every(({ isFine }) => isFine);
  return { lines, containers: box.containers, found: isAll ? { programs: programs as Record<ProgramSetting, string>, account, facts, containerProjectFolder: box.folder } : undefined };
}
