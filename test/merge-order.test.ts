import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { createGit } from "../src/git.ts";
import { tryMerges } from "../src/merge-order.ts";
import { GIT } from "./find-git.ts";
import { temporaryDirectory } from "./helpers.ts";
import { gitIn } from "./target-repo.ts";

test("the merges are tried in order with real git, without changing a branch or a worktree", async () => {
  const repo = await temporaryDirectory();
  const commit = async (from: string | null, file: string, contents: string): Promise<string> => {
    if (from !== null) {
      gitIn(repo, "checkout", "--quiet", "--detach", from);
    }
    await writeFile(path.join(repo, file), contents);
    gitIn(repo, "add", "--all");
    gitIn(repo, "commit", "--quiet", "-m", `Change ${file}`);
    return gitIn(repo, "rev-parse", "HEAD");
  };
  gitIn(repo, "init", "--quiet", "--initial-branch=master");
  gitIn(repo, "config", "core.autocrlf", "false");
  await writeFile(path.join(repo, "a.txt"), "original\n");
  const start = await commit(null, "c.txt", "original\n");
  const base = await commit(start, "c.txt", "newer\n");
  const candidates = [
    { id: "first", commit: await commit(base, "a.txt", "one\n") },
    { id: "same-file", commit: await commit(base, "a.txt", "two\n") },
    { id: "behind", commit: await commit(start, "c.txt", "other\n") },
    { id: "moved", commit: null },
    { id: "missing", commit: "0123456789012345678901234567890123456789" },
    { id: "other-file", commit: await commit(base, "b.txt", "new\n") },
  ];
  gitIn(repo, "checkout", "--quiet", "master");
  await writeFile(path.join(repo, "a.txt"), "unsaved work\n");
  const look = () => [gitIn(repo, "for-each-ref"), gitIn(repo, "rev-parse", "HEAD"), gitIn(repo, "status", "--porcelain")];
  const before = look();

  const git = createGit(GIT);
  expect((await tryMerges(git, repo, base, candidates)).map(({ id, result }) => [id, result])).toEqual([
    ["first", "clean"],
    ["same-file", "conflicts with the ones before it"],
    ["behind", "conflicts with the base branch"],
    ["moved", "not tried"],
    ["missing", "not tried"],
    ["other-file", "clean"],
  ]);
  expect(look()).toEqual(before);
  expect(await tryMerges(git, repo, null, candidates.slice(0, 1))).toMatchObject([{ result: "not tried", problem: expect.stringContaining("not known") }]);
});
