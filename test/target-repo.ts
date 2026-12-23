import { execFileSync } from "node:child_process";
import { mkdir, readdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Settings } from "../src/settings.ts";
import { GIT } from "./find-git.ts";
import type { FakeRun, RecordedRun } from "./fixtures/fake-tirion.ts";
import { readLines, temporaryDirectory } from "./helpers.ts";

export const FAKE_TIRION = fileURLToPath(new URL("./fixtures/fake-tirion.ts", import.meta.url));

/** Who the crew's commits are by in the tests. */
export const AUTHOR = { authorName: "Test Author", authorEmail: "author@example.com" };

export function gitIn(cwd: string, ...args: string[]): string {
  const config = ["user.name=Owner", "user.email=owner@localhost", "core.hooksPath=none"];
  return execFileSync(GIT, [...config.flatMap((setting) => ["-c", setting]), ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

const HOOKS = ["pre-commit", "commit-msg", "post-commit", "post-checkout", "post-index-change", "reference-transaction", "pre-push"];

/** A target repo with a local bare repo as its `origin`, one commit, some uncommitted work, and hooks that leave a file behind if they ever run. */
export async function createTarget() {
  const root = await realpath(await temporaryDirectory());
  const repo = path.join(root, "target");
  await mkdir(repo);
  gitIn(repo, "init", "--quiet", "--initial-branch=master");
  gitIn(repo, "config", "core.autocrlf", "false");
  await writeFile(path.join(repo, "a.txt"), "original\n");
  await writeFile(path.join(repo, "package.json"), '{\n  "name": "target"\n}\n');
  await writeFile(path.join(repo, ".gitignore"), "ignored/\n");
  gitIn(repo, "add", "--all");
  gitIn(repo, "commit", "--quiet", "-m", "Start");
  const origin = path.join(root, "origin.git");
  gitIn(root, "init", "--quiet", "--bare", "--initial-branch=master", origin);
  gitIn(repo, "remote", "add", "origin", origin);
  gitIn(repo, "push", "--quiet", "origin", "master");
  await writeFile(path.join(repo, "a.txt"), "the owner's unsaved work\n");
  const hookTrace = path.join(root, "hook-ran.txt");
  for (const hook of HOOKS) {
    const script = `#!/bin/sh\necho ${hook} >> '${hookTrace.replaceAll("\\", "/")}'\n`;
    await writeFile(path.join(repo, ".git", "hooks", hook), script, { mode: 0o755 });
  }
  const worktreesFolder = path.join(root, "worktrees");
  return { root, repo, origin, worktreesFolder, hookTrace, base: gitIn(repo, "rev-parse", "HEAD") };
}

export function settingsFor(target: { repo: string; worktreesFolder: string }): Settings {
  return {
    targetRepo: target.repo,
    worktreesFolder: target.worktreesFolder,
    baseBranch: "master",
    gitExecutable: GIT,
    tirionExecutable: process.execPath,
    model: "claude-sonnet-5-5",
    effort: "medium",
    timeLimitSeconds: 60,
    waitSeconds: 1800,
    sonarProjectKey: "owner_target",
    claudeExecutable: process.execPath,
    scoutModel: "claude-haiku-5-5",
    babysitterModel: "claude-haiku-5-5",
    skepticModel: "claude-sonnet-5-5",
    ...AUTHOR,
    gateTimeLimitSeconds: 600,
    githubRepo: "owner/target",
    ghExecutable: process.execPath,
    dockerExecutable: process.execPath,
    containerName: "test-container",
    containerProjectFolder: "/work/project",
    testCommands: [["check-types"], ["check-a", "--shard=1/1"]],
    testTimeLimitSeconds: 60,
    installTimeLimitSeconds: 60,
    idleWaitSeconds: 300,
    flakyCheckSeconds: 0,
    maxShiftUsd: 10,
    maxMergeFiles: 2,
    maxMergeLines: 60,
    autoMerge: true,
    reportIssue: false,
    groupSmallUpdates: false,
    languages: [],
    recipes: {},
  };
}

/** A folder that tells the fake Tirion what to do in each run. */
export async function planRuns(root: string, plan: FakeRun[]) {
  const folder = path.join(root, "plan");
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "plan.json"), JSON.stringify(plan));
  const recorded = async (): Promise<RecordedRun[]> =>
    (await readdir(folder)).includes("runs.jsonl")
      ? (await readLines(path.join(folder, "runs.jsonl"))).map((line) => JSON.parse(line) as RecordedRun)
      : [];
  return { folder, recorded };
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
