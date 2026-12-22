/* A container that goes away, packages that do not fit the base branch, and tests that run out of time. Without git. */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { createBaseTests } from "../src/base-tests.ts";
import type { Clock } from "../src/clock.ts";
import { createContainerFolders } from "../src/container-folder.ts";
import { createTestRunner } from "../src/container-tests.ts";
import { createContainerPatience, type WithContainer } from "../src/container-wait.ts";
import { runJob } from "../src/crew.ts";
import { countVulnerable } from "../src/dependency-scout.ts";
import type { ChangeReader } from "../src/diff.ts";
import { ContainerAway, ContainerRestarted, createContainer } from "../src/docker.ts";
import { createFixer } from "../src/fixer.ts";
import { createFlakyChecks } from "../src/flaky-check.ts";
import type { Job } from "../src/job.ts";
import { createLockfileMaker } from "../src/lockfile.ts";
import { troublesIn } from "../src/log-story.ts";
import type { Change } from "../src/ports.ts";
import { rememberForAnHour } from "../src/remembered.ts";
import { SetupError } from "../src/setup-error.ts";
import { ShiftOver } from "../src/shift-over.ts";
import { createShiftWatch } from "../src/shift-watch.ts";
import type { LoggedEntry, StepLog } from "../src/step-log.ts";
import { createTestRecords } from "../src/test-record.ts";
import { FAILED, fakeContainer, gitWithLockfile, TIMED_OUT } from "./fake-container.ts";
import { fastClock } from "./fake-sonar.ts";
import { crewOptions, temporaryDirectory } from "./helpers.ts";
import { recordingPorts } from "./recording-ports.ts";

const MINUTE = 60_000;
const NOW = Date.parse("2026-12-21T18:00:00Z");
const PLACE = { jobId: "job-1", step: "tests", attempt: 1 } as const;
const JOB: Job = { id: "job-1", title: "Fix one thing", instructions: "Fix it." };
const NEVER: Clock = { now: () => new Date(NOW), sleep: () => new Promise(() => {}) };

/** The container comes back after this many minutes, on the test's own clock. */
function clockWithReturn(state: { isRunning: boolean }, minutes: number) {
  const clock = fastClock(NOW);
  let awayFor = 0;
  const sleep = async (ms: number): Promise<void> => {
    await clock.sleep(ms);
    awayFor += state.isRunning ? 0 : ms;
    if (awayFor >= minutes * MINUTE) {
      [state.isRunning, awayFor] = [true, 0];
    }
  };
  return { ...clock, sleep };
}

function logOn(clock: Pick<Clock, "now">) {
  const entries: LoggedEntry[] = [];
  const log: StepLog = { write: async (entry) => void entries.push({ ...entry, time: clock.now().toISOString() }) };
  return { entries, log, events: () => entries.map(({ event }) => event) };
}

interface Plan {
  runs?: Parameters<typeof fakeContainer>[0];
  installed?: string;
  lockfile?: string | null;
  /** The files that the job changed. */
  changed?: string[];
  minutesAway?: number;
  minutesLeft?: number;
}

async function setUp({ runs = {}, installed = "lock", lockfile = "lock", changed = ["a.txt"], minutesAway = 5, minutesLeft = 120 }: Plan = {}) {
  const root = await temporaryDirectory();
  const fake = fakeContainer(runs, installed);
  const clock = clockWithReturn(fake.state, minutesAway);
  const written = logOn(clock);
  const endsAt = new Date(NOW + minutesLeft * MINUTE);
  const changes = { files: async () => changed.map((file) => ({ path: file, mode: "100644", oldMode: "100644" })), forbidden: async () => undefined } as unknown as ChangeReader;
  const base = {
    container: fake.container, git: gitWithLockfile(lockfile), targetRepo: root, projectFolder: "/work", commands: [["check-a"]],
    timeLimitSeconds: 600, installTimeLimitSeconds: 600, temporaryFolder: root,
  };
  const patience = (sleeper: Clock = clock): WithContainer => createContainerPatience({ container: fake.container, clock: sleeper, log: written.log, endsAt });
  /** Each call stands for a new process, which knows only what is on disk. */
  const runner = (withContainer?: WithContainer) => createTestRunner({
    ...base, changes, records: createTestRecords(path.join(root, "tests")), log: written.log, ...(withContainer === undefined ? {} : { withContainer }),
  });
  const change = (commit = "fix-1"): Change => ({ job: JOB, worktreePath: root, baseCommit: "base", commit, checks: {} });
  return { root, ...fake, ...written, clock, endsAt, base, patience, runner, change };
}

describe("what Docker says", () => {
  const RUN = { exitCode: 0, stdout: "", stderr: "", timedOut: false };

  test.each<[string, object, string]>([
    ["no answer", { timedOut: true, exitCode: -1 }, "Docker does not answer. Start Docker Desktop"],
    ["no container", { exitCode: 1, stderr: "No such container" }, "Docker or the container c does not answer. Start both"],
    ["a stopped one", { stdout: "false false x" }, "The container c is not running. Start it"],
    ["a paused one", { stdout: "true true x" }, "The container c is not running. Start it"],
  ])("%s is a setup problem that a shift can wait for", async (_name, run, message) => {
    const error: unknown = await createContainer(async () => ({ ...RUN, ...run }), "c").startedAt().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ContainerAway);
    expect(error).toBeInstanceOf(SetupError);
    expect((error as Error).message).toContain(message);
  });

  test("a missing Docker program is no reason to wait", async () => {
    const error: unknown = await createContainer(async () => ({ ...RUN, exitCode: -1, startProblem: "ENOENT" }), "c").startedAt().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(SetupError);
    expect(error).not.toBeInstanceOf(ContainerAway);
  });
});

describe("waiting for the container", () => {
  test("looks again every minute, then repeats the work, and the report says how long it took", async () => {
    const { state, clock, entries, events, patience } = await setUp({ minutesAway: 7 });
    state.isRunning = false;
    const work = vi.fn(async () => {
      if (!state.isRunning) {
        throw new ContainerAway("The container is not running.", "Start it.");
      }
      return "done";
    });
    expect(await patience()(PLACE, work)).toBe("done");
    expect(work).toHaveBeenCalledTimes(2);
    expect(events()).toEqual(["paused", "resumed"]);
    expect(clock.now().getTime()).toBe(NOW + 7 * MINUTE);
    expect(troublesIn(entries)).toMatchObject([{ text: "pause of 7 min (job-1, tests): it waits for Docker or the container: The container is not running." }]);
  });

  test("the heartbeat says what it waits for and how long", async () => {
    const { state, container, clock, endsAt } = await setUp({ minutesAway: 30 });
    state.isRunning = false;
    const watch = createShiftWatch({ write: async () => {} }, [], () => clock.now());
    const said: string[] = [];
    const sleeper = { now: () => clock.now(), sleep: async (ms: number) => {
      await clock.sleep(ms);
      said.push(watch.doing());
    } };
    const work = async () => void (await container.startedAt());
    await createContainerPatience({ container, clock: sleeper, log: watch.log, endsAt })(PLACE, work);
    expect(said).toContain("paused since 2026-12-21T18:00:00.000Z, for 20 min, until Docker or the container answers again (job job-1, step tests, try 1)");
  });

  test("ends with the shift", async () => {
    const { container, state, clock, endsAt, events, patience } = await setUp({ minutesAway: 1_000, minutesLeft: 10 });
    state.isRunning = false;
    const wait = () => patience()(PLACE, () => container.startedAt());
    await expect(wait()).rejects.toThrow(ShiftOver);
    expect(clock.now()).toEqual(endsAt);
    await expect(wait()).rejects.toThrow(ShiftOver);
    expect(events()).toEqual(["paused"]);
  });

  test("never waits for another setup problem, also not for one that comes up meanwhile", async () => {
    const { clock, log, endsAt, patience } = await setUp();
    await expect(patience()(PLACE, async () => Promise.reject(new SetupError("no packages")))).rejects.toThrow("no packages");
    const gone = createContainerPatience({ container: { startedAt: async () => Promise.reject(new SetupError("no Docker program")) }, clock, log, endsAt });
    await expect(gone(PLACE, async () => Promise.reject(new ContainerAway("away", "")))).rejects.toThrow("no Docker program");
  });

  test("work that always ends the container is repeated three times only", async () => {
    const { patience } = await setUp();
    const work = vi.fn(async () => Promise.reject(new ContainerRestarted("restarted")));
    const error: unknown = await patience()(PLACE, work).catch((reason: unknown) => reason);
    expect(work).toHaveBeenCalledTimes(4);
    expect(error).not.toBeInstanceOf(SetupError);
    expect((error as Error).message).toContain("went away 4 times");
  });
});

describe("a job's tests while the container goes away", () => {
  test.each(["check-a", "nightshift-prepare", "nightshift-clean", "cat"])("a stop during %s is waited out, and no try is used", async (moment) => {
    const { runner, patience, change, events, count } = await setUp({ runs: { [moment]: ["stop"] } });
    expect(await runner(patience()).run(change(), 1)).toEqual({ passed: true });
    expect(events()).toEqual(["paused", "resumed"]);
    expect(count("check-a")).toBeGreaterThan(0);
  });

  test("a restart during the tests repeats them at once", async () => {
    const { runner, patience, change, clock, count } = await setUp({ runs: { "check-a": ["restart"] } });
    expect(await runner(patience()).run(change(), 1)).toEqual({ passed: true });
    expect(count("check-a")).toBe(2);
    expect(clock.now().getTime()).toBe(NOW);
  });

  test("outside a shift it stops at once", async () => {
    const { runner, change, state } = await setUp({ runs: { "check-a": ["stop"] } });
    await expect(runner().run(change(), 1)).rejects.toThrow(ContainerAway);
    state.isRunning = true;
    expect(await runner().run(change(), 1)).toEqual({ passed: true });
  });

  test("an end time during the pause leaves the job at its step, and a kill at any moment gives no try away", async () => {
    const { root, runner, patience, change, state, count } = await setUp({ runs: { "check-a": ["stop"] }, minutesAway: 1_000, minutesLeft: 10 });
    const calls: string[] = [];
    const options = (withContainer: WithContainer) =>
      crewOptions(root, recordingPorts((call) => calls.push(call), { tests: { run: (_change, attempt) => runner(withContainer).run(change(), attempt) } }));
    expect(await runJob(JOB, options(patience()))).toMatchObject({ finished: false, shiftOver: true, stopsCrew: false });

    // Killed while it waits. Before its pause it could still see the container come back, and run the tests itself.
    await new Promise<void>((resolve) => {
      const log: StepLog = { write: async ({ event }) => (event === "paused" ? resolve() : undefined) };
      const container = { startedAt: () => Promise.reject(new ContainerAway("away", "")) };
      void runJob(JOB, options(createContainerPatience({ container, clock: NEVER, log, endsAt: new Date(NOW + MINUTE) })));
    });
    expect(calls.filter((call) => call === "tests")).toHaveLength(2);
    state.isRunning = true;
    expect(await runJob(JOB, options(patience()))).toMatchObject({ finished: true, state: { outcome: "merged", attempt: 1 } });
    expect(calls.filter((call) => call === "fix")).toHaveLength(1);
    expect(count("check-a")).toBe(2);
  });

  test.each(["nightshift-clean", "nightshift-prepare", "check-a"])("a kill during %s after the pause runs the tests again", async (moment) => {
    const { runner, patience, change, hanging } = await setUp({ runs: { cat: ["stop"], [moment]: ["hang"] } });
    void runner(patience()).run(change(), 1);
    await hanging;
    expect(await runner(patience()).run(change(), 1)).toEqual({ passed: true });
  });
});

describe("packages that do not fit the base branch", () => {
  const OUTDATED = { installed: "an older lock" };

  test("are installed in the job's own folder, although the job changed no package file", async () => {
    const { runner, change, calls } = await setUp(OUTDATED);
    expect(await runner().run(change(), 1)).toEqual({ passed: true });
    expect(calls).toEqual(["cat", "nightshift-clean", "nightshift-prepare", "npm", "check-a", "nightshift-clean"]);
    const same = await setUp();
    await same.runner().run(same.change(), 1);
    expect(same.count("npm")).toBe(0);
    const none = await setUp({ ...OUTDATED, lockfile: null });
    await none.runner().run(none.change(), 1);
    expect([none.count("cat"), none.count("npm")]).toEqual([0, 0]);
  });

  test("that cannot be installed cost the job no try; after three installs it is parked", async () => {
    const { root, runner, change, count } = await setUp({ ...OUTDATED, runs: { npm: [FAILED, FAILED, FAILED] } });
    const calls: string[] = [];
    const options = crewOptions(root, recordingPorts((call) => calls.push(call), { tests: { run: (_change, attempt) => runner().run(change(), attempt) } }));
    for (const number of [1, 2]) {
      expect(await runJob(JOB, options)).toMatchObject({ finished: false, stopsCrew: false, error: expect.stringContaining(`could not be installed, try ${number} of 3`) });
    }
    expect(await runJob(JOB, options)).toMatchObject({
      finished: true,
      state: {
        outcome: "parked", attempt: 1, prNumber: null, checks: { tests: "not run, because the packages could not be installed" },
        parkReason: expect.stringMatching(/^the packages could not be installed in 3 tries[^]*it broke/), firstFailure: null,
      },
    });
    expect(calls).toEqual(["claim", "worktree", "fix", "tests", "tests", "tests"]);
    expect([count("npm"), count("check-a")]).toEqual([3, 0]);
  });

  test("a crash during an install counts, so it gives no further one", async () => {
    const { runner, change, hanging, count } = await setUp({ ...OUTDATED, runs: { npm: [FAILED, FAILED, "hang"] } });
    await expect(runner().run(change(), 1)).rejects.toThrow("try 1 of 3");
    await expect(runner().run(change(), 1)).rejects.toThrow("try 2 of 3");
    void runner().run(change(), 1);
    await hanging;
    expect(await runner().run(change(), 1)).toMatchObject({ passed: false, isFinal: true, reason: expect.stringContaining("in 3 tries") });
    expect(count("npm")).toBe(3);
  });

  test("a good install and a container that goes away do not count", async () => {
    const { runner, patience, change, root, hanging } = await setUp({ ...OUTDATED, runs: { npm: [FAILED, "stop", {}], "check-a": ["hang"] } });
    const installs = async () => (await createTestRecords(path.join(root, "tests")).read(JOB.id)).installs;
    await expect(runner(patience()).run(change(), 1)).rejects.toThrow("try 1 of 3");
    void runner(patience()).run(change(), 1);
    await hanging;
    expect(await installs()).toBe(1);
    expect(await runner(patience()).run(change(), 1)).toEqual({ passed: true });
    expect(await installs()).toBe(1);
  });

  test("a job that changes the packages itself is still rejected if they cannot be installed", async () => {
    const { runner, change, count } = await setUp({ changed: ["package-lock.json"], runs: { npm: [FAILED] } });
    expect(await runner().run(change(), 1)).toEqual({ passed: false, reason: expect.stringContaining("The packages could not be installed.") });
    expect(count("cat")).toBe(0);
  });

  test("a count that cannot be read stops only this job's tests", async () => {
    const { root, runner, change } = await setUp({ ...OUTDATED, runs: { npm: [FAILED] } });
    await expect(runner().run(change(), 1)).rejects.toThrow("try 1 of 3");
    const file = path.join(root, "tests", "job-1.json");
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ installs: 1 });
    for (const text of ["{", "{}"]) {
      await writeFile(file, text);
      await expect(runner().run(change(), 1)).rejects.toThrow("does not say how often");
    }
  });
});

describe("tests that only run out of time", () => {
  test("run once more, and may pass then", async () => {
    const { runner, change, count, entries } = await setUp({ runs: { "check-a": [TIMED_OUT] } });
    expect(await runner().run(change(), 1)).toEqual({ passed: true });
    expect(count("check-a")).toBe(2);
    expect(troublesIn(entries)).toMatchObject([{ text: "job-1: the tests only ran out of time, in run 1 of 2" }]);
  });

  test("park the job after the second time, without the babysitter or Tirion", async () => {
    const { root, runner, change, count } = await setUp({ runs: { "check-a": [TIMED_OUT, TIMED_OUT] } });
    const brief = vi.fn(async () => null);
    const calls: string[] = [];
    const ports = recordingPorts((call) => calls.push(call), { babysitter: { brief }, tests: { run: (_change, attempt) => runner().run(change(), attempt) } });
    expect(await runJob(JOB, crewOptions(root, ports))).toMatchObject({ state: { outcome: "parked", attempt: 1, parkReason: expect.stringContaining("ran out of time") } });
    expect(calls).toEqual(["claim", "worktree", "fix", "tests"]);
    expect(brief).not.toHaveBeenCalled();
    // Killed before the result was saved: no third run.
    expect(await runner().run(change(), 1)).toMatchObject({ passed: false, isFinal: true });
    expect(count("check-a")).toBe(2);
    // A second fix has tests of its own.
    expect(await runner().run(change("fix-2"), 2)).toEqual({ passed: true });
  });

  test("a crash in the second run gives one run more, not two", async () => {
    const { runner, change, hanging, count } = await setUp({ runs: { "check-a": [TIMED_OUT, "hang", TIMED_OUT, TIMED_OUT] } });
    void runner().run(change(), 1);
    await hanging;
    expect(await runner().run(change(), 1)).toMatchObject({ passed: false, isFinal: true });
    expect(count("check-a")).toBe(3);
  });

  test("another failure next to it is an ordinary one", async () => {
    const { base, change, log, root } = await setUp();
    const { container, count } = fakeContainer({ "check-a": [TIMED_OUT], "check-b": [FAILED] });
    const changes = { files: async () => [] } as unknown as ChangeReader;
    const runner = createTestRunner({ ...base, container, commands: [["check-a"], ["check-b"]], changes, records: createTestRecords(root), log });
    const verdict = await runner.run(change(), 1);
    expect(verdict).toMatchObject({ passed: false, reason: expect.stringContaining("it broke") });
    expect(verdict).not.toHaveProperty("isFinal");
    expect(count("check-a")).toBe(1);
  });
});

describe("the other work in the container", () => {
  test("a lockfile is made again after a pause, but Tirion does not run again", async () => {
    const { root, container, base, patience, log, events } = await setUp({ runs: { npm: ["stop"], cat: [{ stdout: '{"lockfileVersion":3}' }] } });
    await writeFile(path.join(root, "package.json"), "{}");
    const lockfiles = createLockfileMaker({ folders: createContainerFolders(container, root), git: gitWithLockfile("{}"), targetRepo: root, installTimeLimitSeconds: 60 });
    const runTirion = vi.fn(async () => ({ exitCode: 0, stdout: "{}", stderr: "", timedOut: false, durationMs: 1 }));
    const worktree = { path: root, reset: async () => {}, commit: async () => ({ status: "committed" as const, commit: "new", files: [] }) };
    const fixer = createFixer({
      worktrees: { prepare: async () => ({ path: root, baseCommit: "base" }), open: async () => worktree },
      runTirion, log, stateFolder: path.join(root, "fixer"), waitSeconds: 1, lockfiles, withContainer: patience(),
    });
    const job: Job = { ...JOB, package: { kind: "update", name: "a", from: "1.0.0", to: "1.0.1", range: "^1.0.0", level: "patch", vulnerability: null, releasedAt: null } };
    expect(await fixer.fix({ job, attempt: 1, worktreePath: root, resetTo: base.targetRepo, feedback: null })).toMatchObject({ status: "committed" });
    expect(runTirion).toHaveBeenCalledTimes(1);
    expect(events()).toEqual(["asked", "tirion", "paused", "resumed", "npm", "changed"]);
  });

  test.each(["stop", "restart"] as const)("the vulnerable packages are counted again after a %s", async (trouble) => {
    const packages = JSON.stringify({ lockfileVersion: 3 });
    const { container, base, clock, root, patience, events } = await setUp({ installed: packages, runs: { npm: [trouble, {}, { exitCode: 1, stdout: '{"vulnerabilities":{"a":{},"b":{}}}' }] } });
    const files = new Map([["package.json", "100644"], ["package-lock.json", "100644"]]);
    const options = {
      ...base, container, git: gitWithLockfile(packages), folders: createContainerFolders(container, root), base: { commit: "base", files }, remember: rememberForAnHour(clock), withContainer: patience(),
    };
    expect(await countVulnerable(options)).toBe(2);
    expect(events()).toEqual(["paused", "resumed"]);
  });

  test("a flaky test check goes on after a pause, unless too little time is left", async () => {
    const flaky = async (minutesAway: number, minutesLeft: number) => {
      const night = await setUp({ runs: { "check-a": ["stop"] }, minutesAway, minutesLeft });
      const checks = createFlakyChecks({
        file: path.join(night.root, "flaky.json"), everySeconds: 900, until: night.endsAt, clock: night.clock, tests: createBaseTests(night.base),
        fetchBase: async () => "c1", log: night.log, withContainer: night.patience(),
      });
      await checks.runIfDue();
      return night.entries.map(({ event, detail }) => `${event} ${detail}`);
    };
    expect((await flaky(5, 120)).at(-1)).toContain("1 of 1 test commands passed");
    expect((await flaky(50, 80)).at(-1)).toContain("too little time was left");
    expect((await flaky(500, 80)).at(-1)).toMatch(/^unfinished the shift ended while it waited/);
  });
});
