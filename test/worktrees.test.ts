import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import type { Job } from "../src/job.ts";
import { createWorktrees } from "../src/worktrees.ts";
import { GIT } from "./find-git.ts";
import { AUTHOR, createTarget, gitIn } from "./target-repo.ts";

const job = { id: "job-1", title: "Fix one thing", instructions: "Fix it." };

async function setUp() {
  const target = await createTarget();
  const worktrees = createWorktrees({
    targetRepo: target.repo,
    worktreesFolder: target.worktreesFolder,
    recordsFolder: path.join(target.root, "state", "worktrees"),
    fetchBase: async () => target.base,
    gitExecutable: GIT,
    ...AUTHOR,
  });
  const folder = path.join(target.worktreesFolder, job.id);
  const write = async (file: string, contents: string): Promise<void> => {
    await mkdir(path.dirname(path.join(folder, file)), { recursive: true });
    await writeFile(path.join(folder, file), contents);
  };
  return { ...target, worktrees, folder, write };
}

async function prepared() {
  const setup = await setUp();
  await setup.worktrees.prepare(job);
  return { ...setup, worktree: await setup.worktrees.open(job.id) };
}

test("git is started by its full path, not found through the PATH", async () => {
  const { worktrees, folder, write, base } = await setUp();
  vi.stubEnv("PATH", "");
  onTestFinished(() => void vi.unstubAllEnvs());
  expect(await worktrees.prepare(job)).toEqual({ path: folder, baseCommit: base });
  await write("a.txt", "fixed\n");
  const worktree = await worktrees.open(job.id);
  expect(await worktree.commit(base, "Fix")).toMatchObject({ status: "committed" });
});

describe("prepare", () => {
  test("makes a clean worktree on the job's branch and can be repeated", async () => {
    const { worktrees, folder, write, base, repo, hookTrace } = await setUp();
    expect(await worktrees.prepare(job)).toEqual({ path: folder, baseCommit: base });
    await write("junk.txt", "junk");
    expect(await worktrees.prepare(job)).toEqual({ path: folder, baseCommit: base });

    expect((await readdir(folder)).sort()).toEqual([".git", ".gitignore", "a.txt", "package.json"]);
    expect(gitIn(folder, "branch", "--show-current")).toBe("nightshift/job-1");
    expect(gitIn(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(2);
    expect(await readFile(path.join(repo, "a.txt"), "utf8")).toBe("the owner's unsaved work\n");
    expect(gitIn(repo, "branch", "--show-current")).toBe("master");
    expect(existsSync(hookTrace)).toBe(false);
  });

  test.each([
    ["only the folder is left", async (folder: string, gitDir: string) => {
      await rm(gitDir, { recursive: true });
      await rm(path.join(folder, "a.txt"));
    }],
    ["the folder is gone and git still has it locked", async (folder: string, gitDir: string) => {
      await rm(folder, { recursive: true });
      await writeFile(path.join(gitDir, "locked"), "initializing");
    }],
    ["git's record was only half written", async (folder: string, gitDir: string) => {
      await rm(folder, { recursive: true });
      await rm(path.join(gitDir, "HEAD"));
      await rm(path.join(gitDir, "commondir"));
      await writeFile(path.join(gitDir, "locked"), "initializing");
    }],
    ["git was stopped while it held its locks", async (_folder: string, gitDir: string) => {
      await writeFile(path.join(gitDir, "index.lock"), "");
      await writeFile(path.join(gitDir, "HEAD.lock"), "");
    }],
  ])("recovers when %s", async (_name, damage) => {
    const { worktrees, folder, repo, base } = await prepared();
    await damage(folder, path.join(repo, ".git", "worktrees", "job-1"));

    expect(await worktrees.prepare(job)).toEqual({ path: folder, baseCommit: base });
    expect(gitIn(folder, "status", "--porcelain")).toBe("");
  });

  test("refuses a folder or a branch it did not make", async () => {
    const { worktrees, folder, write, repo } = await setUp();
    await write("precious.txt", "keep me");
    await expect(worktrees.prepare(job)).rejects.toThrow("NightShift did not make it");
    expect(await readFile(path.join(folder, "precious.txt"), "utf8")).toBe("keep me");
    await rm(folder, { recursive: true });
    gitIn(repo, "branch", "nightshift/job-1");
    await expect(worktrees.prepare(job)).rejects.toThrow("NightShift did not make it");
  });

  test("refuses a folder that links to somewhere else", async () => {
    const { worktrees, folder, root } = await prepared();
    const outside = path.join(root, "outside");
    await mkdir(outside);
    await writeFile(path.join(outside, "precious.txt"), "keep me");
    await rm(folder, { recursive: true });
    await symlink(outside, folder, "junction");

    await expect(worktrees.prepare(job)).rejects.toThrow("not an ordinary folder");
    await expect(worktrees.open(job.id)).rejects.toThrow("not an ordinary folder");
    expect(await readdir(outside)).toEqual(["precious.txt"]);
  });

  test("refuses to move a branch the owner has checked out", async () => {
    const { worktrees, folder, repo } = await prepared();
    gitIn(repo, "worktree", "remove", "--force", folder);
    gitIn(repo, "checkout", "--quiet", "nightshift/job-1");
    await expect(worktrees.prepare(job)).rejects.toThrow("is checked out in");
  });

  test("refuses ids that lead elsewhere, and jobs without a worktree", async () => {
    const { worktrees } = await setUp();
    await expect(worktrees.open("../target")).rejects.toThrow("Invalid job id");
    await expect(worktrees.open("job-1")).rejects.toThrow("no worktree of its own");
  });
});

describe("an open worktree", () => {
  test("reset removes every change, even a redirected .git file", async () => {
    const { worktree, write, folder, repo, base } = await prepared();
    await write("a.txt", "changed\n");
    await write("ignored/build.txt", "built\n");
    gitIn(folder, "checkout", "--quiet", "--detach");
    await rm(path.join(folder, ".git"));
    await write(".git", `gitdir: ${path.join(repo, ".git")}\n`);

    await worktree.reset(base);
    expect((await readdir(folder)).sort()).toEqual([".git", ".gitignore", "a.txt", "package.json"]);
    expect(await readFile(path.join(folder, "a.txt"), "utf8")).toBe("original\n");
    expect(gitIn(folder, "branch", "--show-current")).toBe("nightshift/job-1");
    expect(await readFile(path.join(repo, "a.txt"), "utf8")).toBe("the owner's unsaved work\n");
  });

  test("commit records added, changed and deleted files by the author from the settings, without hooks", async () => {
    const { worktree, write, folder, base, hookTrace } = await prepared();
    await write("a.txt", "fixed\n");
    await write("src/new.ts", "export {};\n");
    await rm(path.join(folder, ".gitignore"));

    const result = await worktree.commit(base, "Fix one thing\n");
    expect(result).toMatchObject({ status: "committed", files: [".gitignore", "a.txt", "src/new.ts"] });
    expect(existsSync(hookTrace)).toBe(false);
    expect(gitIn(folder, "log", "-1", "--format=%an <%ae> %cn <%ce> %B%P")).toBe(
      `Test Author <author@example.com> Test Author <author@example.com> Fix one thing\n${base}`,
    );
    expect(result).toMatchObject({ commit: gitIn(folder, "rev-parse", "HEAD") });
    expect(gitIn(folder, "status", "--porcelain")).toBe("");
  });

  test.each([
    [".github/workflows/ci.yml", "on: push\n", "forbidden file"],
    ["packages/a/Sonar-Project.properties", "x=1\n", "forbidden file"],
    [".sonarlint/settings.json", "{}\n", "forbidden file"],
    ["pom.xml", "<sonar.exclusions>**</sonar.exclusions>\n", "quality gate setting"],
    ["package.json", '{ "sonar": {} }\n', "quality gate setting"],
    ["ignored/only.txt", "ignored\n", "no files were changed"],
  ])("commit refuses a change to %s", async (file, contents, reason) => {
    const { worktree, write, folder, base } = await prepared();
    await write(file, contents);
    expect(await worktree.commit(base, "Cheat")).toMatchObject({
      status: "rejected", reason: expect.stringContaining(reason),
    });
    expect(gitIn(folder, "rev-parse", "HEAD")).toBe(base);
  });

  test("commit allows code and settings that only mention sonar", async () => {
    const { worktree, write, base } = await prepared();
    await write(".eslintrc.json", '{ "plugins": ["eslint-plugin-sonarjs"] }\n');
    await write("boat.ts", "sonar.ping();\n");
    expect(await worktree.commit(base, "Fine")).toMatchObject({ status: "committed" });
  });

  test("commit refuses a package file outside a package job, and allows the named package in one", async () => {
    const { worktree, write, base } = await prepared();
    await write("package.json", '{\n  "name": "target",\n  "dependencies": { "left-pad": "^1.0.0" }\n}\n');
    expect(await worktree.commit(base, "Sneak")).toMatchObject({ status: "rejected", reason: expect.stringContaining("only a package job") });
    const packageJob: Job = {
      id: "deps-x", title: "Update", instructions: "Update it.",
      package: { kind: "update", name: "left-pad", from: "0.9.0", to: "1.0.0", range: "^0.9.0", level: "major", vulnerability: null, releasedAt: null },
    };
    // The job updates left-pad, but the base has no left-pad to update.
    expect(await worktree.commit(base, "Sneak", packageJob)).toMatchObject({ status: "rejected", reason: expect.stringContaining("changes more than the version of left-pad") });
  });

  test("commit refuses a nested repo and commits that someone else made", async () => {
    const { worktree, write, folder, base } = await prepared();
    await write("nested/b.txt", "b\n");
    gitIn(path.join(folder, "nested"), "init", "--quiet");
    expect(await worktree.commit(base, "Nested")).toMatchObject({
      status: "rejected", reason: expect.stringContaining("cannot be added"),
    });
    gitIn(path.join(folder, "nested"), "add", "--all");
    gitIn(path.join(folder, "nested"), "commit", "--quiet", "-m", "b");
    expect(await worktree.commit(base, "Nested")).toMatchObject({
      status: "rejected", reason: expect.stringContaining("another git repo"),
    });
    await worktree.reset(base);
    gitIn(folder, "commit", "--quiet", "--allow-empty", "-m", "Mine");
    expect(await worktree.commit(base, "Late")).toMatchObject({
      status: "rejected", reason: expect.stringContaining("its own commit"),
    });
  });
});
