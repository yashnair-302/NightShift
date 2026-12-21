import { lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "./atomic-file.ts";
import { findForbiddenChange, type ChangedFile } from "./change-policy.ts";
import { createGit, type Git } from "./git.ts";
import { assertJobId, type Job } from "./job.ts";
import { exists, isInside, isSamePath, unlessMissing } from "./paths.ts";
import type { Worktrees } from "./ports.ts";

export interface WorktreeOptions {
  targetRepo: string;
  worktreesFolder: string;
  /** Where to record which worktrees are ours. */
  recordsFolder: string;
  baseBranch: string;
  gitExecutable: string;
  /** The author and committer of every commit. */
  authorName: string;
  authorEmail: string;
}

export type CommitResult =
  | { status: "committed"; commit: string; files: string[] }
  | { status: "rejected"; reason: string; files: string[] };

/** A worktree that is proven to belong to the job. */
export interface JobWorktree {
  path: string;
  /** Throws away everything since `commit`, including ignored files. */
  reset(commit: string): Promise<void>;
  /** Commits everything changed since `parent`, unless the change is empty or not allowed. */
  commit(parent: string, message: string): Promise<CommitResult>;
}

export interface JobWorktrees extends Worktrees {
  open(jobId: string): Promise<JobWorktree>;
}

export function branchOf(jobId: string): string {
  return `nightshift/${jobId}`;
}

interface Place {
  path: string;
  branch: string;
  record: string;
}

async function commonGitDir(git: Git, targetRepo: string): Promise<string> {
  const output = await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: targetRepo });
  return path.resolve(output.trim());
}

/** Git's own folder for the worktree at `worktree`, found from the target repo's side. */
async function findGitDir(git: Git, targetRepo: string, worktree: string): Promise<string | undefined> {
  const parent = path.join(await commonGitDir(git, targetRepo), "worktrees");
  for (const name of (await unlessMissing(readdir(parent))) ?? []) {
    const directory = path.join(parent, name);
    const link = await unlessMissing(readFile(path.join(directory, "gitdir"), "utf8"));
    if (link !== undefined && isSamePath(path.resolve(directory, link.trim()), path.join(worktree, ".git"))) {
      return directory;
    }
  }
  return undefined;
}

/** Refuses a folder that a link would take outside the worktrees folder. */
async function assertRealFolder(worktree: string): Promise<void> {
  const found = await unlessMissing(lstat(worktree));
  if (found !== undefined && (!found.isDirectory() || !isSamePath(await realpath(worktree), worktree))) {
    throw new Error(`${worktree} is not an ordinary folder, so it will not be touched.`);
  }
}

async function isOurs({ path: worktree, record }: Place, targetRepo: string): Promise<boolean> {
  const text = await unlessMissing(readFile(record, "utf8"));
  if (text === undefined) {
    return false;
  }
  const saved = JSON.parse(text) as { worktree: string; targetRepo: string };
  return isSamePath(saved.worktree, worktree) && isSamePath(saved.targetRepo, targetRepo);
}

/** Where a branch is checked out: a path, "" for nowhere, or undefined if there is no such branch. */
async function checkoutOf(git: Git, targetRepo: string, branch: string): Promise<string | undefined> {
  const ref = `refs/heads/${branch}`;
  const output = await git(["for-each-ref", "--format=%(refname)%00%(worktreepath)", ref], { cwd: targetRepo });
  const line = output.split(/\r?\n/).find((text) => text.startsWith(`${ref}\0`));
  return line?.slice(ref.length + 1);
}

/** Saves the claim before anything is created, so that a half-made worktree is still known to be ours. */
async function claim(git: Git, place: Place, targetRepo: string): Promise<void> {
  const checkout = await checkoutOf(git, targetRepo, place.branch);
  if (!(await isOurs(place, targetRepo))) {
    if (checkout !== undefined || (await exists(place.path))) {
      throw new Error(`${place.path} or branch ${place.branch} already exists, but NightShift did not make it.`);
    }
    await writeFileAtomic(place.record, JSON.stringify({ worktree: place.path, targetRepo }));
  } else if (checkout && !isSamePath(checkout, place.path)) {
    throw new Error(`Branch ${place.branch} is checked out in ${checkout}, so it will not be touched.`);
  }
}

/** Only run once no other process of this job is left, so any lock file is a leftover from a crash. */
async function removeStaleLocks(gitDir: string, branch: string): Promise<void> {
  const common = path.resolve(gitDir, "..", "..");
  const locks = [
    path.join(gitDir, "index.lock"),
    path.join(gitDir, "HEAD.lock"),
    path.join(common, "refs", "heads", ...`${branch}.lock`.split("/")),
  ];
  await Promise.all(locks.map((lock) => rm(lock, { force: true })));
}

function parseRawDiff(output: string): ChangedFile[] {
  const parts = output.split("\0");
  const files: ChangedFile[] = [];
  for (let index = 0; index + 1 < parts.length; index += 2) {
    files.push({ mode: parts[index]?.split(" ")[1] ?? "", path: parts[index + 1] ?? "" });
  }
  return files;
}

type Author = Pick<WorktreeOptions, "authorName" | "authorEmail">;

function openWorktree(git: Git, { path: worktree, branch }: Place, gitDir: string, author: Author): JobWorktree {
  // The .git file in the worktree can be edited by whoever works there, so git is never asked to read it.
  const env = { GIT_DIR: gitDir, GIT_WORK_TREE: worktree };
  const run = (args: string[], extra: { input?: string; env?: Record<string, string> } = {}) =>
    git(args, { cwd: worktree, input: extra.input ?? "", env: { ...env, ...extra.env } });
  const ref = `refs/heads/${branch}`;

  const isMoved = async (parent: string): Promise<boolean> => {
    const head = await run(["rev-parse", "--symbolic-full-name", "HEAD"]);
    return head.trim() !== ref || (await run(["rev-parse", "HEAD"])).trim() !== parent;
  };
  const stage = async (): Promise<string | undefined> => {
    try {
      await run(["add", "--all"]);
      return undefined;
    } catch (error) {
      return `the changed files cannot be added to git: ${(error as Error).message}`;
    }
  };
  const commitTree = async (tree: string, parent: string, input: string): Promise<string> => {
    const identity = {
      GIT_AUTHOR_NAME: author.authorName,
      GIT_AUTHOR_EMAIL: author.authorEmail,
      GIT_COMMITTER_NAME: author.authorName,
      GIT_COMMITTER_EMAIL: author.authorEmail,
    };
    const commit = (await run(["commit-tree", tree, "-p", parent, "-F", "-"], { input, env: identity })).trim();
    await run(["update-ref", ref, commit, parent]);
    return commit;
  };

  return {
    path: worktree,
    async reset(commit) {
      await removeStaleLocks(gitDir, branch);
      // Git hides this file on Windows, and a hidden file cannot be overwritten, only replaced.
      await rm(path.join(worktree, ".git"), { recursive: true, force: true });
      await writeFile(path.join(worktree, ".git"), `gitdir: ${gitDir.replaceAll("\\", "/")}\n`);
      await run(["symbolic-ref", "HEAD", ref]);
      await run(["reset", "--hard", "--quiet", commit]);
      await run(["clean", "-ffdx", "--quiet"]);
    },
    async commit(parent, message) {
      const rejected = (reason: string, files: string[] = []) => ({ status: "rejected" as const, reason, files });
      if (await isMoved(parent)) {
        return rejected("it made its own commit or switched branch");
      }
      const stageProblem = await stage();
      if (stageProblem !== undefined) {
        return rejected(stageProblem);
      }
      // From here on only this saved tree counts, so what is checked is exactly what is committed.
      const tree = (await run(["write-tree"])).trim();
      const changes = parseRawDiff(await run(["diff-tree", "-r", "-z", "--raw", "--no-renames", parent, tree]));
      const files = changes.map((change) => change.path);
      if (files.length === 0) {
        return rejected("no files were changed");
      }
      const forbidden = await findForbiddenChange(changes, (paths) =>
        run(["--literal-pathspecs", "diff-tree", "-r", "-p", "-U0", "--text", "--no-renames", "--no-ext-diff",
          "--no-textconv", "--no-color", parent, tree, "--", ...paths]));
      if (forbidden !== undefined) {
        return rejected(forbidden, files);
      }
      return { status: "committed", commit: await commitTree(tree, parent, message), files };
    },
  };
}

/** Gives each job one worktree and one branch, and touches nothing else. */
export function createWorktrees(options: WorktreeOptions): JobWorktrees {
  const { targetRepo, baseBranch } = options;
  const git = createGit(options.gitExecutable);

  const placeOf = async (jobId: string): Promise<Place> => {
    assertJobId(jobId);
    await mkdir(options.worktreesFolder, { recursive: true });
    const folder = await realpath(options.worktreesFolder);
    const worktree = path.join(folder, jobId);
    if (!isInside(folder, worktree)) {
      throw new Error(`${worktree} is outside the worktrees folder.`);
    }
    await assertRealFolder(worktree);
    return { path: worktree, branch: branchOf(jobId), record: path.join(options.recordsFolder, `${jobId}.json`) };
  };

  return {
    /** Nothing in the worktree is worth keeping yet, so a repeat simply makes it again. */
    async prepare(job: Job) {
      const place = await placeOf(job.id);
      const base = await git(["rev-parse", "--verify", `refs/heads/${baseBranch}^{commit}`], { cwd: targetRepo });
      const baseCommit = base.trim();
      await claim(git, place, targetRepo);
      await rm(place.path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      const gitDir = await findGitDir(git, targetRepo, place.path);
      if (gitDir !== undefined) {
        await removeStaleLocks(gitDir, place.branch);
        // Forced twice, because git locks its record of a worktree while making it, and a crash leaves it locked.
        await git(["worktree", "remove", "--force", "--force", place.path], { cwd: targetRepo });
      }
      await git(["worktree", "add", "--quiet", "-B", place.branch, place.path, baseCommit], { cwd: targetRepo });
      return { path: place.path, baseCommit };
    },
    async open(jobId) {
      const place = await placeOf(jobId);
      const gitDir = await findGitDir(git, targetRepo, place.path);
      if (gitDir === undefined || !(await exists(place.path)) || !(await isOurs(place, targetRepo))) {
        throw new Error(`Job ${jobId} has no worktree of its own at ${place.path}.`);
      }
      return openWorktree(git, place, gitDir, options);
    },
  };
}
