import { findForbiddenChange, type ChangedFile } from "./change-policy.ts";
import type { Git } from "./git.ts";
import type { Job } from "./job.ts";

/** Runs git in one fixed repo. */
export type RunGit = (args: string[]) => Promise<string>;

/** No setting or attribute of the repo may change or hide what a diff shows. */
const PLAIN_PATCH = [
  "--literal-pathspecs", "diff-tree", "-r", "-p", "-U0", "--text", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color",
];

export interface FileChange extends ChangedFile {
  /** 000000 for a new file. */
  oldMode: string;
}

export interface ChangeSize {
  files: number;
  added: number;
  removed: number;
  /** Files that git cannot count lines in. */
  binaryFiles: string[];
}

export interface SizeLimits {
  maxMergeFiles: number;
  maxMergeLines: number;
}

export async function changedFiles(run: RunGit, from: string, to: string): Promise<FileChange[]> {
  const parts = (await run(["diff-tree", "-r", "-z", "--raw", "--no-renames", from, to])).split("\0");
  const files: FileChange[] = [];
  for (let index = 0; index + 1 < parts.length; index += 2) {
    const [oldMode = "", mode = ""] = parts[index]!.slice(1).split(" ");
    files.push({ oldMode, mode, path: parts[index + 1]! });
  }
  return files;
}

/** The changed lines of some files, without any lines around them. */
export function patchOf(run: RunGit, from: string, to: string, paths: readonly string[]): Promise<string> {
  return run([...PLAIN_PATCH, from, to, "--", ...paths]);
}

/** A file in a commit or tree, or undefined if it is not there. */
async function fileIn(run: RunGit, treeish: string, path: string): Promise<string | undefined> {
  try {
    return await run(["cat-file", "blob", `${treeish}:${path}`]);
  } catch {
    return undefined;
  }
}

/** Says why the change policy forbids this change for this job, or returns undefined if it is allowed. */
export function forbiddenChange(run: RunGit, from: string, to: string, files: readonly ChangedFile[], job?: Job) {
  return findForbiddenChange(files, (paths) => patchOf(run, from, to, paths), {
    ...(job === undefined ? {} : { job }),
    readFile: (path, side) => fileIn(run, side === "old" ? from : to, path),
  });
}

async function sizeOf(run: RunGit, from: string, to: string): Promise<ChangeSize> {
  const output = await run(["diff-tree", "-r", "-z", "--numstat", "--no-renames", "--no-ext-diff", "--no-textconv", from, to]);
  const size: ChangeSize = { files: 0, added: 0, removed: 0, binaryFiles: [] };
  for (const entry of output.split("\0").filter((text) => text !== "")) {
    const [added = "", removed = "", ...path] = entry.split("\t");
    size.files += 1;
    if (added === "-") {
      size.binaryFiles.push(path.join("\t"));
    } else {
      size.added += Number(added);
      size.removed += Number(removed);
    }
  }
  return size;
}

export function isSmall({ files, added, removed, binaryFiles }: ChangeSize, limits: SizeLimits): boolean {
  return binaryFiles.length === 0 && files <= limits.maxMergeFiles && added + removed <= limits.maxMergeLines;
}

/** Reads changes between two commits of the target repo. */
export interface ChangeReader {
  files(from: string, to: string): Promise<FileChange[]>;
  patch(from: string, to: string, path: string): Promise<string>;
  size(from: string, to: string): Promise<ChangeSize>;
  /** Without a job, no package file may change. */
  forbidden(from: string, to: string, job?: Job): Promise<string | undefined>;
}

export function createChangeReader(git: Git, repo: string): ChangeReader {
  const run: RunGit = (args) => git(args, { cwd: repo });
  return {
    files: (from, to) => changedFiles(run, from, to),
    patch: (from, to, path) => patchOf(run, from, to, [path]),
    size: (from, to) => sizeOf(run, from, to),
    forbidden: async (from, to, job) => forbiddenChange(run, from, to, await changedFiles(run, from, to), job),
  };
}
