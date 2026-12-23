import type { Terminal } from "./approve.ts";
import type { Clock } from "./clock.ts";
import { ContainerAway, createContainer, type Container } from "./docker.ts";
import { createGit, type Git } from "./git.ts";
import { createGitHub, GitHubRefusal, type GitHub } from "./github.ts";
import type { GuardSeams } from "./guard.ts";
import type { Timer } from "./heartbeat.ts";
import { createProgram } from "./program.ts";
import { isNotFound, notFound } from "./project.ts";
import { createRemote, type IsExpectedAddress, type Remote } from "./remote.ts";
import type { Readiness } from "./guard-decision.ts";
import type { LockState } from "./state-lock.ts";
import type { Settings } from "./settings.ts";
import { SetupError } from "./setup-error.ts";
import { createPatience, type Patiently } from "./temporary-problem.ts";

/** What only tests replace, so that they never reach the real programs. */
export interface TestSeams {
  /** Arguments that go before the program's own, to run a script instead. */
  tirionArguments?: readonly string[];
  claudeArguments?: readonly string[];
  ghArguments?: readonly string[];
  dockerArguments?: readonly string[];
  isExpectedAddress?: IsExpectedAddress;
  clock?: Clock;
  /** Makes the heartbeat beat. */
  timer?: Timer;
  /** For a run that a test only pretends to have died: its real process still lives, and would hold the real lock. */
  lockState?: LockState;
  /** Answers instead of a person. */
  terminal?: Terminal;
  /** The scheduled task, the processes and the keys of a shift that starts again by itself. */
  guard?: GuardSeams;
  /** Opens the app's address instead of the user's browser. */
  openBrowser?: (address: string) => Promise<void>;
}

export interface Services {
  git: Git;
  github: GitHub;
  remote: Remote;
  container: Container;
  patiently: Patiently;
}

/** With `endsAt`, the shift's end time, nothing here waits longer than that for a limit to reset. */
export function createServices(settings: Settings, seams: TestSeams = {}, endsAt?: Date): Services {
  const { gitExecutable, targetRepo, githubRepo, baseBranch, ghExecutable, dockerExecutable, containerName, waitSeconds } = settings;
  const { isExpectedAddress, clock } = seams;
  const git = createGit(gitExecutable);
  const gh = createProgram(ghExecutable, seams.ghArguments);
  return {
    git,
    github: createGitHub({ gh, repo: githubRepo, waitSeconds, ...(clock === undefined ? {} : { clock }) }),
    remote: createRemote({
      git, targetRepo, githubRepo, baseBranch, ...(isExpectedAddress === undefined ? {} : { isExpectedAddress }),
    }),
    container: createContainer(createProgram(dockerExecutable, seams.dockerArguments), containerName),
    patiently: createPatience(clock, endsAt),
  };
}

async function githubProblems({ githubRepo, baseBranch }: Settings, { github, patiently }: Services): Promise<string[]> {
  const login = await patiently(() => github.login());
  const isSame = (one: string, other: string) => one.toLowerCase() === other.toLowerCase();
  const owner = githubRepo.split("/")[0]!;
  const problems = isSame(login, owner) ? [] : [`"gh" is signed in as ${login}, but "githubRepo" belongs to ${owner}`];
  try {
    const { name, isArchived, canPush, defaultBranch } = await patiently(() => github.facts());
    return [
      ...problems,
      ...(isSame(name, githubRepo) ? [] : [`"githubRepo" is now called ${name}`]),
      ...(isArchived ? [`"githubRepo" is archived: ${githubRepo}`] : []),
      ...(canPush ? [] : [`${login} may not push to ${githubRepo}`]),
      ...(defaultBranch === baseBranch ? [] : [`the default branch of ${githubRepo} is ${defaultBranch}, but "baseBranch" is ${baseBranch}`]),
    ];
  } catch (error) {
    if (isNotFound(error)) {
      return [...problems, `"githubRepo" cannot be read: ${notFound(githubRepo)}`];
    }
    if (error instanceof GitHubRefusal) {
      return [...problems, `"githubRepo" cannot be read: ${error.message}`];
    }
    throw error;
  }
}

export interface ServiceProblem {
  text: string;
  /** False if it can go away by itself, such as a missing connection or a Docker that is still starting. */
  needsPerson: boolean;
}

/** Everything that a crew run would miss now, from GitHub and, unless told otherwise, from Docker. */
export async function findProblems(settings: Settings, services: Services, needsContainer = true): Promise<ServiceProblem[]> {
  const checks = await Promise.allSettled([
    githubProblems(settings, services),
    services.remote.checkAddress().then(() => []),
    ...(needsContainer ? [services.container.startedAt().then(() => [])] : []),
  ]);
  return checks.flatMap((check) => {
    if (check.status === "fulfilled") {
      return check.value.map((text) => ({ text, needsPerson: true }));
    }
    const error = check.reason as Error;
    return [{ text: error.message, needsPerson: error instanceof SetupError && !(error instanceof ContainerAway) }];
  });
}

const listProblems = (problems: readonly ServiceProblem[]): string => `The crew cannot start:\n${problems.map(({ text }) => `- ${text}`).join("\n")}`;

/** Checks everything that a crew run needs from GitHub and Docker, and reports every problem at once. */
export async function checkServices(settings: Settings, services: Services): Promise<void> {
  const problems = await findProblems(settings, services);
  if (problems.length > 0) {
    throw new SetupError(listProblems(problems));
  }
}

/** One quick look at whether a shift could start now. After the end time only GitHub is needed. */
export async function lookAtServices(settings: Settings, seams: TestSeams, isClosing: boolean): Promise<Readiness> {
  // Nothing waits here, because the guard looks again in a minute.
  const services: Services = { ...createServices(settings, seams), patiently: (work) => work() };
  const problems = await findProblems(settings, services, !isClosing);
  const forPerson = problems.filter(({ needsPerson }) => needsPerson);
  if (forPerson.length > 0) {
    return { is: "person", reason: listProblems(forPerson) };
  }
  return { is: problems.length === 0 ? "ready" : "not yet" };
}
