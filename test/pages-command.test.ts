import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { runCli } from "../src/cli.ts";
import { finishShift, readShift } from "../src/shift-record.ts";
import { lockState } from "../src/state-lock.ts";
import { readGitHub, seamsFor, writeFakes } from "./fake-services.ts";
import { at, job, openReport, ready, setUp, type Night } from "./night.ts";
import { expectSimple } from "./page-words.ts";
import { gitIn, settingsFor } from "./target-repo.ts";

/** A night on disk, and a real repo with two commits that touch the same line. Nothing is pushed, so git needs no shell. */
async function setUpCommands(isFinished = true) {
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
  const full = await setUp({ ...night, states, recheck: states.map((state) => openReport(state)), lines });
  const home = path.dirname(full.place.stateFolder);
  const services = await writeFakes(home, repo);
  const file = path.join(home, "settings.json");
  const save = (changes: object) => writeFile(file, JSON.stringify({ ...settingsFor({ repo, worktreesFolder: path.join(home, "worktrees") }), ...changes }));
  await save({});
  const print = vi.spyOn(console, "log").mockImplementation(() => {});
  onTestFinished(() => print.mockRestore());
  return {
    ...full, services, save, print,
    run: (command: string) => runCli([command, file], home, seamsFor(services, "")),
    page: () => readFile(path.join(full.folder, "report.html"), "utf8"),
    issues: async () => (await readGitHub(services)).issues ?? [],
  };
}

test("report and dashboard write the pages with sizes and conflicts from real git, and ask no service", async () => {
  const { run, page, print, place, folder, issues } = await setUpCommands();
  expect(await run("report")).toBe(0);
  expect(print).toHaveBeenLastCalledWith(path.join(folder, "report.md"));
  const text = await page();
  expectSimple(text);
  expect(text).toContain("<li>Merge pull request 1.</li>");
  expect(text).toContain("<li>Leave pull request 2 for now: after the others are merged, it conflicts, and the next shift tries to make it again.</li>");
  expect(text).toContain("2 files, 2 lines added and 1 removed. It changed code or other files and 1 test file.");

  expect(await run("dashboard")).toBe(0);
  expect(print).toHaveBeenLastCalledWith(path.join(place.runsFolder, "index.html"));
  expect(await page()).toBe(text);
  expect(await issues()).toEqual([]);
  await expect(readFile(path.join(path.dirname(place.stateFolder), "services", "gh.jsonl"), "utf8")).rejects.toThrow("ENOENT");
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
