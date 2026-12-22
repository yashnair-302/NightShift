import path from "node:path";
import { PACKAGE_FILE } from "./change-policy.ts";
import { archiveFiles, createContainerFolders, type WorkFolder } from "./container-folder.ts";
import type { ChangeReader } from "./diff.ts";
import type { Container } from "./docker.ts";
import { listFiles, type Git } from "./git.ts";
import { assertJobId } from "./job.ts";
import { lastLines } from "./outcome.ts";
import type { TestRunner, Verdict } from "./ports.ts";
import type { ProgramRun } from "./program.ts";
import { SetupError } from "./setup-error.ts";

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
  changes: ChangeReader;
  /** The project folder inside the container, with its installed packages. */
  projectFolder: string;
  commands: readonly (readonly string[])[];
  timeLimitSeconds: number;
  /** Only for a commit that changes the package files, which are then installed first. */
  installTimeLimitSeconds: number;
  /** For the archive on its way to the container. */
  temporaryFolder: string;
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

export interface CommandRun {
  command: readonly string[];
  run: ProgramRun;
}

/** The run of each test command, or of the install if that failed, so that no test ran. */
export type CommandRuns = { failedInstall: ProgramRun } | { runs: CommandRun[] };

export type CommandOptions = Pick<TestRunnerOptions, "container" | "commands" | "timeLimitSeconds" | "installTimeLimitSeconds">;

/** Runs the test commands in a folder, all at the same time. It throws if the container is the problem and not the code. */
export async function runTestCommands(options: CommandOptions, folder: WorkFolder, install: boolean): Promise<CommandRuns> {
  const { container, commands, timeLimitSeconds, installTimeLimitSeconds } = options;
  const startedAt = await container.startedAt();
  /** A container that went away also ends the commands, but that says nothing about the code. */
  const assertSameContainer = async (): Promise<void> => {
    if ((await container.startedAt()) !== startedAt) {
      throw new Error("The container was restarted while the tests ran.");
    }
  };
  if (install) {
    const run = await folder.run(CLEAN_INSTALL, installTimeLimitSeconds * 1_000, KEPT_BYTES);
    if (run.exitCode !== 0) {
      await assertSameContainer();
      return { failedInstall: run };
    }
  }
  const runs = await Promise.all(commands.map(async (command) => ({ command, run: await folder.run(command, timeLimitSeconds * 1_000, KEPT_BYTES) })));
  const failed = runs.filter(({ run }) => run.exitCode !== 0);
  if (failed.length === 0) {
    return { runs };
  }
  await assertSameContainer();
  const missing = failed.find(({ run }) => (run.exitCode === 126 || run.exitCode === 127)
    && `${run.stdout}${run.stderr}`.includes("OCI runtime exec failed"));
  if (missing !== undefined) {
    throw new SetupError(`The container cannot run "${missing.command.join(" ")}". Check "testCommands".`);
  }
  return { runs };
}

/** Runs the target's tests, always inside the container and never on this machine. */
export function createTestRunner(options: TestRunnerOptions): TestRunner {
  const { container, git, targetRepo, changes, projectFolder, temporaryFolder } = options;
  const folders = createContainerFolders(container, temporaryFolder);

  const runAll = async (folder: WorkFolder, install: boolean): Promise<Verdict> => {
    const result = await runTestCommands(options, folder, install);
    if ("failedInstall" in result) {
      return { passed: false, reason: `The packages could not be installed.\n\n${describeRun(CLEAN_INSTALL, result.failedInstall)}` };
    }
    const failed = result.runs.filter(({ run }) => run.exitCode !== 0);
    return failed.length === 0
      ? { passed: true }
      : { passed: false, reason: ["The tests failed.", ...failed.map(({ run, command }) => describeRun(command, run))].join("\n\n") };
  };

  return {
    async run(change) {
      const { job, baseCommit, commit } = change;
      assertJobId(job.id);
      const install = (await changes.files(baseCommit, commit)).some((file) => PACKAGE_FILE.test(file.path));
      // The fixer already checked this, but a package change must never reach the container unchecked.
      const forbidden = install ? await changes.forbidden(baseCommit, commit, job) : undefined;
      if (forbidden !== undefined) {
        return { passed: false, reason: `This change is not allowed: ${forbidden}.` };
      }
      if (await hasArchiveAttributes(git, targetRepo, commit)) {
        return { passed: false, isFinal: true, reason: "A .gitattributes file uses export-ignore or export-subst, so the tests would not see exactly this commit." };
      }
      await container.startedAt();
      return folders.use({
        name: job.id,
        archive: (file) => archiveFiles(git, targetRepo, commit, file),
        // Changed packages are installed in the job's own folder, never in the shared one.
        linkPackagesFrom: install ? null : projectFolder,
      }, (folder) => runAll(folder, install));
    },
  };
}
