import path from "node:path";
import { PACKAGE_FILE } from "./change-policy.ts";
import { archiveFiles, createContainerFolders, type WorkFolder } from "./container-folder.ts";
import type { ChangeReader } from "./diff.ts";
import { withoutWaiting, type WithContainer } from "./container-wait.ts";
import { ANSWER_LIMIT_MS, type Container } from "./docker.ts";
import { listFiles, type Git } from "./git.ts";
import { assertJobId, type Job } from "./job.ts";
import { lastLines } from "./outcome.ts";
import type { Change, TestRunner, Verdict } from "./ports.ts";
import type { ProgramRun } from "./program.ts";
import { isRecipeFile, NPM_PROJECT, testsOf, variablesFor, type Project } from "./project.ts";
import { SetupError } from "./setup-error.ts";
import { LONGEST_TEST_SECONDS } from "./solution.ts";
import type { StepLog } from "./step-log.ts";
import type { TestRecords } from "./test-record.ts";

export const LOCKFILE = "package-lock.json";
/** How often the packages of a job that changed none of them are installed, if that fails. */
const MOST_INSTALLS = 3;
/** The first run, and one more if it only ran out of time. */
const MOST_TIMEOUTS = 2;
const KEPT_BYTES = 1024 * 1024;
/** The reason becomes part of Tirion's task, so it must not grow without limit. */
const REASON_LINES = 60;
const REASON_CHARACTERS = 3_000;

/** Installs exactly what the lockfile says, without running any package's scripts. */
export const CLEAN_INSTALL = ["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"];

export interface TestRunnerOptions {
  container: Container;
  git: Git;
  targetRepo: string;
  /** The project folder inside the container, with its installed packages. */
  projectFolder: string;
  commands: readonly (readonly string[])[];
  timeLimitSeconds: number;
  /** Only for a commit whose lockfile is not the installed one. Its packages are installed first. */
  installTimeLimitSeconds: number;
  /** For the archive on its way to the container. */
  temporaryFolder: string;
  /** Without it, npm alone looks after the packages. */
  project?: Project;
}

export interface JobTestOptions extends TestRunnerOptions {
  changes: ChangeReader;
  records: TestRecords;
  log: StepLog;
  /** Waits for a container that is away. Without it, that is an error. */
  withContainer?: WithContainer;
}

export function describeRun(command: readonly string[], run: ProgramRun): string {
  const end = lastLines(`${run.stdout}\n${run.stderr}`, REASON_LINES, REASON_CHARACTERS);
  const result = run.timedOut ? "did not finish in time" : `failed with exit code ${run.exitCode}`;
  return `"${command.join(" ")}" ${result}. The end of its output:\n${end || "(no output)"}`;
}

/** `git archive` leaves out or rewrites files that have these attributes, so the tests would see something else. */
export async function hasArchiveAttributes(git: Git, targetRepo: string, commit: string): Promise<boolean> {
  const files = [...(await listFiles(git, targetRepo, commit)).keys()];
  for (const file of files.filter((name) => path.posix.basename(name) === ".gitattributes")) {
    if ((await git(["cat-file", "blob", `${commit}:${file}`], { cwd: targetRepo })).includes("export-")) {
      return true;
    }
  }
  return false;
}

/**
 * Whether the container's shared packages are not those of the commit. They could make its tests fail, which would say
 * nothing about the code. The packages must then be installed in a folder of its own.
 */
export async function needsInstall(
  { container, git, targetRepo, projectFolder, project = NPM_PROJECT }: Pick<TestRunnerOptions, "container" | "git" | "targetRepo" | "projectFolder" | "project">, commit: string,
): Promise<boolean> {
  if (!project.hasNpm || !(await listFiles(git, targetRepo, commit)).has(LOCKFILE)) {
    return false;
  }
  const wanted = await git(["cat-file", "blob", `${commit}:${LOCKFILE}`], { cwd: targetRepo });
  const installed = await container.exec({ command: ["cat", "--", `${projectFolder}/${LOCKFILE}`], timeLimitMs: ANSWER_LIMIT_MS });
  return installed.exitCode !== 0 || installed.stdout !== wanted;
}

export interface CommandRun {
  command: readonly string[];
  run: ProgramRun;
}

/** The run of each test command, or of the install if that failed, so that no test ran. */
export type CommandRuns = { failedInstall: ProgramRun; command: readonly string[] } | { runs: CommandRun[] };

export type CommandOptions = Pick<TestRunnerOptions, "commands" | "timeLimitSeconds" | "installTimeLimitSeconds" | "project">;

/** Whether the packages of other tools than npm must be installed in each new folder. */
const hasInstalls = ({ parts }: Project): boolean => parts.some(({ recipe }) => recipe.install.length > 0);

/** What a folder in the container needs for the project: the packages that are linked, and the variables of the recipes. */
export const folderFor = (project: Project, projectFolder: string, installsNpm: boolean) => ({
  // Other packages are installed in the folder itself, never in the shared one.
  linkPackagesFrom: installsNpm || !project.hasNpm ? null : projectFolder,
  ...(project.parts.length === 0 ? {} : { variables: (cache: string) => variablesFor(project, cache) }),
});

/**
 * Runs the test commands in a folder, all at the same time. `install` is about npm; the other tools always install first. It throws if
 * the container is the problem and not the code.
 */
export async function runTestCommands(
  options: CommandOptions, folder: WorkFolder, install: boolean, afterInstall: () => Promise<void> = async () => {},
): Promise<CommandRuns> {
  const { commands, timeLimitSeconds, installTimeLimitSeconds, project = NPM_PROJECT } = options;
  const installs = [
    ...(install ? [{ command: CLEAN_INSTALL, place: "" }] : []),
    ...project.parts.filter(({ recipe }) => recipe.install.length > 0).map((part) => ({ command: part.recipe.install, place: part.folder })),
  ];
  for (const { command, place } of installs) {
    const run = await folder.run(command, installTimeLimitSeconds * 1_000, KEPT_BYTES, place);
    if (run.exitCode !== 0) {
      await folder.assertSameContainer();
      return { failedInstall: run, command };
    }
  }
  if (installs.length > 0) {
    await afterInstall();
  }
  const tests = testsOf(project, commands.map((command) => [...command]));
  const runs = await Promise.all(tests.map(async ({ command, folder: place }) => ({ command, run: await folder.run(command, timeLimitSeconds * 1_000, KEPT_BYTES, place) })));
  const failed = runs.filter(({ run }) => run.exitCode !== 0);
  if (failed.length === 0) {
    return { runs };
  }
  await folder.assertSameContainer();
  const missing = failed.find(({ run }) => (run.exitCode === 126 || run.exitCode === 127)
    && `${run.stdout}${run.stderr}`.includes("OCI runtime exec failed"));
  if (missing !== undefined) {
    throw new SetupError(`The container cannot run "${missing.command.join(" ")}". Check "testCommands".`);
  }
  return { runs };
}

const failuresIn = (result: CommandRuns): CommandRun[] =>
  ("failedInstall" in result ? [{ command: result.command, run: result.failedInstall }] : result.runs.filter(({ run }) => run.exitCode !== 0));

const describeRuns = (failed: readonly CommandRun[]): string => failed.map(({ run, command }) => describeRun(command, run)).join("\n\n");

/** What the runs say about the change, or why nobody knows, because every failed command only ran out of time. */
function judge(result: CommandRuns): Verdict | { onlyLate: string } {
  const failed = failuresIn(result);
  if (failed.length === 0) {
    return { passed: true };
  }
  const reason = describeRuns(failed);
  if (failed.every(({ run }) => run.timedOut)) {
    return { onlyLate: reason };
  }
  return { passed: false, reason: `${"failedInstall" in result ? "The packages could not be installed." : "The tests failed."}\n\n${reason}` };
}

/** Nothing is wrong with the fix, so neither the babysitter nor Tirion is asked. */
const notInstalled = (failure: string): Verdict => ({
  passed: false, isFinal: true, inWords: "not run, because the packages could not be installed",
  reason: `the packages could not be installed in ${MOST_INSTALLS} tries, so the tests never ran, which says nothing about the fix.\n\n${failure || "A crash cut off the last try."}`,
});

const outOfTime = (reason: string): Verdict => ({
  passed: false, isFinal: true, inWords: "ran out of time",
  reason: `the tests only ran out of time, ${MOST_TIMEOUTS} times, and no command failed for another reason, so there is nothing to fix.\n\n${reason}`,
});

/** The time limit of one test run. A person may have approved more for this one job. */
function secondsFor({ approved }: Job, usual: number): number {
  return approved?.solution.kind === "time" ? Math.max(usual, Math.min(approved.solution.seconds, LONGEST_TEST_SECONDS)) : usual;
}

/** Runs the target's tests, always inside the container and never on this machine. */
export function createTestRunner(options: JobTestOptions): TestRunner {
  const { container, git, targetRepo, changes, projectFolder, temporaryFolder, records, log, withContainer = withoutWaiting, project = NPM_PROJECT } = options;
  const folders = createContainerFolders(container, temporaryFolder);

  const runInFolder = ({ job, commit }: Change, install: boolean, afterInstall?: () => Promise<void>): Promise<CommandRuns> => folders.use({
    name: job.id,
    archive: (file) => archiveFiles(git, targetRepo, commit, file),
    ...folderFor(project, projectFolder, install),
  }, (folder) => runTestCommands({ ...options, timeLimitSeconds: secondsFor(job, options.timeLimitSeconds) }, folder, install, afterInstall));

  /** The base branch asks for other packages than the shared ones. If they cannot be installed, that is not the fix's fault. */
  const runWithBasePackages = async (change: Change, installsNpm: boolean): Promise<CommandRuns | Verdict> => {
    const { id } = change.job;
    const { installs, installFailure } = await records.read(id);
    if (installs >= MOST_INSTALLS) {
      return notInstalled(installFailure);
    }
    // Saved first, so that a crash during the install counts too. What did not fail is taken back.
    await records.change(id, { installs: installs + 1 });
    const takeBack = () => records.change(id, { installs });
    let result: CommandRuns;
    try {
      result = await runInFolder(change, installsNpm, takeBack);
    } catch (error) {
      await takeBack();
      throw error;
    }
    if (!("failedInstall" in result)) {
      return result;
    }
    const failure = describeRuns(failuresIn(result));
    await records.change(id, { installFailure: failure });
    if (installs + 1 >= MOST_INSTALLS) {
      return notInstalled(failure);
    }
    throw new Error(`The packages of the base branch could not be installed, try ${installs + 1} of ${MOST_INSTALLS}. ${failure}`);
  };

  /** Tests that only ran out of time run once more. The count is on disk, so a crash gives no further run. */
  const runTests = async (change: Change, { changesNpm, changesPackages }: { changesNpm: boolean; changesPackages: boolean }, attempt: number): Promise<Verdict> => {
    const { job, commit } = change;
    for (;;) {
      const { timeouts } = await records.read(job.id);
      const earlier = timeouts?.commit === commit ? timeouts : { runs: 0, reason: "" };
      if (earlier.runs >= MOST_TIMEOUTS) {
        return outOfTime(earlier.reason);
      }
      await container.startedAt();
      const installsNpm = changesNpm || (await needsInstall(options, commit));
      const installsBase = !changesPackages && (installsNpm || hasInstalls(project));
      const result = installsBase ? await runWithBasePackages(change, installsNpm) : await runInFolder(change, installsNpm);
      const verdict = "passed" in result ? result : judge(result);
      if ("passed" in verdict) {
        return verdict;
      }
      const runs = earlier.runs + 1;
      await records.change(job.id, { timeouts: { commit, runs, reason: verdict.onlyLate } });
      await log.write({ jobId: job.id, step: "tests", attempt, event: "timeout", detail: `the tests only ran out of time, in run ${runs} of ${MOST_TIMEOUTS}` });
    }
  };

  return {
    async run(change, attempt) {
      const { job, baseCommit, commit } = change;
      assertJobId(job.id);
      const files = (await changes.files(baseCommit, commit)).map((file) => file.path);
      const changesNpm = files.some((file) => PACKAGE_FILE.test(file));
      const changesPackages = changesNpm || files.some((file) => isRecipeFile(project, file));
      // The fixer already checked this, but a package change must never reach the container unchecked.
      const forbidden = changesPackages ? await changes.forbidden(baseCommit, commit, job) : undefined;
      if (forbidden !== undefined) {
        return { passed: false, reason: `This change is not allowed: ${forbidden}.` };
      }
      if (await hasArchiveAttributes(git, targetRepo, commit)) {
        return { passed: false, isFinal: true, reason: "A .gitattributes file uses export-ignore or export-subst, so the tests would not see exactly this commit." };
      }
      return withContainer({ jobId: job.id, step: "tests", attempt }, () => runTests(change, { changesNpm, changesPackages }, attempt));
    },
  };
}
