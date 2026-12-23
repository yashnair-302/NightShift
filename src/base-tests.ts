import { archiveFiles, createContainerFolders, HOUSEKEEPING_LIMIT_MS } from "./container-folder.ts";
import { describeRun, folderFor, hasArchiveAttributes, needsInstall, runTestCommands, type TestRunnerOptions } from "./container-tests.ts";
import { ANSWER_LIMIT_MS } from "./docker.ts";
import { NPM_PROJECT } from "./project.ts";

/** The folder is cleaned, made and cleaned again. */
const HOUSEKEEPING_STEPS = 3;
/** Docker is asked for the container's state, and once for the installed lockfile. */
const MOST_QUESTIONS = 5;

export interface CommandResult {
  command: readonly string[];
  passed: boolean;
  /** What went wrong and the end of the output, or null if it passed. */
  failure: string | null;
}

/** The target's tests on a commit of the base branch, without any change of a job. */
export interface BaseTests {
  /** The longest that one run can take. */
  longestMs: number;
  /** Throws if there is no result that says something about the tests. */
  run(commit: string): Promise<CommandResult[]>;
}

/** Runs the tests in the container in the same way as for a job. */
export function createBaseTests(options: TestRunnerOptions): BaseTests {
  const { container, git, targetRepo, projectFolder, temporaryFolder, timeLimitSeconds, installTimeLimitSeconds, project = NPM_PROJECT } = options;
  const folders = createContainerFolders(container, temporaryFolder);

  return {
    longestMs: (timeLimitSeconds + installTimeLimitSeconds) * 1_000 + HOUSEKEEPING_STEPS * HOUSEKEEPING_LIMIT_MS + MOST_QUESTIONS * ANSWER_LIMIT_MS,
    async run(commit) {
      if (await hasArchiveAttributes(git, targetRepo, commit)) {
        throw new Error("A .gitattributes file uses export-ignore or export-subst, so the tests would not see exactly this commit.");
      }
      await container.startedAt();
      const install = await needsInstall(options, commit);
      const result = await folders.use({
        name: "flaky-tests",
        archive: (file) => archiveFiles(git, targetRepo, commit, file),
        ...folderFor(project, projectFolder, install),
      }, (folder) => runTestCommands(options, folder, install));
      if ("failedInstall" in result) {
        throw new Error(`The packages could not be installed. ${describeRun(result.command, result.failedInstall)}`);
      }
      return result.runs.map(({ command, run }) => {
        const passed = run.exitCode === 0;
        return { command, passed, failure: passed ? null : describeRun(command, run) };
      });
    },
  };
}
