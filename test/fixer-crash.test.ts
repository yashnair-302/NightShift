import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test, vi } from "vitest";
import type { JobResult } from "../src/crew.ts";
import { readGitHub, writeFakes } from "./fake-services.ts";
import type { FakeGitHub } from "./fixtures/fake-gh.ts";
import type { FakeRun } from "./fixtures/fake-tirion.ts";
import { readStepLog } from "./helpers.ts";
import { createTarget, gitIn, isAlive, planRuns, settingsFor } from "./target-repo.ts";

const SCRIPT = fileURLToPath(new URL("./fixtures/fixer-process.ts", import.meta.url));
const WAIT = { timeout: 60_000, interval: 25 };

async function setUp(plan: FakeRun[], waitSeconds: number, github?: Partial<FakeGitHub>) {
  const target = await createTarget();
  const services = await writeFakes(target.root, target.origin, github);
  const { folder, recorded } = await planRuns(target.root, plan);
  const settingsFile = path.join(target.root, "settings.json");
  await writeFile(settingsFile, JSON.stringify({ ...settingsFor(target), waitSeconds }));
  const start = () => {
    const steps = github === undefined ? "fixer" : "all";
    const child = spawn(process.execPath, [SCRIPT, target.root, settingsFile, folder, services, steps], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    onTestFinished(() => void child.kill("SIGKILL"));
    return child;
  };
  const finish = async (): Promise<JobResult[]> => {
    const child = start();
    const [output] = await Promise.all([text(child.stdout), once(child, "exit")]);
    return JSON.parse(output) as JobResult[];
  };
  const worktree = path.join(target.worktreesFolder, "crash-job");
  return { ...target, services, recorded, start, finish, worktree };
}

test.each([
  ["after the push, before the pull request is opened", "before open"],
  ["after the pull request is opened, before it is saved", "after open"],
  ["after the merge, before it is saved", "after merge"],
] as const)("a crew killed %s ends with one pull request and one merge", async (_name, hang) => {
  const { origin, base, services, recorded, start, finish } = await setUp([{ write: { "a.txt": "fixed\n" } }], 1, { hang });
  const crew = start();
  await vi.waitFor(() => expect(existsSync(path.join(services, "hanging.txt"))).toBe(true), WAIT);
  const exited = once(crew, "exit");
  crew.kill("SIGKILL");
  await exited;
  const pushed = gitIn(origin, "rev-parse", "nightshift/crash-job");

  const mergeCommit = expect.stringMatching(/^[0-9a-f]{40}$/) as string;
  expect(await finish()).toMatchObject([
    { finished: true, state: { outcome: "merged", attempt: 1, commit: pushed, prNumber: 1, mergeCommit } },
  ]);
  expect((await readGitHub(services)).pulls).toHaveLength(1);
  expect(await recorded()).toHaveLength(1);
  expect(gitIn(origin, "rev-list", "--count", `${base}..master`)).toBe("1");
  expect(gitIn(origin, "show", "master:a.txt")).toBe("fixed");
  expect(gitIn(origin, "branch", "--format=%(refname:short)")).toBe("master");
}, 120_000);

test("a crew killed while Tirion runs ends that Tirion, and only one fix is committed", async () => {
  const { root, repo, base, worktree, recorded, start, finish } = await setUp([
    { hang: true, write: { "first.txt": "from the killed run\n" } },
    { write: { "second.txt": "from the restarted run\n" } },
  ], 1);
  const crew = start();
  await vi.waitFor(async () => expect(await recorded()).toHaveLength(1), WAIT);
  const [first] = await recorded();
  onTestFinished(() => {
    for (const pid of [first!.pid, first!.childPid!].filter(isAlive)) {
      process.kill(pid, "SIGKILL");
    }
  });
  const exited = once(crew, "exit");
  crew.kill("SIGKILL");
  await exited;
  // The point of the test: Tirion and its child outlive the crew and keep editing the worktree.
  expect([isAlive(first!.pid), isAlive(first!.childPid!)]).toEqual([true, true]);

  expect(await finish()).toMatchObject([{ finished: true, state: { outcome: "merged", attempt: 1 } }]);

  expect([isAlive(first!.pid), isAlive(first!.childPid!)]).toEqual([false, false]);
  expect(await recorded()).toHaveLength(2);
  expect(gitIn(repo, "rev-list", "--count", `${base}..nightshift/crash-job`)).toBe("1");
  expect(gitIn(repo, "diff", "--name-only", base, "nightshift/crash-job")).toBe("second.txt");
  expect(existsSync(path.join(worktree, "late-parent.txt"))).toBe(false);
  expect(existsSync(path.join(worktree, "late-child.txt"))).toBe(false);
  expect(await readFile(path.join(repo, "a.txt"), "utf8")).toBe("the owner's unsaved work\n");
  expect((await readStepLog(root)).filter(({ event }) => event === "changed")).toHaveLength(1);
}, 120_000);

test("a wrong Tirion configuration stops the crew, and the job resumes on the same attempt", async () => {
  const message = 'Build Provider profile "claude_code" is not defined in the admitted settings';
  const { repo, base, recorded, finish } = await setUp([
    { exitCode: 1, stderr: `${message}\n` },
    { write: { "a.txt": "fixed\n" } },
  ], 1);

  expect(await finish()).toEqual([
    { finished: false, jobId: "crash-job", error: expect.stringContaining(message), stopsCrew: true },
  ]);
  expect(await recorded()).toHaveLength(1);
  expect(await finish()).toMatchObject([{ finished: true, state: { outcome: "merged", attempt: 1 } }]);
  expect(await recorded()).toHaveLength(2);
  expect(gitIn(repo, "rev-list", "--count", `${base}..nightshift/crash-job`)).toBe("1");
}, 120_000);

test("a crew killed during a pause finishes the wait after a restart, on the same attempt", async () => {
  const { root, recorded, start, finish } = await setUp([
    { exitCode: 75, stderr: "connection lost\n" },
    { write: { "a.txt": "fixed\n" } },
  ], 15);
  const crew = start();
  const pauses = async () => (await readStepLog(root)).filter(({ event }) => event === "paused");
  await vi.waitFor(async () => expect(await pauses()).toHaveLength(1), WAIT);
  const exited = once(crew, "exit");
  crew.kill("SIGKILL");
  await exited;
  expect(await recorded()).toHaveLength(1);

  expect(await finish()).toMatchObject([{ finished: true, state: { outcome: "merged", attempt: 1 } }]);
  expect(await recorded()).toHaveLength(2);
  const [before, after] = await pauses();
  expect(after!.data).toEqual(before!.data);
  const resumed = (await readStepLog(root)).find(({ event }) => event === "resumed");
  expect(Date.parse(resumed!.time)).toBeGreaterThanOrEqual(Date.parse(String(before!.data!["until"])));
}, 120_000);
