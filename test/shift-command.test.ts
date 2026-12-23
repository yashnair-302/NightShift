import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { runCli } from "../src/cli.ts";
import { updateJobId } from "../src/dependency-scout.ts";
import type { QueueEntry } from "../src/queue.ts";
import type { TestSeams } from "../src/services.ts";
import type { Settings } from "../src/settings.ts";
import { folderName } from "../src/shift-record.ts";
import { readLog } from "../src/step-log.ts";
import { fastClock, stubSonar } from "./fake-sonar.ts";
import { readGitHub, seamsFor, sonarAnswer, writeFakes } from "./fake-services.ts";
import type { FakeAnswer, RecordedAnswer } from "./fixtures/fake-claude.ts";
import type { FakeDocker, RecordedDocker } from "./fixtures/fake-docker.ts";
import type { FakeRun } from "./fixtures/fake-tirion.ts";
import { readLines } from "./helpers.ts";
import { expectSimple } from "./page-words.ts";
import { createTarget, gitIn, planRuns, settingsFor } from "./target-repo.ts";

const LIMIT = 120_000;
/** For a shift that only pretends to have died. A real one would have given its lock back. */
const noLock = async () => ({ release: async () => {} });
const NOW = Date.parse("2026-12-21T18:00:00Z");
const manifest = (range: string) => `${JSON.stringify({ name: "target", dependencies: { "left-pad": range } }, null, 2)}\n`;
const LOCKFILE = JSON.stringify({
  lockfileVersion: 3, packages: { "": { dependencies: { "left-pad": "^1.2.0" } }, "node_modules/left-pad": { version: "1.2.0" } },
});
const JOB_ID = updateJobId("left-pad", "1.3.0");

const GOOD: FakeRun = { write: { "package.json": manifest("^1.3.0") }, report: { usage: { turn: { estimated_usd_micros: 500_000 } } } };
const limitedFor = (time: string): FakeRun => ({
  exitCode: 1, stderr: `quota exhausted; resets in ${time}\n`, report: { usage: { turn: { estimated_usd_micros: 250_000 } } },
});

interface Plan {
  docker?: Partial<FakeDocker>;
  tirion?: FakeRun[];
  /** What the agents answer after the dependency scout. */
  laterAnswers?: FakeAnswer[];
  settings?: Partial<Settings>;
}

async function setUp({ docker = {}, tirion = [GOOD], laterAnswers = [], settings = {} }: Plan = {}) {
  const target = await createTarget();
  await writeFile(path.join(target.repo, "package.json"), manifest("^1.2.0"));
  await writeFile(path.join(target.repo, "package-lock.json"), LOCKFILE);
  await writeFile(path.join(target.repo, "a.txt"), "original\n");
  gitIn(target.repo, "add", "--all");
  gitIn(target.repo, "commit", "--quiet", "-m", "Packages");
  gitIn(target.repo, "push", "--quiet", "origin", "master");
  const { folder: planFolder, recorded } = await planRuns(target.root, tirion);
  const answers: FakeAnswer[] = [
    { costUsd: 0.1, result: JSON.stringify({ decisions: [{ id: JOB_ID, verdict: "safe", reason: "A small step." }] }) }, ...laterAnswers,
  ];
  const npm = {
    outdated: { "left-pad": { current: "1.2.0", wanted: "1.3.0", latest: "1.3.0" } },
    times: { "left-pad": { "1.3.0": new Date(NOW - 30 * 24 * 60 * 60_000).toISOString() } },
  };
  const services = await writeFakes(target.root, target.origin, {}, { npm, ...docker }, answers);
  await mkdir(path.join(services, "fs", "work", "project"), { recursive: true });
  await writeFile(path.join(services, "fs", "work", "project", "package-lock.json"), LOCKFILE);
  const file = path.join(target.root, "settings.json");
  await writeFile(file, JSON.stringify({ ...settingsFor(target), ...settings }));
  stubSonar(({ path: address }) => {
    const master = gitIn(target.origin, "rev-parse", "master");
    if (address === "api/project_analyses/search") {
      return { analyses: [{ key: master, revision: master }] };
    }
    const branch = gitIn(target.origin, "for-each-ref", "--format=%(objectname)", `refs/heads/nightshift/${JOB_ID}`);
    return sonarAnswer(address, branch || master);
  });
  const print = vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => {
    print.mockRestore();
    errors.mockRestore();
  });
  const seams: TestSeams = { ...seamsFor(services, planFolder), clock: fastClock(NOW) };
  const run = (args: string[], changes: TestSeams = {}) => runCli(args, target.root, { ...seams, ...changes });
  const runs = path.join(target.root, "runs");
  const folderOf = (start = NOW) => path.join(runs, folderName(new Date(start)));
  /** How many shifts have a folder, and the files next to those folders. */
  const listRuns = async () => {
    const found = await readdir(runs, { withFileTypes: true });
    return { shifts: found.filter((entry) => entry.isDirectory()).length, files: found.filter((entry) => entry.isFile()).map(({ name }) => name) };
  };
  return {
    ...target, file, services, recorded, print, errors, run, runs, listRuns,
    shift: (...args: string[]) => run(["shift", file, ...args]),
    shiftWith: (until: string, changes: TestSeams) => run(["shift", file, "--until", until], changes),
    log: (start?: number) => readLog(folderOf(start)),
    report: (start?: number) => readFile(path.join(folderOf(start), "report.md"), "utf8"),
    entries: async () => (JSON.parse(await readFile(path.join(target.root, "state", "queue.json"), "utf8")) as { entries: QueueEntry[] }).entries,
    /** How the instructions of each run of an agent other than the Skeptic start. */
    asked: async () => (await readLines(path.join(services, "claude", "runs.jsonl"))).map((line) => (JSON.parse(line) as RecordedAnswer).args.at(-1)!),
  };
}

test("a shift finds a package update, runs and merges it, looks again, waits, and rechecks at the end", async () => {
  const { shift, root, origin, print, recorded, log: readShiftLog, report, run, file } = await setUp();
  expect(await shift("--until", "2026-12-21T18:30:00Z")).toBe(0);

  expect(await recorded()).toHaveLength(1);
  expect(gitIn(origin, "show", "master:package.json")).toBe(manifest("^1.3.0").trim());
  const queue = JSON.parse(await readFile(path.join(root, "state", "queue.json"), "utf8")) as { entries: QueueEntry[] };
  expect(queue.entries).toMatchObject([{ job: { id: JOB_ID, mayMergeAlone: true }, status: "finished", reason: expect.stringContaining("merged") }]);
  const skipped = JSON.parse(await readFile(path.join(root, "state", "scouts", "dependencies", "skipped.json"), "utf8")) as object;
  expect(skipped).toMatchObject({ jobsInOrder: [], skipped: [{ name: "left-pad", reason: expect.stringContaining("does not say which version is installed") }] });

  const log = await readShiftLog();
  const shiftLines = log.filter(({ jobId }) => jobId === "shift").map(({ step, event }) => `${step} ${event}`);
  expect(shiftLines.slice(0, 5)).toEqual(["shift started", "shift numbers", "shift started", "queue finished", "shift started"]);
  expect(shiftLines).toContain("shift waiting");
  expect(shiftLines.at(-1)).toBe("shift finished");
  expect(log.at(-1)!.time).toBe("2026-12-21T18:30:00.000Z");
  const lines = print.mock.calls.map(([line]) => String(line));
  expect(lines.some((line) => line.endsWith("shift finished: 1 jobs ran, 1 merged"))).toBe(true);
  expect(lines.some((line) => line.includes(`job ${JOB_ID}: merged`))).toBe(true);

  const text = await report();
  expect(text).toContain("1 job done: 0 waiting for you, 0 parked, 1 merged by the crew");
  expect(text).toContain("## Merged");
  expect(await run(["report", file])).toBe(0);
  expect(await report()).toBe(text);
}, LIMIT);

test("idle rounds without news ask no model and npm at most once an hour", async () => {
  const { shift, asked, log, services } = await setUp({
    settings: { autoMerge: false }, laterAnswers: [{ costUsd: 0.1, result: "The night was quiet." }],
  });
  expect(await shift("--until", "2026-12-21T20:00:00Z")).toBe(0);
  expect((await log()).filter(({ event }) => event === "waiting").length).toBeGreaterThanOrEqual(10);
  const agents = await asked();
  expect(agents).toHaveLength(2);
  expect(agents[1]).toMatch(/^You are the reporter/);
  const calls = (await readLines(path.join(services, "docker.jsonl"))).map((line) => (JSON.parse(line) as RecordedDocker).args);
  expect(calls.filter((args) => args.includes("outdated")).length).toBeLessThanOrEqual(3);
}, LIMIT);

test("a shift that dies in a job and starts again keeps one folder, one sum and one report that names the restart", async () => {
  const { shiftWith, listRuns, log, report, recorded, entries } = await setUp({ tirion: [limitedFor("10m"), GOOD] });
  const until = "2026-12-21T19:00:00Z";
  // The first shift never wakes up from its pause, so it writes nothing more, as if its process had died.
  void shiftWith(until, { clock: { now: () => new Date(NOW), sleep: () => new Promise(() => {}) }, timer: () => () => {}, lockState: noLock });
  await vi.waitFor(async () => expect((await log()).at(-1)?.event).toBe("paused"), { timeout: 60_000, interval: 50 });

  expect(await shiftWith(until, { clock: fastClock(NOW + 20 * 60_000) })).toBe(0);
  expect(await listRuns()).toEqual({ shifts: 1, files: ["index.html"] });
  expect(await recorded()).toHaveLength(2);
  expect(await entries()).toMatchObject([{ status: "finished" }]);
  expect((await log()).filter(({ event }) => event === "restarted")).toMatchObject([{ data: { goneMs: 20 * 60_000 } }]);
  const text = await report();
  expect(text).toContain("the shift was started again, 20 minutes after");
  expect(text).toContain("about $0.85");
}, LIMIT);

test("a shift that reaches the real usage limit in the middle of a job waits for its reset and then finishes that job", async () => {
  const limit: FakeRun = { exitCode: 1, stderr: "You've hit your 5-hour limit · resets 12am (Asia/Kolkata)\n" };
  const { shift, log, recorded, entries, report } = await setUp({ tirion: [limit, GOOD] });
  expect(await shift("--until", "2026-12-21T20:00:00Z")).toBe(0);
  expect(await recorded()).toHaveLength(2);
  expect(await entries()).toMatchObject([{ status: "finished", reason: expect.stringContaining("merged") }]);
  const lines = (await log()).filter(({ jobId }) => jobId === JOB_ID);
  expect(lines.filter(({ event }) => event === "paused")).toMatchObject([{ data: { until: "2026-12-21T18:31:00.000Z" } }]);
  expect(lines.every(({ attempt }) => attempt === 1)).toBe(true);
  expect(lines.find(({ event }) => event === "resumed")!.detail).toMatch(/^The AI usage limit was reached\. NightShift waited from .* and then went on with the same job\.$/);
  expect(await report()).toContain("1 merged by the crew");
}, LIMIT);

test("a job that reaches the cap may finish; then no model is asked, and the shift stays up until its end", async () => {
  const { shift, asked, log, report } = await setUp({ settings: { maxShiftUsd: 0.3 } });
  expect(await shift("--until", "2026-12-21T20:00:00Z")).toBe(0);
  expect(await asked()).toHaveLength(1);
  expect((await log()).filter(({ event }) => event === "cap")).toHaveLength(1);
  expect((await log()).at(-1)!.time).toBe("2026-12-21T20:00:00.000Z");
  const text = await report();
  expect(text).toContain("1 merged by the crew");
  expect(text).toContain("The spending cap was reached");
  expect(text).toContain("There is no paragraph by the reporter");
}, LIMIT);

test("a limit that resets after the end time leaves the job to the next shift, with the same try", async () => {
  const { shift, shiftWith, listRuns, log, report, recorded, entries } = await setUp({ tirion: [limitedFor("3d"), GOOD] });
  expect(await shift("--until", "2026-12-21T19:00:00Z")).toBe(0);
  expect(await entries()).toMatchObject([{ status: "running" }]);
  expect((await log()).filter(({ jobId, event }) => jobId === JOB_ID && event === "failed")).toEqual([]);
  expect(await report()).toContain("stopped by the end time or the cap");

  const next = NOW + 4 * 24 * 60 * 60_000;
  expect(await shiftWith("2026-12-25T19:00:00Z", { clock: fastClock(next) })).toBe(0);
  expect(await listRuns()).toEqual({ shifts: 2, files: ["index.html"] });
  expect(await recorded()).toHaveLength(2);
  expect(await entries()).toMatchObject([{ status: "finished" }]);
  expect((await log(next)).filter(({ jobId }) => jobId === JOB_ID).every(({ attempt }) => attempt === 1)).toBe(true);
}, LIMIT);

test("a container that stops during the tests pauses the shift, and the job goes on with the same try", async () => {
  const { shiftWith, services, log, report, recorded, entries } = await setUp({ docker: { stopOn: "check-a" }, settings: { autoMerge: false } });
  const jumping = fastClock(NOW);
  const file = path.join(services, "docker.json");
  const clock = {
    now: jumping.now,
    // A person starts the container again while the shift waits.
    sleep: async (ms: number) => {
      await jumping.sleep(ms);
      const { stopOn: _stopOn, ...docker } = JSON.parse(await readFile(file, "utf8")) as FakeDocker;
      if (!docker.running) {
        await writeFile(file, JSON.stringify({ ...docker, running: true }));
      }
    },
  };
  expect(await shiftWith("2026-12-21T18:30:00Z", { clock })).toBe(0);
  expect(await recorded()).toHaveLength(1);
  expect(await entries()).toMatchObject([{ status: "finished", reason: expect.stringContaining("pull/1") }]);
  const lines = (await log()).filter(({ jobId }) => jobId === JOB_ID);
  expect(lines.filter(({ event }) => event === "paused")).toMatchObject([{ step: "tests", data: { waitsFor: "Docker or the container" } }]);
  expect(lines.every(({ attempt }) => attempt === 1)).toBe(true);
  expect(await report()).toContain("it waits for Docker or the container");
}, LIMIT);

test("the heartbeat beats during a long step and during a pause, and stops with the shift", async () => {
  const jumping = fastClock(NOW);
  const clock = {
    now: jumping.now,
    sleep: async (ms: number) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      await jumping.sleep(ms);
    },
  };
  let hasStopped = false;
  const timer = (_ms: number, work: () => void) => {
    const id = setInterval(work, 5);
    return () => {
      hasStopped = true;
      clearInterval(id);
    };
  };
  const { shiftWith, log } = await setUp({ tirion: [limitedFor("10m"), GOOD] });
  expect(await shiftWith("2026-12-21T18:30:00Z", { clock, timer })).toBe(0);
  const beats = (await log()).filter(({ event }) => event === "heartbeat").map(({ detail }) => detail!);
  expect(beats.some((beat) => beat.includes("making the change for \"Update left-pad") && beat.includes("0 jobs done, 0 waiting."))).toBe(true);
  expect(beats.some((beat) => beat.startsWith("NightShift has been waiting for ") && beat.includes("The AI's usage limit was reached."))).toBe(true);
  expect(beats.at(-1)).toContain("an estimate at list prices");
  expect(hasStopped).toBe(true);
}, LIMIT);

test("a setup problem stops the shift with exit code 2, and there is still a report", async () => {
  const { shift, report } = await setUp({ tirion: [{ exitCode: 1, stderr: "Claude Code isn't signed in\n" }] });
  expect(await shift("--until", "2026-12-21T19:00:00Z")).toBe(2);
  const text = await report();
  expect(text).toContain("stopped early at");
  expect(text).toContain("the shift was stopped by a problem");
}, LIMIT);

test("a night in which the scout fails still ends with a report", async () => {
  const { shift, report } = await setUp({ docker: { npm: { garbled: ["outdated", "audit"] } } });
  expect(await shift("--until", "2026-12-21T18:10:00Z")).toBe(0);
  const text = await report();
  expect(text).toContain("the dependency scout: ");
  expect(text).toContain("| Vulnerable packages | not known | not known | 0 |");
}, LIMIT);

test("a shift writes its pages and opens one issue, and a report or a dashboard afterwards opens no second one", async () => {
  const { shift, run, file, runs, services, print } = await setUp({ settings: { autoMerge: false, reportIssue: true } });
  expect(await shift("--until", "2026-12-21T18:30:00Z")).toBe(0);
  const answer = "1 change is ready to merge and nothing was merged.";
  const page = path.join(runs, folderName(new Date(NOW)), "report.html");
  expect(await readFile(page, "utf8")).toContain(answer);
  expectSimple(await readFile(page, "utf8"));
  expect((await readGitHub(services)).issues).toMatchObject([{ title: expect.stringContaining("NightShift report, "), body: expect.stringContaining(answer) }]);

  expect(await run(["report", file])).toBe(0);
  await rm(page);
  expect(await run(["dashboard", file])).toBe(0);
  expect(print).toHaveBeenLastCalledWith(path.join(runs, "index.html"));
  expect(await readFile(page, "utf8")).toContain(answer);
  expect((await readGitHub(services)).issues).toHaveLength(1);

  // As if the shift had died right before it opened the issue.
  const github = await readGitHub(services);
  await writeFile(path.join(services, "github.json"), JSON.stringify({ ...github, issues: [] }));
  expect(await run(["report", file])).toBe(0);
  expect((await readGitHub(services)).issues).toHaveLength(1);
}, LIMIT);

test("a fork without issues is logged, and the shift ends as usual", async () => {
  const { shift, services, log } = await setUp({ settings: { reportIssue: true } });
  const github = await readGitHub(services);
  await writeFile(path.join(services, "github.json"), JSON.stringify({ ...github, failures: [{ on: "/issues?", stderr: "gh: Issues are disabled for this repo (HTTP 410)" }] }));
  expect(await shift("--until", "2026-12-21T18:30:00Z")).toBe(0);
  expect((await log()).at(-1)).toMatchObject({ jobId: "reporter", event: "failed", detail: expect.stringContaining("Issues are disabled") });
}, LIMIT);

test("a dashboard without any shift writes an empty list, and one without settings stops with exit code 2", async () => {
  const { run, file, runs } = await setUp();
  expect(await run(["dashboard", file])).toBe(0);
  expect(await readFile(path.join(runs, "index.html"), "utf8")).toContain("There is no shift yet.");
  expect(await run(["dashboard"])).toBe(2);
}, LIMIT);

test("a report without any shift stops with exit code 2", async () => {
  const { run, file, errors } = await setUp();
  expect(await run(["report", file])).toBe(2);
  expect(errors).toHaveBeenLastCalledWith(expect.stringContaining("no shift to report on"));
}, LIMIT);

test("a wrong call, a wrong end time and a setup problem stop the shift with exit code 2", async () => {
  const { shift, errors } = await setUp({ docker: { running: false } });
  expect(await shift()).toBe(2);
  expect(errors).toHaveBeenLastCalledWith(expect.stringContaining("shift <settings.json> --until"));
  expect(await shift("--until", "soon")).toBe(2);
  expect(errors).toHaveBeenLastCalledWith(expect.stringContaining("needs a time such as 06:00"));
  expect(await shift("--until", "07:00")).toBe(2);
  expect(errors).toHaveBeenLastCalledWith(expect.stringContaining("container test-container does not answer"));
}, LIMIT);
