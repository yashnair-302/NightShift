import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { ContainerRestarted, type Container, type ContainerCommand } from "./docker.ts";
import type { Git } from "./git.ts";
import { lastLines } from "./outcome.ts";
import type { ProgramRun } from "./program.ts";
import { SetupError } from "./setup-error.ts";

/** How long making or removing a folder may take. */
export const HOUSEKEEPING_LIMIT_MS = 5 * 60_000;
const MARKER = "NIGHTSHIFT_JOB";
const NO_PACKAGES = 97;
/** Also used in a folder name and a marker, so it must stay plain. */
const NAME = /^[a-z0-9][a-z0-9-]{0,120}$/;

/**
 * Ends every process that carries this folder's marker, until none is left, then removes the folder. Children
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
  if [ "$round" -ge 50 ]; then echo "an earlier run cannot be stopped" >&2; exit 1; fi
  sleep 0.1
done
rm -rf -- "$folder"
`;

/**
 * Unpacks the files from its input. With "link", the installed packages are linked, so removing the folder leaves
 * them alone; with "copy", the folder gets no packages.
 */
export const PREPARE_SCRIPT = `
set -e
folder="$1"; project="$2"; mode="$3"
if [ "$mode" = link ] && [ ! -d "$project/node_modules" ]; then echo "$project/node_modules does not exist" >&2; exit ${NO_PACKAGES}; fi
mkdir -- "$folder" "$folder/repo" "$folder/tmp"
tar -x -f - -C "$folder/repo"
if [ "$mode" = link ]; then ln -s -- "$project/node_modules" "$folder/repo/node_modules"; fi
`;

/** A fresh folder in the container, with the files in `repo`. */
export interface WorkFolder {
  repo: string;
  /** Run every command with these, so that the clean-up finds what it started. */
  variables: Record<string, string>;
  /** `subfolder` is a folder of `repo`. Without it, the command runs in `repo` itself. */
  run(command: readonly string[], timeLimitMs: number, mostBytes?: number, subfolder?: string): Promise<ProgramRun>;
  /** Reads one file of `repo` as text. Only this ever comes back from the container. */
  read(file: string, timeLimitMs: number): Promise<ProgramRun>;
  /** Throws if the container went away since the folder was made. That also ends a command, but says nothing about it. */
  assertSameContainer(): Promise<void>;
}

export interface UseFolder {
  /** Folder and marker name, unique for each kind of work. */
  name: string;
  /** Writes a tar archive of the files to this file on this machine. */
  archive: (file: string) => Promise<void>;
  /** The folder in the container whose installed packages are linked, or null for none. */
  linkPackagesFrom: string | null;
  /** More variables for every command, made from the run's own folder for caches, which goes away with the folder. */
  variables?: (cache: string) => Record<string, string>;
}

export interface ContainerFolders {
  /** Makes the folder, does the work there, and always removes the folder and its processes again. */
  use<T>(options: UseFolder, work: (folder: WorkFolder) => Promise<T>): Promise<T>;
}

/** Windows line endings from the owner's settings must not get into an archive. */
export async function archiveFiles(git: Git, repo: string, treeish: string, file: string, paths: readonly string[] = []) {
  const plain = ["-c", "core.autocrlf=false", "-c", "core.eol=lf"];
  await git([...plain, "archive", "--format=tar", `--output=${file}`, treeish, ...paths], { cwd: repo });
}

export function createContainerFolders(container: Container, temporaryFolder: string): ContainerFolders {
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
      : new Error(`Cannot ${what} the folder in the container: ${reason}`);
  };

  const prepare = async ({ name, archive, linkPackagesFrom }: UseFolder, folder: string): Promise<void> => {
    await mkdir(temporaryFolder, { recursive: true });
    const file = path.join(temporaryFolder, `${name}.tar`);
    try {
      await archive(file);
      const mode = linkPackagesFrom === null ? "copy" : "link";
      await housekeeping("prepare", PREPARE_SCRIPT, [folder, linkPackagesFrom ?? "", mode], file);
    } finally {
      await rm(file, { force: true });
    }
  };

  return {
    async use(options, work) {
      if (!NAME.test(options.name)) {
        throw new Error(`Invalid folder name ${JSON.stringify(options.name)}.`);
      }
      const folder = `/tmp/nightshift-${options.name}`;
      const repo = `${folder}/repo`;
      const variables = { ...options.variables?.(`${folder}/tmp`), [MARKER]: options.name, TMPDIR: `${folder}/tmp`, CI: "true" };
      const exec = (command: readonly string[], timeLimitMs: number, mostBytes?: number, subfolder = "") => {
        const call: ContainerCommand = { command, folder: subfolder === "" ? repo : `${repo}/${subfolder}`, variables, timeLimitMs, ...(mostBytes === undefined ? {} : { mostBytes }) };
        return container.exec(call);
      };
      const clean = () => housekeeping("clean", CLEAN_SCRIPT, [`${MARKER}=${options.name}`, folder]);
      const startedAt = await container.startedAt();
      const assertSameContainer = async (): Promise<void> => {
        if ((await container.startedAt()) !== startedAt) {
          throw new ContainerRestarted("The container was restarted while something ran in it.");
        }
      };
      // A crash may have left an earlier run behind.
      await clean();
      try {
        await prepare(options, folder);
        return await work({
          repo,
          variables,
          run: exec,
          read: (file, timeLimitMs) => exec(["cat", "--", file], timeLimitMs),
          assertSameContainer,
        });
      } catch (error) {
        // A container that went away explains any other error.
        await assertSameContainer();
        throw error;
      } finally {
        await clean();
      }
    },
  };
}
