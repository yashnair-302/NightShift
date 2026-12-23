import { findForbiddenChange, PACKAGE_FILE, type ChangedFile } from "./change-policy.ts";
import type { Git } from "./git.ts";
import type { Job } from "./job.ts";
import type { Project } from "./project.ts";
import { isInstalled } from "./test-words.ts";
import { count } from "./text.ts";

/** Runs git in one fixed repo. */
export type RunGit = (args: string[]) => Promise<string>;

/** No setting or attribute of the repo may change or hide what a diff shows. */
const PLAIN_PATCH = [
  "--literal-pathspecs", "diff-tree", "-r", "-p", "--text", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color",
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

/** Null means that there is no limit. */
export interface SizeLimits {
  maxMergeFiles: number | null;
  maxMergeLines: number | null;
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

/** The changed lines of some files, with `around` unchanged lines around each change. */
export function patchOf(run: RunGit, from: string, to: string, paths: readonly string[], around = 0): Promise<string> {
  return run([...PLAIN_PATCH, `-U${around}`, from, to, "--", ...paths]);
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
export function forbiddenChange(run: RunGit, from: string, to: string, files: readonly ChangedFile[], job?: Job, project?: Project) {
  return findForbiddenChange(files, (paths) => patchOf(run, from, to, paths), {
    project,
    ...(job === undefined ? {} : { job }),
    readFile: (path, side) => fileIn(run, side === "old" ? from : to, path),
  });
}

/** Whether git ended with code 1 and no message, which for `git grep` means that it found nothing. */
function foundNothing(error: unknown): boolean {
  const { cause } = error as { cause?: { code?: unknown; stderr?: unknown } };
  return cause?.code === 1 && String(cause.stderr ?? "").trim() === "";
}

/** The files of a commit, other than package files, that hold a package's name in quotes, also with a path after it. */
async function filesNaming(run: RunGit, commit: string, name: string): Promise<string[]> {
  const patterns = ['"', "'", "`"].flatMap((quote) => [`${quote}${name}${quote}`, `${quote}${name}/`]);
  const options = ["grep", "-l", "-z", "-I", "-F", "--no-color", "--no-recurse-submodules"];
  try {
    const output = await run([...options, ...patterns.flatMap((pattern) => ["-e", pattern]), commit, "--"]);
    return output.split("\0").filter((entry) => entry !== "")
      .map((entry) => entry.slice(commit.length + 1))
      .filter((path) => !PACKAGE_FILE.test(path) && !isInstalled(path));
  } catch (error) {
    if (foundNothing(error)) {
      return [];
    }
    throw error;
  }
}

/** The added and the removed lines of each changed file. They are null for a file that is not text. */
export async function changedSizes(git: Git, repo: string, from: string, to: string): Promise<{ path: string; added: number | null; removed: number | null }[]> {
  const output = await git(["diff-tree", "-r", "-z", "--numstat", "--no-renames", "--no-ext-diff", "--no-textconv", from, to], { cwd: repo });
  return output.split("\0").filter((text) => text !== "").map((entry) => {
    const [added = "", removed = "", ...path] = entry.split("\t");
    if (path.length === 0) {
      throw new Error("git did not name a changed file");
    }
    return { path: path.join("\t"), added: added === "-" ? null : Number(added), removed: removed === "-" ? null : Number(removed) };
  });
}

async function sizeOf(run: RunGit, from: string, to: string, path?: string): Promise<ChangeSize> {
  const output = await run([
    "--literal-pathspecs", "diff-tree", "-r", "-z", "--numstat", "--no-renames", "--no-ext-diff", "--no-textconv", from, to,
    ...(path === undefined ? [] : ["--", path]),
  ]);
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

const isWithin = (number: number, limit: number | null): boolean => limit === null || number <= limit;

/** A file that is not text is never small, because nobody can see what changed in it. */
export function isSmall({ files, added, removed, binaryFiles }: ChangeSize, limits: SizeLimits): boolean {
  return binaryFiles.length === 0 && isWithin(files, limits.maxMergeFiles) && isWithin(added + removed, limits.maxMergeLines);
}

/** The limits in words, or undefined if there is none. */
export function describeLimits({ maxMergeFiles, maxMergeLines }: SizeLimits): string | undefined {
  const parts = [...(maxMergeFiles === null ? [] : [count(maxMergeFiles, "file")]), ...(maxMergeLines === null ? [] : [count(maxMergeLines, "changed line")])];
  return parts.length === 0 ? undefined : parts.join(" and ");
}

/** Reads changes between two commits of the target repo. */
export interface ChangeReader {
  files(from: string, to: string): Promise<FileChange[]>;
  /** `around` is the number of unchanged lines to show around each change; none by default. */
  patch(from: string, to: string, path: string, around?: number): Promise<string>;
  /** The size of the whole change, or of one file in it. */
  size(from: string, to: string, path?: string): Promise<ChangeSize>;
  /** A file in a commit, or undefined if it is not there. */
  read(commit: string, path: string): Promise<string | undefined>;
  /** The files of a commit, other than package files, that name a package in quotes. */
  naming(commit: string, packageName: string): Promise<string[]>;
  /** Without a job, no package file may change. */
  forbidden(from: string, to: string, job?: Job): Promise<string | undefined>;
}

export function createChangeReader(git: Git, repo: string, project?: Project): ChangeReader {
  const run: RunGit = (args) => git(args, { cwd: repo });
  return {
    files: (from, to) => changedFiles(run, from, to),
    patch: (from, to, path, around) => patchOf(run, from, to, [path], around),
    size: (from, to, path) => sizeOf(run, from, to, path),
    read: (commit, path) => fileIn(run, commit, path),
    naming: (commit, packageName) => filesNaming(run, commit, packageName),
    forbidden: async (from, to, job) => forbiddenChange(run, from, to, await changedFiles(run, from, to), job, project),
  };
}
