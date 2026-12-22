import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import type { Clock } from "../src/clock.ts";
import { createFixer } from "../src/fixer.ts";
import type { FixRequest } from "../src/ports.ts";
import { endRun } from "../src/process-guard.ts";
import { SetupError } from "../src/setup-error.ts";
import { createFileStepLog } from "../src/step-log.ts";
import { createTirionRunner, PASSED_VARIABLES, type TirionOptions } from "../src/tirion.ts";
import { createWorktrees } from "../src/worktrees.ts";
import { GIT } from "./find-git.ts";
import type { FakeRun } from "./fixtures/fake-tirion.ts";
import { readStepLog } from "./helpers.ts";
import { AUTHOR, createTarget, FAKE_TIRION, gitIn, isAlive, planRuns } from "./target-repo.ts";

const job = { id: "job-1", title: "Fix one thing", instructions: "Fix rule S7773 in a.txt." };
const START = Date.parse("2026-12-21T18:00:00Z");
const GOOD: FakeRun = { write: { "a.txt": "fixed\n" } };

/** A clock that jumps ahead instead of waiting. */
function fastClock(): Clock & { slept: number } {
  const clock = {
    slept: 0,
    now: () => new Date(START + clock.slept),
    sleep: async (ms: number) => void (clock.slept += ms),
  };
  return clock;
}

async function setUp(plan: FakeRun[], tirion: Partial<TirionOptions> = {}) {
  const target = await createTarget();
  const { folder: planFolder, recorded } = await planRuns(target.root, plan);
  const worktrees = createWorktrees({
    targetRepo: target.repo,
    worktreesFolder: target.worktreesFolder,
    recordsFolder: path.join(target.root, "state", "worktrees"),
    fetchBase: async () => target.base,
    gitExecutable: GIT,
    ...AUTHOR,
  });
  const { path: worktreePath } = await worktrees.prepare(job);
  const clock = fastClock();
  const stateFolder = path.join(target.root, "state", "fixer");
  const fixer = createFixer({
    worktrees,
    runTirion: createTirionRunner({
      executable: process.execPath,
      leadingArguments: [FAKE_TIRION, planFolder],
      model: "claude-sonnet-5-5",
      effort: "medium",
      timeLimitSeconds: 60,
      ...tirion,
    }),
    log: createFileStepLog(path.join(target.root, "runs")),
    stateFolder,
    waitSeconds: 1800,
    clock,
  });
  const request: FixRequest = { job, attempt: 1, worktreePath, resetTo: target.base, feedback: null };
  const activityFile = path.join(stateFolder, "job-1.json");
  return { ...target, fixer, request, recorded, worktreePath, clock, activityFile };
}

test("a good run is committed, and Tirion got the right arguments, task and variables", async () => {
  vi.stubEnv("ANTHROPIC_API_KEY", "secret");
  vi.stubEnv("CLAUDE_CONFIG_DIR", "secret");
  vi.stubEnv("GH_TOKEN", "secret");
  vi.stubEnv("GITHUB_TOKEN", "secret");
  vi.stubEnv("SONAR_TOKEN", "secret");
  vi.stubEnv("TIRION_BUILD_PROVIDER_PROFILE", "another-provider");
  onTestFinished(() => void vi.unstubAllEnvs());
  const usage = { input_tokens: 52_000, output_tokens: 500 };
  const { fixer, request, recorded, worktreePath, root, activityFile } = await setUp([
    { ...GOOD, report: { usage, effective_model: "claude-sonnet-5-5" }, stderr: "a note\n" },
  ]);

  const result = await fixer.fix(request);
  expect(result).toEqual({ status: "committed", commit: gitIn(worktreePath, "rev-parse", "HEAD") });
  expect(gitIn(worktreePath, "show", "HEAD:a.txt")).toBe("fixed");
  expect(gitIn(worktreePath, "log", "-1", "--format=%B")).toBe(
    "Fix one thing\n\nNightShift-Job: job-1\nNightShift-Attempt: 1",
  );
  expect(existsSync(activityFile)).toBe(false);

  const [run] = await recorded();
  expect(run!.args).toEqual([
    "--prompt", expect.stringContaining("Complete the task given on stdin"),
    "--cd", worktreePath, "--access", "workspace", "--prompt-permission-mode", "fail-on-ask",
    "--deny-tool", "shell", "--timeout", "60", "--format", "result-json",
    "--build-base-model", "claude-sonnet-5-5", "--reasoning-effort", "medium",
  ]);
  expect(run!.env["TIRION_BUILD_PROVIDER_PROFILE"]).toBe("claude_code");
  expect(run!.stdin).toContain("Fix rule S7773 in a.txt.");
  expect(run!.stdin).toContain("Do not install packages, do not run tests and do not commit");
  expect(run!.stdin).not.toContain("rejected");
  expect(Object.keys(run!.env).filter((name) => /^(ANTHROPIC|CLAUDE|GH_|GITHUB_|SONAR)/i.test(name))).toEqual([]);
  expect(PASSED_VARIABLES.filter((name) => /^(ANTHROPIC|CLAUDE|GH_|GITHUB_|SONAR)/i.test(name))).toEqual([]);

  const log = await readStepLog(root);
  expect(log).toMatchObject([
    { event: "asked", data: { agent: "fixer" } },
    { event: "tirion", detail: "success", data: { exitCode: 0, usage, stderr: "a note", durationMs: expect.any(Number) } },
    { event: "changed", data: { files: ["a.txt"] } },
  ]);
});

test("Tirion's home folder is filled in when the variable is not set", async () => {
  vi.stubEnv("TIRION_HOME", undefined);
  vi.stubEnv("LOCALAPPDATA", path.resolve("local-app-data"));
  onTestFinished(() => void vi.unstubAllEnvs());
  const { fixer, request, recorded } = await setUp([GOOD]);
  await fixer.fix(request);
  expect((await recorded())[0]!.env["TIRION_HOME"]).toBe(path.resolve("local-app-data", "Tirion"));
});

test.each<[string, FakeRun, string]>([
  ["no changes", {}, "no files were changed"],
  ["a forbidden file", { write: { ".github/workflows/ci.yml": "on: push\n" } }, "forbidden file"],
  ["its own commit", { ...GOOD, git: [[
    "-c", "user.name=T", "-c", "user.email=t@localhost", "-c", "core.hooksPath=none", "commit", "-qam", "Mine",
  ]] }, "its own commit"],
  ["exit code 1", { ...GOOD, exitCode: 1, stderr: "warning: step limit\n" }, "warning: step limit"],
  ["a timeout", { ...GOOD, exitCode: 143 }, "time limit"],
])("%s is a rejected attempt, and nothing is committed", async (_name, run, reason) => {
  const { fixer, request, recorded, repo, activityFile } = await setUp([run]);
  expect(await fixer.fix(request)).toEqual({ status: "rejected", reason: expect.stringContaining(reason) });
  expect(await recorded()).toHaveLength(1);
  expect(existsSync(activityFile)).toBe(false);
  expect(gitIn(repo, "log", "--format=%an", "nightshift/job-1")).not.toContain(AUTHOR.authorName);
});

test("a retry starts from a clean worktree and gives the reason", async () => {
  const { fixer, request, recorded, worktreePath } = await setUp([
    { write: { "leftover.txt": "x", ".github/x.yml": "x" } }, GOOD,
  ]);
  await fixer.fix(request);
  const result = await fixer.fix({ ...request, attempt: 2, feedback: "2 tests failed" });

  expect(result.status).toBe("committed");
  expect(gitIn(worktreePath, "show", "--format=", "--name-only", "HEAD")).toBe("a.txt");
  expect((await recorded())[1]!.stdin).toMatch(/last attempt was rejected[^]*2 tests failed/);
});

test("temporary problems are waited out, logged, and do not use up the attempt", async () => {
  const { fixer, request, recorded, clock, root } = await setUp([
    { write: { "half-done.txt": "x" }, exitCode: 75, stderr: "connection lost\n" },
    { exitCode: 1, stderr: "quota exhausted; resets in 2h 5m (2026-12-22 01:35)\n" },
    GOOD,
  ]);
  expect(await fixer.fix(request)).toMatchObject({ status: "committed" });
  expect(await recorded()).toHaveLength(3);
  expect(clock.slept).toBe((30 + 126) * 60_000);

  const log = await readStepLog(root);
  expect(log.map(({ event }) => event)).toEqual([
    "asked", "tirion", "paused", "resumed", "asked", "tirion", "paused", "resumed", "asked", "tirion", "changed",
  ]);
  expect(log.every(({ attempt }) => attempt === 1)).toBe(true);
  expect(log[1]).toMatchObject({ data: { exitCode: 75, stderr: "connection lost" } });
  expect(log[2]).toMatchObject({ data: { until: "2026-12-21T18:30:00.000Z" } });
  expect(log[6]).toMatchObject({ detail: expect.stringContaining("quota exhausted") });
});

test("a restart during a pause waits only for the rest of it", async () => {
  const { fixer, request, recorded, clock, activityFile } = await setUp([GOOD]);
  await mkdir(path.dirname(activityFile), { recursive: true });
  const until = new Date(START + 90_000).toISOString();
  await writeFile(activityFile, JSON.stringify({ kind: "paused", until, reason: "usage limit" }));

  expect(await fixer.fix(request)).toMatchObject({ status: "committed" });
  expect(clock.slept).toBe(90_000);
  expect(await recorded()).toHaveLength(1);
});

test.each<[string, FakeRun]>([
  ["exit code 2", { exitCode: 2, stderr: "unknown option\n" }],
  ["exit code 3", { exitCode: 3, stderr: "not found\n" }],
  ["no sign-in", { exitCode: 1, stderr: "Claude Code isn't signed in\n" }],
])("%s stops the crew without a second try", async (_name, run) => {
  const { fixer, request, recorded } = await setUp([run, GOOD]);
  await expect(fixer.fix(request)).rejects.toThrow(SetupError);
  expect(await recorded()).toHaveLength(1);
});

test("a missing Tirion stops the crew", async () => {
  const { fixer, request } = await setUp([], { executable: path.resolve("no-such-tirion.exe") });
  await expect(fixer.fix(request)).rejects.toThrow(/ENOENT/);
  await expect(fixer.fix(request)).rejects.toThrow(SetupError);
});

test("a Tirion that ignores its time limit is stopped with its children", async () => {
  const { fixer, request, recorded } = await setUp([{ hang: true }], { timeLimitSeconds: 3, graceMs: 0 });
  expect(await fixer.fix(request)).toEqual({ status: "rejected", reason: expect.stringContaining("time limit") });
  const [run] = await recorded();
  await vi.waitFor(() => expect([isAlive(run!.pid), isAlive(run!.childPid!)]).toEqual([false, false]), 5_000);
}, 60_000);

test("ending a run leaves other processes alone, and refuses an id it did not make", async () => {
  const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", randomUUID()], { stdio: "ignore" });
  onTestFinished(() => void bystander.kill("SIGKILL"));
  await endRun(randomUUID());
  expect(isAlive(bystander.pid!)).toBe(true);
  await expect(endRun("")).rejects.toThrow("Invalid run id");
}, 30_000);

test("the running Tirion is on record while it works", async () => {
  const { fixer, request, recorded, activityFile } = await setUp([{ hang: true }], { timeLimitSeconds: 5, graceMs: 0 });
  const fixing = fixer.fix(request);
  await vi.waitFor(async () => expect(await recorded()).toHaveLength(1), { timeout: 20_000, interval: 25 });
  const activity = JSON.parse(await readFile(activityFile, "utf8")) as { kind: string; runId: string };
  expect(activity.kind).toBe("running");
  expect((await recorded())[0]!.args[1]).toContain(activity.runId);
  await fixing;
}, 60_000);
