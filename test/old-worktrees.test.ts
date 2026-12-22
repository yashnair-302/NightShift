/* Real git, but no remote and no push. */
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { initialState, type JobState } from "../src/job.ts";
import { removeOldWorktrees } from "../src/old-worktrees.ts";
import { SetupError } from "../src/setup-error.ts";
import type { StepLogEntry } from "../src/step-log.ts";
import { createWorktrees, type OldWorktrees } from "../src/worktrees.ts";
import { GIT } from "./find-git.ts";
import { temporaryDirectory } from "./helpers.ts";
import { finished, ready, unfinished } from "./rebuild-setup.ts";
import { AUTHOR, gitIn } from "./target-repo.ts";

const JOB = { id: "job-1", title: "Fix one thing", instructions: "Fix it." };
const BRANCH = `nightshift/${JOB.id}`;

/** A worktree of a job that committed a change, with installed packages in an ignored folder. */
async function setUp() {
  const root = await realpath(await temporaryDirectory());
  const repo = path.join(root, "target");
  await mkdir(repo);
  gitIn(repo, "init", "--quiet", "--initial-branch=master");
  gitIn(repo, "config", "core.autocrlf", "false");
  await writeFile(path.join(repo, "a.txt"), "original\n");
  await writeFile(path.join(repo, ".gitignore"), "node_modules/\n");
  gitIn(repo, "add", "--all");
  gitIn(repo, "commit", "--quiet", "-m", "Start");
  const worktreesFolder = path.join(root, "worktrees");
  const worktrees = createWorktrees({
    targetRepo: repo, worktreesFolder, recordsFolder: path.join(root, "records"), fetchBase: async () => gitIn(repo, "rev-parse", "HEAD"), gitExecutable: GIT, ...AUTHOR,
  });
  const { path: folder, baseCommit } = await worktrees.prepare(JOB);
  await writeFile(path.join(folder, "a.txt"), "fixed\n");
  const committed = await (await worktrees.open(JOB.id)).commit(baseCommit, "Fix");
  await mkdir(path.join(folder, "node_modules", "x"), { recursive: true });
  await writeFile(path.join(folder, "node_modules", "x", "index.js"), "1");
  const branch = () => gitIn(repo, "rev-parse", BRANCH);
  expect(committed).toEqual({ status: "committed", commit: branch(), files: ["a.txt"] });
  return { root, repo, worktrees, worktreesFolder, folder, branch, trash: path.join(worktreesFolder, `.removing-${JOB.id}`), list: () => gitIn(repo, "worktree", "list", "--porcelain") };
}

describe("an old worktree", () => {
  test("goes with its ignored files, and its branch stays", async () => {
    const { worktrees, folder, branch, trash, list } = await setUp();
    const commit = branch();
    expect(await worktrees.hasOld(JOB.id)).toBe(true);
    expect(await worktrees.removeOld(JOB.id)).toBe("removed");
    expect([existsSync(folder), existsSync(trash)]).toEqual([false, false]);
    expect(list()).not.toContain(JOB.id);
    expect(branch()).toBe(commit);
    expect(await worktrees.hasOld(JOB.id)).toBe(false);
  });

  test.each<[string, (folder: string) => Promise<void>, string]>([
    ["a changed file", (folder) => writeFile(path.join(folder, "a.txt"), "mine\n"), "it holds uncommitted work: a.txt"],
    ["an untracked file", (folder) => writeFile(path.join(folder, "notes.txt"), "mine\n"), "it holds uncommitted work: notes.txt"],
    ["a deleted file", (folder) => rm(path.join(folder, "a.txt")), "it holds uncommitted work: a.txt"],
    ["a staged file", async (folder) => {
      await writeFile(path.join(folder, "b.txt"), "mine\n");
      gitIn(folder, "add", "b.txt");
    }, "it holds uncommitted work: b.txt"],
    ["a commit on no branch", async (folder) => {
      gitIn(folder, "checkout", "--quiet", "--detach");
    }, "it is on no branch"],
    ["a lock", async (folder) => {
      gitIn(folder, "worktree", "lock", folder);
    }, "someone locked it"],
    ["a .git file that points to a clean repo", async (folder) => {
      const other = path.join(folder, "..", "..", "other");
      await mkdir(other);
      gitIn(other, "init", "--quiet");
      await writeFile(path.join(folder, "a.txt"), "mine\n");
      // Git hides this file on Windows, and a hidden file can only be replaced.
      await rm(path.join(folder, ".git"));
      await writeFile(path.join(folder, ".git"), `gitdir: ${path.join(other, ".git").replaceAll("\\", "/")}\n`);
    }, "it holds uncommitted work: a.txt"],
  ])("with %s is left as it is", async (_name, change, why) => {
    const { worktrees, folder } = await setUp();
    await change(folder);
    expect(await worktrees.removeOld(JOB.id)).toEqual({ left: expect.stringContaining(why) });
    expect(await readFile(path.join(folder, "node_modules", "x", "index.js"), "utf8")).toBe("1");
  });

  test("is left if git does not know it any more", async () => {
    const { worktrees, folder, repo } = await setUp();
    await rm(path.join(repo, ".git", "worktrees", JOB.id), { recursive: true });
    expect(await worktrees.removeOld(JOB.id)).toEqual({ left: expect.stringContaining("git does not know it") });
    expect(existsSync(path.join(folder, "a.txt"))).toBe(true);
  });

  test.each<[string, (folder: string, trash: string) => Promise<void>]>([
    ["before anything was deleted", (folder, trash) => rename(folder, trash)],
    ["in the middle of deleting", async (folder, trash) => {
      await rename(folder, trash);
      await rm(path.join(trash, ".gitignore"));
    }],
    ["when only git still knew it", (folder) => rm(folder, { recursive: true })],
  ])("that a kill left %s goes with the next call", async (_name, kill) => {
    const { worktrees, folder, trash, list, branch } = await setUp();
    const commit = branch();
    await kill(folder, trash);
    expect(await worktrees.hasOld(JOB.id)).toBe(true);
    expect(await worktrees.removeOld(JOB.id)).toBe("removed");
    expect([existsSync(folder), existsSync(trash), list().includes(JOB.id), branch()]).toEqual([false, false, false, commit]);
  });

  test("is never one that NightShift did not record", async () => {
    const { worktrees, worktreesFolder } = await setUp();
    await mkdir(path.join(worktreesFolder, "theirs"));
    expect(await worktrees.hasOld("theirs")).toBe(false);
    expect(await worktrees.removeOld("theirs")).toEqual({ left: "NightShift did not make it" });
    expect(existsSync(path.join(worktreesFolder, "theirs"))).toBe(true);
  });

  test("is never a link to somewhere else", async () => {
    const { root, worktrees, folder } = await setUp();
    const outside = path.join(root, "outside");
    await rename(folder, outside);
    await symlink(outside, folder, "junction");
    await expect(worktrees.removeOld(JOB.id)).rejects.toThrow("not an ordinary folder");
    expect(existsSync(path.join(outside, "a.txt"))).toBe(true);
  });
});

describe("which worktrees are old", () => {
  const state = (id: string, number: number, changes: Partial<JobState> = {}): JobState => ready({ ...JOB, id }, number, changes);

  async function tidy(broken?: Error) {
    const written: StepLogEntry[] = [];
    const removed: string[] = [];
    const worktrees: OldWorktrees = {
      hasOld: async (id) => id !== "gone",
      async removeOld(id) {
        if (id === "stuck") {
          throw new Error("EBUSY");
        }
        if (id === "dirty") {
          return { left: "it holds uncommitted work: a.txt" };
        }
        removed.push(id);
        return "removed";
      },
    };
    const states = [
      state("merged-by-crew", 1, { outcome: "merged" }), state("merged", 2), state("closed", 3), state("open", 4), state("dirty", 5), state("stuck", 6), state("gone", 7), state("strange", 8),
      { ...initialState({ ...JOB, id: "no-pull" }), outcome: "parked" as const }, state("last", 9),
    ];
    const reads: number[] = [];
    await removeOldWorktrees({
      worktrees,
      checkpoints: { list: async () => [unfinished({ ...JOB, id: "unfinished" }), ...states.map(finished)] },
      github: {
        async read(number) {
          reads.push(number);
          if (broken !== undefined) {
            throw broken;
          }
          const id = states.find(({ prNumber }) => prNumber === number)!.job.id;
          return {
            number, url: "u", isOpen: id === "open", isMerged: id === "merged", isDraft: false, mergeable: null, baseRepo: id === "strange" ? "other/target" : "owner/target", baseBranch: "master",
            headRepo: "owner/target", headBranch: `nightshift/${id}`, headCommit: "c", mergeCommit: null, body: "",
          };
        },
      },
      place: { githubRepo: "owner/target", baseBranch: "master" }, patiently: (work) => work(), log: { write: async (entry) => void written.push(entry) },
    });
    return { removed, reads, failures: written.filter(({ event }) => event === "failed").map(({ detail }) => detail) };
  }

  test("only those of finished jobs whose own pull request is merged or closed, and one that stays does not stop the others", async () => {
    const { removed, reads, failures } = await tidy();
    expect(removed).toEqual(["merged-by-crew", "merged", "closed", "last"]);
    expect(reads).toEqual([2, 3, 4, 5, 6, 8, 9]);
    expect(failures).toEqual(["the worktree of job dirty was left: it holds uncommitted work: a.txt", "the worktree of job stuck could not be removed: EBUSY"]);
  });

  test("a pull request that cannot be read keeps its worktree, and a missing sign-in stops the shift", async () => {
    expect((await tidy(new Error("no answer"))).removed).toEqual(["merged-by-crew"]);
    await expect(tidy(new SetupError("not signed in"))).rejects.toThrow("not signed in");
  });
});
