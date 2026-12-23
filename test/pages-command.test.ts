import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { createChoices } from "../src/choices.ts";
import { runCli } from "../src/cli.ts";
import { initialState, type JobState } from "../src/job.ts";
import type { TestSeams } from "../src/services.ts";
import { finishShift, readShift } from "../src/shift-record.ts";
import { lockState, type StateLock } from "../src/state-lock.ts";
import { readLog } from "../src/step-log.ts";
import { fastClock, stubSonar } from "./fake-sonar.ts";
import { person } from "./solution-setup.ts";
import { readGitHub, seamsFor, writeFakes } from "./fake-services.ts";
import { at, job, openReport, ready, setUp, type Night } from "./night.ts";
import { expectSimple } from "./page-words.ts";
import { gitIn, settingsFor } from "./target-repo.ts";

/** A night on disk, and a real repo with two commits that touch the same line. Nothing is pushed, so git needs no shell. */
async function setUpCommands(isFinished = true, extra: JobState[] = []) {
  const night: Night = { isFinished };
  const { place } = await setUp(night);
  const root = path.dirname(place.stateFolder);
  const repo = path.join(root, "target");
  await mkdir(repo);
  gitIn(repo, "init", "--quiet", "--initial-branch=master");
  const commit = async (files: Record<string, string>): Promise<string> => {
    // Git removes a folder that a checkout leaves empty.
    await mkdir(path.join(repo, "test"), { recursive: true });
    for (const [name, text] of Object.entries(files)) {
      await writeFile(path.join(repo, name), text);
    }
    gitIn(repo, "add", "--all");
    gitIn(repo, "commit", "--quiet", "-m", "A change");
    return gitIn(repo, "rev-parse", "HEAD");
  };
  const base = await commit({ "a.txt": "one\n" });
  const states = [];
  for (const number of [1, 2]) {
    gitIn(repo, "checkout", "--quiet", "--detach", base);
    const head = await commit({ "a.txt": `changed by ${number}\n`, "test/a.test.ts": "test\n" });
    const state = ready(job(`debt-${number}`), number);
    states.push({ ...state, baseCommit: base, commit: head, resetTo: head, reviews: state.reviews!.map((review) => ({ ...review, commit: head })) });
  }
  const lines: Night["lines"] = [[0, { event: "numbers", data: { at: "start", base, openIssues: 5, vulnerablePackages: 0 } }]];
  const full = await setUp({ ...night, states: [...states, ...extra], recheck: states.map((state) => openReport(state)), lines });
  const home = path.dirname(full.place.stateFolder);
  const services = await writeFakes(home, repo);
  const file = path.join(home, "settings.json");
  const save = (changes: object) => writeFile(file, JSON.stringify({ ...settingsFor({ repo, worktreesFolder: path.join(home, "worktrees") }), ...changes }));
  await save({});
  const print = vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => {
    print.mockRestore();
    errors.mockRestore();
  });
  return {
    ...full, services, save, print, errors,
    run: (command: string, seams: TestSeams = {}) => runCli([command, file], home, { ...seamsFor(services, ""), ...seams }),
    page: () => readFile(path.join(full.folder, "report.html"), "utf8"),
    issues: async () => (await readGitHub(services)).issues ?? [],
  };
}

test("report and dashboard write the pages with sizes and conflicts from real git; report asks no service, and dashboard only looks", async () => {
  const { run, page, print, place, folder, issues, errors } = await setUpCommands();
  const calls = path.join(path.dirname(place.stateFolder), "services", "gh.jsonl");
  expect(await run("report")).toBe(0);
  expect(print).toHaveBeenLastCalledWith(path.join(folder, "report.md"));
  const text = await page();
  expectSimple(text);
  expect(text).toContain("<li>Merge pull request 1.</li>");
  expect(text).toContain("<li>Leave pull request 2 for now: after the others are merged, it conflicts, and the next shift tries to make it again.</li>");
  expect(text).toContain("2 files, 2 lines added and 1 removed. It changed code or other files and 1 test file.");

  await expect(readFile(calls, "utf8")).rejects.toThrow("ENOENT");

  // The repo has no origin, so nobody can say what the newest commit is. That stops nothing.
  expect(await run("dashboard")).toBe(0);
  expect(print).toHaveBeenLastCalledWith(path.join(place.runsFolder, "index.html"));
  expect(errors).toHaveBeenCalledWith(expect.stringContaining("Not everything could be checked again."));
  const again = await page();
  expectSimple(again);
  expect(again).toContain("It has not been checked yet what changed since then.");
  expect(again).toContain("<li>Merge pull request 1.</li>");
  expect(await issues()).toEqual([]);
  const asked = (await readFile(calls, "utf8")).split("\n").filter((line) => line !== "").map((line) => (JSON.parse(line) as { args: string[] }).args);
  expect(asked.map((args) => args[args.indexOf("--method") + 1])).toEqual(["GET", "GET", "GET"]);
  // The list first, and then each one that is not in it.
  expect(asked[0]!.at(-1)).toContain("pulls?state=all");
});

describe("the approve command", () => {
  const late: JobState = { ...initialState(job("debt-late", { file: "src/a.ts", rule: "r" })), outcome: "parked", parkReason: "the tests only ran out of time, 2 times." };
  const savedChoices = async (stateFolder: string) => (await createChoices(stateFolder).read()).choices.map(({ jobId, choice }) => [jobId, choice]);
  const offline = () => stubSonar(() => {
    throw new Error("no network here");
  });
  const clock = fastClock(at(120).getTime());

  test("without a terminal it changes nothing and says why", async () => {
    const { run, errors, place } = await setUpCommands(true, [late]);
    const before = await readdir(place.stateFolder);
    const terminal = { ...person("1", "yes"), isInteractive: false };
    expect(await run("approve", { terminal, clock })).toBe(2);
    expect(errors).toHaveBeenLastCalledWith(expect.stringContaining("needs a terminal in which a person can answer, so nothing was changed"));
    expect([await readdir(place.stateFolder), terminal.asked]).toEqual([before, []]);
  });

  test("saves an answer, logs it, and writes the pages with it", async () => {
    offline();
    const { run, place, page, print } = await setUpCommands(true, [late]);
    expect(await run("approve", { terminal: person("2"), clock })).toBe(0);
    expect(await savedChoices(place.stateFolder)).toEqual([["debt-late", "next"]]);
    expect(print).toHaveBeenCalledWith("It could not be checked whether this problem is still there. The work starts only once that is known.");
    expect((await readLog(place.runsFolder)).at(-1)).toMatchObject({ jobId: "approvals", event: "approved", data: { jobId: "debt-late", choice: "next" } });
    const text = await page();
    expectSimple(text);
    expect(text).toContain("You approved this solution. It is used in the next shift. Not checked again.");
  });

  test("while a shift holds the state it still asks, and now waits for the next shift", async () => {
    offline();
    const { run, place, print } = await setUpCommands(true, [late]);
    const lock = await lockState(place.stateFolder);
    expect(await run("approve", { terminal: person("1"), clock })).toBe(0);
    await lock.release();
    expect(print).toHaveBeenCalledWith("A shift is running, so nothing starts now. Your choices are kept for the next shift.");
    expect(await savedChoices(place.stateFolder)).toEqual([["debt-late", "next"]]);
  });

  test("a shift that takes the state while a person thinks keeps the start back", async () => {
    offline();
    const { run, place, print } = await setUpCommands(true, [late]);
    const answers = person("1", "yes");
    let lock: StateLock | undefined;
    const terminal = {
      ...answers,
      ask: async (question: string) => {
        lock ??= await lockState(place.stateFolder);
        return answers.ask(question);
      },
    };
    expect(await run("approve", { terminal, clock })).toBe(0);
    await lock?.release();
    expect(print).toHaveBeenCalledWith("A shift is running, so nothing starts now. Your choices are kept for the next shift.");
    expect(await savedChoices(place.stateFolder)).toEqual([["debt-late", "next"]]);
  });

  test("a night that was cut off before its end goes on first, and a start with a wrong setup keeps the choice", async () => {
    offline();
    const open = await setUpCommands(false, [late]);
    const inTheNight = fastClock(at(30).getTime());
    expect(await open.run("approve", { terminal: person("1", "yes"), clock: inTheNight })).toBe(0);
    expect(open.print).toHaveBeenCalledWith(expect.stringContaining("The last shift was cut off before its end, so it must go on first."));
    expect(await savedChoices(open.place.stateFolder)).toEqual([["debt-late", "next"]]);

    const ended = await setUpCommands(true, [late]);
    expect(await ended.run("approve", { terminal: person("1", "yes"), clock })).toBe(2);
    expect(ended.errors).toHaveBeenLastCalledWith(expect.stringContaining("The crew cannot start:"));
    expect(await savedChoices(ended.place.stateFolder)).toEqual([["debt-late", "next"]]);
    // The state is free again, and no shift was begun.
    await (await lockState(ended.place.stateFolder)).release();
    expect(await readShift(ended.place.stateFolder)).toMatchObject({ finished: true });
  });
});

test("report opens the missing issue of a finished shift once, and leaves it to a run that has the lock", async () => {
  const { run, save, issues, place, print } = await setUpCommands();
  await save({ reportIssue: true });
  const lock = await lockState(place.stateFolder);
  expect(await run("report")).toBe(0);
  expect(print).toHaveBeenLastCalledWith(expect.stringContaining("another NightShift run is at work"));
  await lock.release();
  expect(await issues()).toEqual([]);

  expect(await run("report")).toBe(0);
  expect(await run("report")).toBe(0);
  expect(await run("dashboard")).toBe(0);
  expect(await issues()).toMatchObject([{ body: expect.stringContaining("2 changes are ready to merge") }]);
});

test("report opens no issue for a shift that has not ended", async () => {
  const { run, save, issues, place } = await setUpCommands(false);
  await save({ reportIssue: true });
  expect(await run("report")).toBe(0);
  expect(await issues()).toEqual([]);
  await finishShift(place.stateFolder, (await readShift(place.stateFolder))!, at(60));
  expect(await run("report")).toBe(0);
  expect(await issues()).toHaveLength(1);
});
