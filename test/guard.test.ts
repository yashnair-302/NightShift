import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { runCli } from "../src/cli.ts";
import { createChoices } from "../src/choices.ts";
import { beginGuard, runGuard } from "../src/guard.ts";
import { forgetGuard, isStopped, readChecks, readGuard, saveGuard, saveStop, type GuardRecord } from "../src/guard-record.ts";
import { taskName } from "../src/scheduled-task.ts";
import type { TestSeams } from "../src/services.ts";
import { loadSettings } from "../src/settings.ts";
import { createProcesses } from "../src/shift-process.ts";
import { finishShift, folderName, openShift } from "../src/shift-record.ts";
import { solutionKey } from "../src/solution.ts";
import { lockGuard, lockState } from "../src/state-lock.ts";
import { createFileStepLog, readLog } from "../src/step-log.ts";
import { stopShift, tellStop } from "../src/stop.ts";
import { fakeGuard, LONG_AGO_MS } from "./fake-guard.ts";
import { seamsFor, writeFakes } from "./fake-services.ts";
import { fastClock, issuePage, stubSonar } from "./fake-sonar.ts";
import { temporaryDirectory } from "./helpers.ts";
import { expectSimple } from "./page-words.ts";
import { gitIn, settingsFor } from "./target-repo.ts";

const LIMIT = 120_000;
const START = Date.parse("2026-12-21T18:00:00Z");
const MINUTE = 60_000;
const at = (minute: number): Date => new Date(START + minute * MINUTE);

/** A project without a push, so that no program but git itself is needed. */
async function setUpProject() {
  const root = await temporaryDirectory();
  const repo = path.join(root, "target");
  await mkdir(repo);
  gitIn(repo, "init", "--quiet", "--initial-branch=master");
  gitIn(repo, "commit", "--quiet", "--allow-empty", "-m", "Start");
  gitIn(repo, "remote", "add", "origin", path.join(root, "nowhere.git"));
  stubSonar(() => issuePage([]));
  const services = await writeFakes(root, repo);
  const settingsFile = path.join(root, "settings.json");
  await writeFile(settingsFile, JSON.stringify(settingsFor({ repo, worktreesFolder: path.join(root, "worktrees") })));
  const print = vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => {
    print.mockRestore();
    errors.mockRestore();
  });
  const said = () => print.mock.calls.map(([line]) => String(line));
  return { root, repo, services, settingsFile, said, stateFolder: path.join(root, "state"), runsFolder: path.join(root, "runs") };
}

/** A shift that began at minute 0 and whose process has died after its last line. */
async function setUp({ lastLine = 20, changes = {}, only }: { lastLine?: number; changes?: Parameters<typeof fakeGuard>[0]; only?: "approved" } = {}) {
  const project = await setUpProject();
  const { stateFolder, runsFolder, settingsFile, services } = project;
  const guard = fakeGuard(changes);
  const { record, folder } = await openShift({ stateFolder, runsFolder, until: at(600), now: at(0), ...(only === undefined ? {} : { only }) });
  let now = at(0);
  const log = createFileStepLog(folder, () => now);
  const seamsAt = (minute: number): TestSeams => ({ ...seamsFor(services, services), guard: guard.seams, clock: fastClock(START + minute * MINUTE) });
  await beginGuard({ settings: await loadSettings(settingsFile), settingsFile, stateFolder, record, noGuard: false, seams: seamsAt(0), say: () => {} });
  await log.write({ jobId: "shift", step: "shift", attempt: 1, event: "started", detail: `the shift runs until ${record.end}` });
  now = at(lastLine);
  await log.write({ jobId: "shift", step: "shift", attempt: 1, event: "heartbeat" });
  const die = () => void guard.running.delete(process.pid);
  return {
    ...project, guard, record, folder, die, seamsAt,
    check: (minute: number) => runGuard(project.root, seamsAt(minute)),
    entries: () => readLog(folder),
    report: () => readFile(path.join(folder, "report.md"), "utf8"),
    page: () => readFile(path.join(folder, "report.html"), "utf8"),
  };
}

describe("the files", () => {
  test("guard.json holds what a restart needs and no secret, and the task gets the name of the lock", async () => {
    vi.stubEnv("SONAR_TOKEN", "secret-token");
    onTestFinished(() => void vi.unstubAllEnvs());
    const { stateFolder, settingsFile, root, guard } = await setUp();
    expect(await readGuard(stateFolder)).toMatchObject({
      node: process.execPath, settingsFile, root, end: at(600).toISOString(), process: guard.own, restarts: 0, hasTask: true, hadToken: true,
    });
    expect(await readFile(path.join(stateFolder, "guard.json"), "utf8")).not.toContain("secret-token");
    expect([...guard.tasks.keys()]).toEqual([await taskName(stateFolder)]);
  });

  test("a stop of an earlier shift says nothing about a later one", async () => {
    const stateFolder = path.join(await temporaryDirectory(), "state");
    saveStop(stateFolder, "first", at(0));
    expect([await isStopped(stateFolder, "first"), await isStopped(stateFolder, "second")]).toEqual([true, false]);
  });

  test.each([["not JSON", "{"], ["another version", '{"version": 2}'], ["nothing", undefined]])("a file with %s starts nothing, and the guard removes its task", async (_name, text) => {
    const { check, die, stateFolder, guard, entries } = await setUp();
    die();
    await (text === undefined ? forgetGuard(stateFolder) : writeFile(path.join(stateFolder, "guard.json"), text));
    expect(await check(21)).toEqual({ do: "remove", why: "damaged" });
    expect(guard.started).toEqual([]);
    expect(guard.tasks.size).toBe(0);
    expect((await entries()).at(-1)).toMatchObject({ event: "guard", data: { is: "damaged" } });
  }, LIMIT);

  test("without any file the guard only removes its task", async () => {
    const root = await temporaryDirectory();
    const guard = fakeGuard();
    guard.tasks.set(await taskName(path.join(root, "state")), "xml");
    expect(await runGuard(root, { guard: guard.seams })).toEqual({ do: "remove", why: "damaged" });
    expect(guard.tasks.size).toBe(0);
  });
});

describe("a check", () => {
  test("leaves a running shift alone", async () => {
    const { check, guard } = await setUp();
    expect(await check(21)).toEqual({ do: "nothing", why: "running" });
    expect([guard.started, guard.stopped, guard.tasks.size]).toEqual([[], [], 1]);
  }, LIMIT);

  test("starts a dead shift again once, with everything from the files", async () => {
    const { check, die, guard, root } = await setUp();
    die();
    expect(await check(21)).toEqual({ do: "start", isClosing: false });
    expect(await check(22)).toEqual({ do: "nothing", why: "starting" });
    expect(guard.started).toEqual([{ node: process.execPath, args: [path.resolve(process.argv[1]!), "resume", root], folder: root }]);
  }, LIMIT);

  test("does not take a later process with the same id for the shift, and never stops it", async () => {
    const { check, guard } = await setUp();
    guard.running.set(process.pid, { ...guard.own, startedAt: "2026-12-21T19:00:00.0000000Z" });
    expect(await check(21)).toEqual({ do: "start", isClosing: false });
    expect(guard.stopped).toEqual([]);
  }, LIMIT);

  test("stops a shift that hangs, with exactly its own process, and starts it again", async () => {
    const { check, guard, stateFolder } = await setUp({ lastLine: 20 });
    for (let minute = 21; minute < 46; minute += 1) {
      expect(await check(minute)).toEqual({ do: "nothing", why: "running" });
    }
    expect(await check(46)).toEqual({ do: "start", isClosing: false });
    expect(guard.stopped).toEqual([process.pid]);
    expect((await readChecks(stateFolder)).hung).toBe(`${process.pid} ${guard.own.startedAt}`);
  }, LIMIT);

  test("does nothing while another command holds the lock, and counts no crash", async () => {
    const { check, die, stateFolder, guard } = await setUp({ lastLine: 1 });
    die();
    const lock = await lockState(stateFolder);
    expect(await check(2)).toEqual({ do: "nothing", why: "locked" });
    await lock.release();
    expect((await readChecks(stateFolder)).crashes).toBe(0);
    expect(guard.started).toEqual([]);
  }, LIMIT);

  test("runs only once at a time", async () => {
    const { check, die, stateFolder, guard } = await setUp();
    die();
    const other = await lockGuard(stateFolder);
    expect(await check(21)).toBeUndefined();
    await other!.release();
    const both = await Promise.all([check(21), check(21)]);
    expect(both.filter((one) => one?.do === "start")).toHaveLength(1);
    expect(guard.started).toHaveLength(1);
  }, LIMIT);

  test("waits for Docker after a restart of the laptop without counting a crash, and starts once it is there", async () => {
    const { check, die, services, stateFolder } = await setUp({ lastLine: 1 });
    die();
    const file = path.join(services, "docker.json");
    const docker = JSON.parse(await readFile(file, "utf8")) as object;
    await writeFile(file, JSON.stringify({ ...docker, running: false }));
    expect(await check(30)).toEqual({ do: "nothing", why: "not ready" });
    expect(await check(31)).toEqual({ do: "nothing", why: "not ready" });
    await writeFile(file, JSON.stringify(docker));
    expect(await check(32)).toEqual({ do: "start", isClosing: false });
    expect((await readChecks(stateFolder)).crashes).toBe(1);
  }, LIMIT);

  test("after the end time it starts only to close the night, also without Docker", async () => {
    const { check, die, services } = await setUp();
    die();
    const file = path.join(services, "docker.json");
    await writeFile(file, JSON.stringify({ ...(JSON.parse(await readFile(file, "utf8")) as object), running: false }));
    expect(await check(601)).toEqual({ do: "start", isClosing: true });
  }, LIMIT);

  test("gives up on an expired sign-in, and the report says what a person has to do", async () => {
    const { check, die, services, guard, report, page, stateFolder } = await setUp();
    die();
    const file = path.join(services, "github.json");
    await writeFile(file, JSON.stringify({ ...(JSON.parse(await readFile(file, "utf8")) as object), failures: [{ on: "user", stderr: "gh auth login", exitCode: 4 }] }));
    expect(await check(21)).toMatchObject({ do: "give up", why: "person" });
    expect([guard.started, guard.tasks.size, await readGuard(stateFolder)]).toEqual([[], 0, undefined]);
    expect(await report()).toContain("does not start again by itself");
    const text = await page();
    expectSimple(text);
    expect(text).toContain("NightShift does not start again by itself, because something needs a person.");
    expect(text).toContain("Look at what stopped the shift");
  }, LIMIT);

  test("settings that cannot be read still give a report", async () => {
    const { check, die, settingsFile, report } = await setUp();
    die();
    await writeFile(settingsFile, "{");
    expect(await check(21)).toMatchObject({ do: "give up", why: "person" });
    expect(await report()).toContain("Went wrong");
  }, LIMIT);

  test("gives up after the sixth crash in a row", async () => {
    const { check, die, stateFolder, guard, page } = await setUp({ lastLine: 1 });
    die();
    await writeFile(path.join(stateFolder, "guard-checks.json"), JSON.stringify({ ...(await readChecks(stateFolder)), crashes: 5 }));
    expect(await check(2)).toMatchObject({ do: "give up", why: "crashes" });
    expect(guard.tasks.size).toBe(0);
    expect(await page()).toContain("NightShift stopped six times in a row soon after its start");
  }, LIMIT);

  test("a finished shift that died before its report gets the report and loses the task", async () => {
    const { check, die, stateFolder, record, guard, folder } = await setUp();
    await finishShift(stateFolder, record, at(20));
    die();
    expect(existsSync(path.join(folder, "report.md"))).toBe(false);
    expect(await check(21)).toEqual({ do: "remove", why: "finished" });
    expect(existsSync(path.join(folder, "report.md"))).toBe(true);
    expect(guard.tasks.size).toBe(0);
  }, LIMIT);

  test("a task that cannot be removed is logged, and nothing is started any more", async () => {
    const { check, die, stateFolder, record, entries, guard } = await setUp({ changes: { cannotRemove: "Access is denied." } });
    await finishShift(stateFolder, record, at(20));
    die();
    await check(21);
    expect((await entries()).at(-1)).toMatchObject({ event: "failed", detail: "the scheduled task: Access is denied." });
    await expect(check(22)).rejects.toThrow("Access is denied.");
    expect(guard.started).toEqual([]);
  }, LIMIT);
});

describe("beginning", () => {
  test("a task that cannot be created leaves the shift without a guard, and says so everywhere", async () => {
    const project = await setUpProject();
    const { runsFolder, settingsFile, said, root } = project;
    const guard = fakeGuard({ cannotCreate: "Access is denied." });
    const seams = { ...seamsFor(project.services, project.services), guard: guard.seams, clock: fastClock(START) };
    expect(await runCli(["shift", settingsFile, "--until", at(6).toISOString()], root, seams)).toBe(0);
    expect(said().some((line) => line.includes("will not start again by itself") && line.includes("Access is denied."))).toBe(true);
    const folder = folderName(at(0));
    const entries = await readLog(path.join(runsFolder, folder));
    expect(entries.filter(({ event }) => event === "guard")).toMatchObject([{ data: { is: "no task", reason: "Access is denied." } }]);
    expect(await readFile(path.join(runsFolder, folder, "report.md"), "utf8")).toContain("will not start again by itself");
  }, LIMIT);

  test("--no-guard and another system run a shift without a task, and a normal shift leaves nothing behind", async () => {
    const { settingsFile, said, root, services, stateFolder } = await setUpProject();
    const run = async (args: string[], changes: Partial<ReturnType<typeof fakeGuard>["seams"]>, minute: number) => {
      const guard = fakeGuard();
      const created = vi.spyOn(guard.seams.tasks, "create");
      const seams = { ...seamsFor(services, services), guard: { ...guard.seams, ...changes }, clock: fastClock(START + minute * MINUTE) };
      expect(await runCli(["shift", settingsFile, "--until", at(minute + 6).toISOString(), ...args], root, seams)).toBe(0);
      expect(guard.tasks.size).toBe(0);
      expect(await readGuard(stateFolder)).toBeUndefined();
      return created.mock.calls.length;
    };
    expect(await run([], {}, 0)).toBe(1);
    expect(await run(["--no-guard"], {}, 10)).toBe(0);
    expect(said().filter((line) => line.includes("--no-guard"))).toHaveLength(1);
    expect(await run([], { platform: "linux" as "win32" }, 20)).toBe(0);
    expect(said().filter((line) => line.includes("works on Windows only"))).toHaveLength(1);
  }, LIMIT);

  test("a new shift on the same state takes the place of the old one", async () => {
    const { stateFolder, runsFolder, settingsFile, guard, seamsAt } = await setUp();
    saveStop(stateFolder, "x", at(1));
    const { record } = await openShift({ stateFolder, runsFolder, until: at(900), now: at(30) });
    await beginGuard({
      settings: await loadSettings(settingsFile), settingsFile, stateFolder, record, noGuard: false, seams: seamsAt(30), say: () => {},
    });
    expect(await readGuard(stateFolder)).toMatchObject({ shift: record.start, end: at(900).toISOString() });
    expect(guard.tasks.size).toBe(1);
    expect([...guard.tasks.values()][0]).toContain("<EndBoundary>2026-12-22T21:00:00Z</EndBoundary>");
    expect(await isStopped(stateFolder, "x")).toBe(false);
  }, LIMIT);
});

describe("the restarted shift", () => {
  test("says first that it was stopped and goes on, closes a night that is over, and the page tells the restart", async () => {
    const { die, root, seamsAt, said, entries, page, guard, stateFolder, check } = await setUp();
    die();
    await check(601);
    guard.running.set(process.pid, guard.own);
    expect(await runCli(["resume", root], root, seamsAt(602))).toBe(0);
    expect(said()[0]).toMatch(/^\d{1,2}:\d\d [AP]M: NightShift was stopped\. Now it only checks its pull requests again and writes its report\.$/);
    const log = await entries();
    expect(log.find(({ event }) => event === "restarted")).toMatchObject({ data: { by: "guard", why: "unknown", goneMs: 582 * MINUTE } });
    expect(log.some(({ step }) => step === "scout" || step === "dependency-scout" || step === "queue")).toBe(false);
    expect(log.some(({ step, event }) => step === "shift" && event === "finished")).toBe(true);
    const text = await page();
    expectSimple(text);
    expect(text).toMatch(/\d{1,2}:\d\d [AP]M: NightShift was closed or crashed\. It started again by itself at \d{1,2}:\d\d [AP]M only to check/);
    expect([guard.tasks.size, await readGuard(stateFolder)]).toEqual([0, undefined]);
  }, LIMIT);

  test("goes on until its end time, with one restart more", async () => {
    const { die, root, seamsAt, said, entries, stateFolder, guard } = await setUp();
    die();
    guard.running.set(process.pid, guard.own);
    let restarts: number | undefined;
    const seams = seamsAt(597);
    const timer = (_ms: number, _work: () => void) => {
      void readGuard(stateFolder).then((record) => { restarts = record?.restarts; });
      return () => {};
    };
    expect(await runCli(["resume", root], root, { ...seams, timer })).toBe(0);
    expect(said()[0]).toMatch(/NightShift was stopped\. Now it goes on by itself with the same work, until /);
    expect(restarts).toBe(1);
    expect((await entries()).filter(({ event }) => event === "restarted")).toHaveLength(1);
  }, LIMIT);

  test("does not start after a stop, without a file, or when Docker went away meanwhile", async () => {
    const { root, record, seamsAt, stateFolder, entries, services, said } = await setUp();
    const file = path.join(services, "docker.json");
    const docker = JSON.parse(await readFile(file, "utf8")) as object;
    await writeFile(file, JSON.stringify({ ...docker, running: false }));
    expect(await runCli(["resume", root], root, seamsAt(21))).toBe(2);
    expect(await readGuard(stateFolder)).toMatchObject({ notReady: true, restarts: 1 });
    await writeFile(file, JSON.stringify(docker));
    saveStop(stateFolder, record.start, at(21));
    expect(await runCli(["resume", root], root, seamsAt(21))).toBe(0);
    expect(said().at(-1)).toBe("The shift was stopped or finished meanwhile, so nothing starts.");
    expect((await entries()).some(({ event }) => event === "restarted")).toBe(false);
    await forgetGuard(stateFolder);
    expect(await runCli(["resume", root], root, seamsAt(21))).toBe(0);
    expect(said().at(-1)).toBe("There is no shift to start again.");
  }, LIMIT);

  test("a solve-now shift of approve goes on as such", async () => {
    const { die, root, seamsAt, entries, guard, stateFolder } = await setUp({ only: "approved" });
    die();
    guard.running.set(process.pid, guard.own);
    expect(await runCli(["resume", root], root, seamsAt(30))).toBe(0);
    expect((await entries()).some(({ detail }) => detail?.startsWith("every approved solution was tried") === true)).toBe(true);
    expect(await readGuard(stateFolder)).toBeUndefined();
  }, LIMIT);
});

describe("stopping on purpose", () => {
  test("ends the running shift, keeps the answers of approve, writes the report and removes the task", async () => {
    const { root, settingsFile, seamsAt, guard, stateFolder, page, said, entries } = await setUp();
    const solution = { kind: "time", seconds: 900 } as const;
    const key = solutionKey("deps-a", solution);
    const choices = createChoices(stateFolder);
    await choices.save({ version: 1, key, jobId: "deps-a", solution, choice: "now", base: null, despite: [], at: at(1).toISOString() });
    expect(await runCli(["stop", settingsFile], root, seamsAt(21))).toBe(0);
    expect(guard.stopped).toEqual([process.pid]);
    expect([guard.tasks.size, await readGuard(stateFolder)]).toEqual([0, undefined]);
    expect(said()).toContain("The shift was stopped. It does not start again by itself.");
    expect((await choices.read()).choices).toMatchObject([{ choice: "next" }]);
    expect((await entries()).at(-1)).toMatchObject({ event: "guard", data: { is: "stopped" } });
    const text = await page();
    expectSimple(text);
    expect(text).toContain("A person stopped the shift at ");
    expect(await runGuard(root, seamsAt(22))).toMatchObject({ do: "remove" });
    expect(guard.started).toEqual([]);
  }, LIMIT);

  test("also ends a guard that only waits, and says when there is nothing", async () => {
    const { root, settingsFile, seamsAt, guard, die, said } = await setUp();
    die();
    expect(await runCli(["stop", settingsFile], root, seamsAt(21))).toBe(0);
    expect(said().some((line) => line.startsWith("No shift was running, but one was waiting"))).toBe(true);
    expect([guard.stopped, guard.tasks.size]).toEqual([[], 0]);
    expect(await runCli(["stop", settingsFile], root, seamsAt(22))).toBe(0);
    expect(said().at(-1)).toBe("No shift is running, and none is waiting to start again. There was nothing to stop.");
    expect(await runCli(["stop"], root, seamsAt(22))).toBe(2);
  }, LIMIT);

  test("is saved before anything is stopped, so a check in between starts nothing", async () => {
    const { root, stateFolder, runsFolder, seamsAt, guard } = await setUp();
    const seams = seamsAt(21);
    const { stop } = guard.seams.processes;
    let between: unknown;
    guard.seams.processes.stop = async (mark) => {
      const wasThere = await stop(mark);
      between = await runGuard(root, seams);
      return wasThere;
    };
    expect(await stopShift({ stateFolder, runsFolder, seams })).toMatchObject({ is: "stopped" });
    expect(between).toEqual({ do: "remove", why: "stopped" });
    expect(guard.started).toEqual([]);
  }, LIMIT);

  test("a stop during a restart also stops the new process", async () => {
    const { stateFolder, runsFolder, seamsAt, guard, die } = await setUp();
    die();
    // The new process has the lock already and is recorded a moment after the first look.
    const lock = await lockState(stateFolder);
    const next = { id: 999_999, startedAt: "2026-12-21T18:21:00.0000000Z", command: "node main.js resume" };
    setTimeout(() => {
      void readGuard(stateFolder).then(async (record) => {
        guard.running.set(next.id, next);
        await saveGuard(stateFolder, { ...(record as GuardRecord), process: next });
      });
    }, 500);
    const { stop } = guard.seams.processes;
    guard.seams.processes.stop = async (mark) => {
      await lock.release();
      return stop(mark);
    };
    expect(await stopShift({ stateFolder, runsFolder, seams: seamsAt(21) })).toMatchObject({ is: "stopped", wasRunning: true });
    expect(guard.stopped).toEqual([next.id]);
  }, LIMIT);

  test("a shift that nobody can name is left alone", async () => {
    const { stateFolder, runsFolder, seamsAt, guard } = await setUp();
    await forgetGuard(stateFolder);
    const lock = await lockState(stateFolder);
    onTestFinished(() => lock.release());
    const result = await stopShift({ stateFolder, runsFolder, seams: seamsAt(21) });
    expect(tellStop(result)[0]).toContain("Press Ctrl+C in its window");
    expect(guard.stopped).toEqual([]);
  }, LIMIT);

  test("Ctrl+C ends the shift for good, and a second one ends it at once", async () => {
    const { root, settingsFile, services, stateFolder, runsFolder, said } = await setUpProject();
    const guard = fakeGuard();
    let press: () => void = () => {};
    const codes: number[] = [];
    const clock = fastClock(START);
    const waiting = { now: clock.now, sleep: () => new Promise<void>(() => {}) };
    const seams: TestSeams = {
      ...seamsFor(services, services), clock: waiting,
      guard: { ...guard.seams, exit: (code) => void codes.push(code), onInterrupt: (work) => { press = work; return () => {}; } },
    };
    void runCli(["shift", settingsFile, "--until", at(60).toISOString()], root, seams);
    await vi.waitFor(async () => expect(await readGuard(stateFolder)).toBeDefined(), { timeout: 60_000, interval: 50 });
    const { shift, folder } = (await readGuard(stateFolder))!;
    await vi.waitFor(async () => expect((await readLog(path.join(runsFolder, folder))).at(-1)?.event).toBe("waiting"), { timeout: 60_000, interval: 50 });
    press();
    expect(await isStopped(stateFolder, shift)).toBe(true);
    press();
    expect(codes).toEqual([130]);
    await vi.waitFor(() => expect(codes).toEqual([130, 130]), { timeout: 30_000, interval: 50 });
    expect(guard.tasks.size).toBe(0);
    expect(said()).toContain("The shift was stopped. It does not start again by itself.");
    expect((await readLog(path.join(runsFolder, folder))).some(({ data }) => data?.["is"] === "stopped")).toBe(true);
  }, LIMIT);
});

test("a real process that is killed is started again by the guard, and stopped for good by a person", async () => {
  const { root, services, settingsFile, stateFolder, runsFolder } = await setUpProject();
  const script = fileURLToPath(new URL("./fixtures/shift-process.ts", import.meta.url));
  vi.stubEnv("NIGHTSHIFT_TEST_SERVICES", services);
  onTestFinished(() => void vi.unstubAllEnvs());
  const processes = createProcesses(false);
  const { tasks, uptimeMs } = { ...fakeGuard().seams, uptimeMs: () => LONG_AGO_MS };
  const seams: TestSeams = { ...seamsFor(services, services), guard: { tasks, processes, uptimeMs } };

  const until = new Date(Date.now() + 60 * MINUTE).toISOString();
  const first = spawn(process.execPath, [script, "shift", settingsFile, "--until", until], { cwd: root, stdio: "ignore" });
  onTestFinished(() => void first.kill("SIGKILL"));
  const runs = (id: number | undefined) => vi.waitFor(async () => {
    const record = await readGuard(stateFolder);
    expect(record?.hasTask).toBe(true);
    expect(record!.process.id !== id).toBe(true);
    const log = await readLog(path.join(runsFolder, record!.folder));
    // `guard.json` is saved before the line about the restart, so the last line may still be from before it.
    expect(log.filter(({ event }) => event === "restarted")).toHaveLength(record!.restarts);
    expect(log.at(-1)?.event).toBe("waiting");
    return record!;
  }, { timeout: 90_000, interval: 200 });

  const before = await runs(undefined);
  expect(before.process.id).toBe(first.pid);
  expect(await runGuard(root, seams)).toEqual({ do: "nothing", why: "running" });
  // Another start time, as of a later process with the same id.
  expect(await processes.stop({ ...before.process, startedAt: "2020-01-01T00:00:00.0000000Z" })).toBe(false);
  const exited = once(first, "exit");
  first.kill("SIGKILL");
  await exited;

  expect(await runGuard(root, seams)).toEqual({ do: "start", isClosing: false });
  const after = await runs(before.process.id);
  onTestFinished(async () => void (await processes.stop(after.process)));
  expect(after).toMatchObject({ restarts: 1, end: until, shift: before.shift });
  expect((await readLog(path.join(runsFolder, after.folder))).filter(({ event }) => event === "restarted")).toMatchObject([{ data: { by: "guard", why: "unknown" } }]);

  expect(await stopShift({ stateFolder, runsFolder, seams })).toMatchObject({ is: "stopped", wasRunning: true });
  expect(processes.exists(after.process.id)).toBe(false);
  expect(await readGuard(stateFolder)).toBeUndefined();
}, 240_000);
