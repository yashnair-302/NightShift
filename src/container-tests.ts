import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import type { ChangeReader } from "./diff.ts";
import type { Container } from "./docker.ts";
import { listFiles, type Git } from "./git.ts";
import { assertJobId } from "./job.ts";
import { lastLines } from "./outcome.ts";
import type { Change, TestRunner, Verdict } from "./ports.ts";
import type { ProgramRun } from "./program.ts";
import { SetupError } from "./setup-error.ts";

const HOUSEKEEPING_LIMIT_MS = 5 * 60_000;
const KEPT_BYTES = 1024 * 1024;
/** The reason becomes part of Tirion's task, so it must not grow without limit. */
const REASON_LINES = 60;
const REASON_CHARACTERS = 3_000;
const MARKER = "NIGHTSHIFT_JOB";
const NO_PACKAGES = 97;

const PACKAGE_FILE = /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/i;

/**
 * Ends every process that carries this job's marker, until none is left, then removes the job's folder. Children
 * inherit the marker. The script itself does not carry it, and a process it may not look into is not ours.
 */
export const CLEAN_SCRIPT = `
marker="$1"; folder="$2"; round=0
while :; do
  found=0
  for process in /proc/[0-9]*; do
    if tr '\\0' '\\n' 2>/dev/null < "$process/environ" | grep -qxF "$marker"; then
      found=1
      kill -9 "\${process#/proc/}" 2>/dev/null
    fi
  done 2>/dev/null
  [ "$found" = 0 ] && break
  round=$((round + 1))
  if [ "$round" -ge 50 ]; then echo "an earlier test run cannot be stopped" >&2; exit 1; fi
  sleep 0.1
done
rm -rf -- "$folder"
`;

/** Unpacks the files from its input. The installed packages are linked, so removing the folder leaves them alone. */
export const PREPARE_SCRIPT = `
set -e
folder="$1"; project="$2"
if [ ! -d "$project/node_modules" ]; then echo "$project/node_modules does not exist" >&2; exit ${NO_PACKAGES}; fi
mkdir -- "$folder" "$folder/repo" "$folder/tmp"
tar -x -f - -C "$folder/repo"
ln -s -- "$project/node_modules" "$folder/repo/node_modules"
`;

export interface TestRunnerOptions {
  container: Container;
  git: Git;
  targetRepo: string;
  changes: ChangeReader;
  /** The project folder inside the container, with its installed packages. */
  projectFolder: string;
  commands: readonly (readonly string[])[];
  timeLimitSeconds: number;
  /** For the archive on its way to the container. */
  temporaryFolder: string;
}

function describeRun(command: readonly string[], run: ProgramRun): string {
  const end = lastLines(`${run.stdout}\n${run.stderr}`, REASON_LINES, REASON_CHARACTERS);
  const result = run.timedOut ? "did not finish in time" : `failed with exit code ${run.exitCode}`;
  return `"${command.join(" ")}" ${result}. The end of its output:\n${end || "(no output)"}`;
}

/** Runs the target's tests, always inside the container and never on this machine. */
export function createTestRunner(options: TestRunnerOptions): TestRunner {
  const { container, git, targetRepo, changes, projectFolder, commands, timeLimitSeconds, temporaryFolder } = options;

  const housekeeping = async (what: string, script: string, args: string[], inputFile?: string): Promise<void> => {
    const run = await container.exec({
      command: ["sh", "-c", script, `nightshift-${what}`, ...args],
      timeLimitMs: HOUSEKEEPING_LIMIT_MS,
      ...(inputFile === undefined ? {} : { inputFile }),
    });
    if (run.exitCode === 0) {
      return;
    }
    // Throws a clearer error if Docker or the container is gone.
    await container.startedAt();
    const reason = run.timedOut ? "it took too long" : lastLines(run.stderr);
    throw run.exitCode === NO_PACKAGES
      ? new SetupError(`The container has no installed packages: ${reason}. Check "containerProjectFolder".`)
      : new Error(`Cannot ${what} the test folder in the container: ${reason}`);
  };

  /** `git archive` leaves out or rewrites files that have these attributes, so the tests would see something else. */
  const hasArchiveAttributes = async (commit: string): Promise<boolean> => {
    const files = [...(await listFiles(git, targetRepo, commit)).keys()];
    for (const file of files.filter((name) => path.posix.basename(name) === ".gitattributes")) {
      if ((await git(["cat-file", "blob", `${commit}:${file}`], { cwd: targetRepo })).includes("export-")) {
        return true;
      }
    }
    return false;
  };

  const send = async ({ job, commit }: Change, folder: string): Promise<void> => {
    await mkdir(temporaryFolder, { recursive: true });
    const archive = path.join(temporaryFolder, `${job.id}.tar`);
    try {
      // Windows line endings from the owner's settings must not get into the archive.
      const plain = ["-c", "core.autocrlf=false", "-c", "core.eol=lf"];
      await git([...plain, "archive", "--format=tar", `--output=${archive}`, commit], { cwd: targetRepo });
      await housekeeping("prepare", PREPARE_SCRIPT, [folder, projectFolder], archive);
    } finally {
      await rm(archive, { force: true });
    }
  };

  const runAll = async (jobId: string, folder: string): Promise<Verdict> => {
    const startedAt = await container.startedAt();
    const variables = { [MARKER]: jobId, TMPDIR: `${folder}/tmp`, CI: "true" };
    const runs = await Promise.all(commands.map((command) => container.exec({
      command, folder: `${folder}/repo`, variables, timeLimitMs: timeLimitSeconds * 1_000, mostBytes: KEPT_BYTES,
    })));
    const failed = runs.flatMap((run, index) => (run.exitCode === 0 ? [] : [{ run, command: commands[index]! }]));
    if (failed.length === 0) {
      return { passed: true };
    }
    // A container that went away also ends the commands, but that says nothing about the change.
    if ((await container.startedAt()) !== startedAt) {
      throw new Error("The container was restarted while the tests ran.");
    }
    const missing = failed.find(({ run }) => (run.exitCode === 126 || run.exitCode === 127)
      && `${run.stdout}${run.stderr}`.includes("OCI runtime exec failed"));
    if (missing !== undefined) {
      throw new SetupError(`The container cannot run "${missing.command.join(" ")}". Check "testCommands".`);
    }
    return { passed: false, reason: ["The tests failed.", ...failed.map(({ run, command }) => describeRun(command, run))].join("\n\n") };
  };

  return {
    async run(change) {
      const { job, baseCommit, commit } = change;
      assertJobId(job.id);
      const packageFile = (await changes.files(baseCommit, commit)).find((file) => PACKAGE_FILE.test(file.path));
      if (packageFile !== undefined) {
        return { passed: false, reason: `${packageFile.path} was changed. This crew does not update packages yet, so leave it as it is.` };
      }
      if (await hasArchiveAttributes(commit)) {
        return { passed: false, isFinal: true, reason: "A .gitattributes file uses export-ignore or export-subst, so the tests would not see exactly this commit." };
      }
      await container.startedAt();
      const folder = `/tmp/nightshift-${job.id}`;
      const clean = () => housekeeping("clean", CLEAN_SCRIPT, [`${MARKER}=${job.id}`, folder]);
      // A crash may have left an earlier run behind.
      await clean();
      try {
        await send(change, folder);
        return await runAll(job.id, folder);
      } finally {
        await clean();
      }
    },
  };
}
