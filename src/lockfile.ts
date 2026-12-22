import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { archiveFiles, type ContainerFolders } from "./container-folder.ts";
import type { Git } from "./git.ts";
import type { Job } from "./job.ts";
import { unlessMissing } from "./paths.ts";
import { describeRun, LOCKFILE } from "./container-tests.ts";

export { LOCKFILE };
export const MANIFEST = "package.json";

/** Makes the lockfile from exactly the given package.json, and never runs a package's scripts. */
export const LOCK_ONLY = ["npm", "install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"];
/** Updates vulnerable packages in the lockfile alone, as far as package.json allows. */
export const AUDIT_FIX = ["npm", "audit", "fix", "--package-lock-only", "--ignore-scripts", "--no-fund"];

export interface LockfileRequest {
  job: Job;
  worktreePath: string;
  /** The commit whose lockfile npm starts from. */
  resetTo: string;
}

export type LockfileResult = { made: true; command: string } | { made: false; reason: string };

export interface LockfileMaker {
  /** Writes npm's new package-lock.json into the worktree. Nothing else comes back from the container. */
  make(request: LockfileRequest): Promise<LockfileResult>;
}

export interface LockfileOptions {
  folders: ContainerFolders;
  git: Git;
  targetRepo: string;
  installTimeLimitSeconds: number;
}

/** A lockfile is a JSON object with a version number, whatever else npm printed. */
export function isLockfile(text: string): boolean {
  try {
    const value = JSON.parse(text) as { lockfileVersion?: unknown } | null;
    return typeof value?.lockfileVersion === "number";
  } catch {
    return false;
  }
}

export function createLockfileMaker({ folders, git, targetRepo, installTimeLimitSeconds }: LockfileOptions): LockfileMaker {
  const limitMs = installTimeLimitSeconds * 1_000;
  const run = (args: string[], input?: string) => git(args, { cwd: targetRepo, ...(input === undefined ? {} : { input }) });
  const fileAt = async (commit: string, name: string): Promise<string | undefined> => {
    try {
      return await run(["cat-file", "blob", `${commit}:${name}`]);
    } catch {
      return undefined;
    }
  };

  /** A tree of just the two files, so that `git archive` sends nothing else. */
  const treeOf = async (manifest: string, lockfile: string): Promise<string> => {
    const store = async (text: string) => (await run(["hash-object", "-w", "--no-filters", "--stdin"], text)).trim();
    const [one, other] = [await store(manifest), await store(lockfile)];
    return (await run(["mktree"], `100644 blob ${one}\t${MANIFEST}\n100644 blob ${other}\t${LOCKFILE}\n`)).trim();
  };

  return {
    async make({ job, worktreePath, resetTo }) {
      const change = job.package;
      if (change === undefined) {
        throw new Error(`Job ${job.id} is not a package job.`);
      }
      // Tirion changed package.json in the worktree; the lockfile job keeps the committed one.
      const manifest = change.kind === "lockfile"
        ? await fileAt(resetTo, MANIFEST)
        : await unlessMissing(readFile(path.join(worktreePath, MANIFEST), "utf8"));
      const oldLockfile = await fileAt(resetTo, LOCKFILE);
      if (manifest === undefined || oldLockfile === undefined) {
        return { made: false, reason: `${MANIFEST} or ${LOCKFILE} is missing in the top folder` };
      }
      const tree = await treeOf(manifest, oldLockfile);
      const command = change.kind === "lockfile" ? AUDIT_FIX : LOCK_ONLY;
      return folders.use({
        name: `lock-${job.id}`,
        archive: (file) => archiveFiles(git, targetRepo, tree, file),
        linkPackagesFrom: null,
      }, async (folder): Promise<LockfileResult> => {
        const npm = await folder.run(command, limitMs);
        // npm audit fix ends with 1 when some vulnerabilities are left; the lockfile can still be better.
        const isFine = npm.exitCode === 0 || (change.kind === "lockfile" && npm.exitCode === 1 && !npm.timedOut);
        if (!isFine) {
          await folder.assertSameContainer();
          return { made: false, reason: `npm could not make ${LOCKFILE}.\n\n${describeRun(command, npm)}` };
        }
        const back = await folder.read(LOCKFILE, limitMs);
        if (back.exitCode !== 0 || !isLockfile(back.stdout)) {
          await folder.assertSameContainer();
          return { made: false, reason: `npm left no readable ${LOCKFILE} behind` };
        }
        if (back.stdout === oldLockfile) {
          return { made: false, reason: `npm changed nothing in ${LOCKFILE}` };
        }
        await writeFile(path.join(worktreePath, LOCKFILE), back.stdout);
        return { made: true, command: command.join(" ") };
      });
    },
  };
}
