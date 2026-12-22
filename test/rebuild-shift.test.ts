/* Whole shifts with real git: a person changes the base branch between two nights, so the open pull requests conflict. */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { runCli } from "../src/cli.ts";
import { updateJobId } from "../src/dependency-scout.ts";
import { debtJobId } from "../src/scout.ts";
import type { TestSeams } from "../src/services.ts";
import type { Settings } from "../src/settings.ts";
import { folderName } from "../src/shift-record.ts";
import { readLog } from "../src/step-log.ts";
import { fastClock, issue, issuePage, stubSonar } from "./fake-sonar.ts";
import { readGitHub, seamsFor, writeFakes } from "./fake-services.ts";
import type { FakeAnswer } from "./fixtures/fake-claude.ts";
import type { FakeDocker } from "./fixtures/fake-docker.ts";
import type { FakeGitHub } from "./fixtures/fake-gh.ts";
import type { FakeRun } from "./fixtures/fake-tirion.ts";
import { createTarget, gitIn, planRuns, settingsFor } from "./target-repo.ts";

const LIMIT = 180_000;
const NIGHT_1 = Date.parse("2026-12-21T18:00:00Z");
const NIGHT_2 = NIGHT_1 + 24 * 60 * 60_000;
const minutesAfter = (start: number, minutes: number): string => new Date(start + minutes * 60_000).toISOString();

const manifest = (range: string) => `${JSON.stringify({ name: "target", dependencies: { "left-pad": range } }, null, 2)}\n`;
const lockfile = (extra: object = {}) => JSON.stringify({
  lockfileVersion: 3, ...extra, packages: { "": { dependencies: { "left-pad": "^1.2.0" } }, "node_modules/left-pad": { version: "1.2.0" } },
});
const npmWith = (version: string): FakeDocker["npm"] => ({
  outdated: { "left-pad": { current: "1.2.0", wanted: version, latest: version } },
  times: { "left-pad": { [version]: new Date(NIGHT_1 - 30 * 24 * 60 * 60_000).toISOString() } },
});

const UPDATE = updateJobId("left-pad", "1.3.0");
const NEWER = updateJobId("left-pad", "1.4.0");
const DEBT = debtJobId("src.ts", "typescript:S7773");
const answer = (value: object | string): FakeAnswer => ({ costUsd: 0.01, result: typeof value === "string" ? value : JSON.stringify(value) });
const safe = (id: string) => answer({ decisions: [{ id, verdict: "safe", reason: "A small step." }] });
const keep = answer({ decisions: [{ id: DEBT, decision: "keep", reason: "Mechanical." }] });
const order = (...ids: string[]) => answer({ order: ids, hold: [] });
const QUIET = answer("The night was quiet.");

interface Plan {
  answers: FakeAnswer[];
  tirion: FakeRun[];
  /** Whether src.ts has an open SonarQube issue. */
  hasIssue?: boolean;
  docker?: Partial<FakeDocker>;
  settings?: Partial<Settings>;
}

async function setUp({ answers, tirion, hasIssue = false, docker = {}, settings = {} }: Plan) {
  const target = await createTarget();
  const commitAndPush = async (files: Record<string, string>, message: string) => {
    for (const [name, contents] of Object.entries(files)) {
      await writeFile(path.join(target.repo, name), contents);
    }
    gitIn(target.repo, "add", "--all");
    gitIn(target.repo, "commit", "--quiet", "-m", message);
    gitIn(target.repo, "push", "--quiet", "origin", "master");
  };
  await commitAndPush({ "package.json": manifest("^1.2.0"), "package-lock.json": lockfile(), "a.txt": "original\n", "src.ts": "const a = parseInt(x);\n" }, "Start of the night");
  const { folder: planFolder, recorded } = await planRuns(target.root, tirion);
  const services = await writeFakes(target.root, target.origin, { realConflicts: true }, { npm: npmWith("1.3.0")!, ...docker }, answers);
  await mkdir(path.join(services, "fs", "work", "project"), { recursive: true });
  await writeFile(path.join(services, "fs", "work", "project", "package-lock.json"), lockfile());
  const file = path.join(target.root, "settings.json");
  await writeFile(file, JSON.stringify({ ...settingsFor(target), autoMerge: false, ...settings }));

  const headOf = (branch: string) => gitIn(target.origin, "for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`);
  stubSonar(async ({ path: address, query }) => {
    if (address === "api/project_analyses/search") {
      return { analyses: [{ key: headOf("master"), revision: headOf("master") }] };
    }
    if (address === "api/project_pull_requests/list") {
      const { pulls } = await readGitHub(services);
      return { pullRequests: pulls.map(({ number, head }) => ({ key: String(number), commit: { sha: headOf(head.ref) }, analysisDate: "today" })) };
    }
    if (address === "api/issues/search") {
      return issuePage(hasIssue && query["pullRequest"] === undefined ? [issue("1", "src.ts")] : []);
    }
    return { projectStatus: { status: "OK", conditions: [] } };
  });
  const print = vi.spyOn(console, "log").mockImplementation(() => {});
  onTestFinished(() => void print.mockRestore());

  const change = async <T>(name: string, changes: Partial<T>) => {
    const place = path.join(services, name);
    await writeFile(place, JSON.stringify({ ...JSON.parse(await readFile(place, "utf8")) as T, ...changes }));
  };
  const shift = (start: number, minutes: number, seams: TestSeams = {}) =>
    runCli(["shift", file, "--until", minutesAfter(start, minutes)], target.root, { ...seamsFor(services, planFolder), clock: fastClock(start), ...seams });
  return {
    ...target, services, recorded, shift, headOf, commitAndPush,
    changeGitHub: (changes: Partial<FakeGitHub>) => change<FakeGitHub>("github.json", changes),
    changeDocker: (changes: Partial<FakeDocker>) => change<FakeDocker>("docker.json", changes),
    github: () => readGitHub(services),
    log: (start: number) => readLog(path.join(target.root, "runs", folderName(new Date(start)))),
    report: (start: number) => readFile(path.join(target.root, "runs", folderName(new Date(start)), "report.md"), "utf8"),
  };
}

test("a package update and a SonarQube fix that conflict in the next night are rebuilt from today's base and replaced", async () => {
  const night = await setUp({
    hasIssue: true,
    answers: [keep, safe(UPDATE), order(UPDATE, DEBT), QUIET, keep, safe(NEWER), order(`${UPDATE}-r2`, `${DEBT}-r2`), QUIET],
    tirion: [
      { write: { "package.json": manifest("^1.3.0") } }, { write: { "src.ts": "const a = Number.parseInt(x);\n" } },
      { write: { "package.json": manifest("^1.4.0") } }, { write: { "src.ts": "const a = Number.parseInt(x, 10);\n" } },
    ],
  });
  expect(await night.shift(NIGHT_1, 6)).toBe(0);
  expect((await night.github()).pulls.map(({ number, state }) => [number, state])).toEqual([[1, "open"], [2, "open"]]);
  const heads = [UPDATE, DEBT].map((id) => night.headOf(`nightshift/${id}`));

  await night.commitAndPush({ "package-lock.json": lockfile({ name: "target" }), "src.ts": "const a = parseInt(x, 10);\n" }, "A person's work");
  await night.changeDocker({ npm: npmWith("1.4.0")! });
  expect(await night.shift(NIGHT_2, 6)).toBe(0);

  const { pulls, comments } = await night.github();
  expect(pulls.map(({ number, state, merged_at: mergedAt, head }) => [number, state, mergedAt, head.ref])).toEqual([
    [1, "closed", null, `nightshift/${UPDATE}`], [2, "closed", null, `nightshift/${DEBT}`],
    [3, "open", null, `nightshift/${UPDATE}-r2`], [4, "open", null, `nightshift/${DEBT}-r2`],
  ]);
  expect(comments).toEqual({
    1: ["Replaced by #3, because this one conflicted with the base branch."], 2: ["Replaced by #4, because this one conflicted with the base branch."],
  });
  expect(pulls[2]!.body).toContain("Replaces pull request 1 (https://github.com/owner/target/pull/1), which conflicted with the base branch");
  // The old branches stay as they were, and the new ones start from today's base.
  expect([UPDATE, DEBT].map((id) => night.headOf(`nightshift/${id}`))).toEqual(heads);
  expect(gitIn(night.origin, "rev-parse", `nightshift/${DEBT}-r2^`)).toBe(night.headOf("master"));
  expect(gitIn(night.origin, "show", `nightshift/${UPDATE}-r2:package.json`)).toBe(manifest("^1.4.0").trim());
  expect(await night.recorded()).toHaveLength(4);

  const text = await night.report(NIGHT_2);
  expect(text).toContain("## Rebuilt pull requests");
  expect(text).toContain("**replaced** by [pull request 3](https://github.com/owner/target/pull/3) and closed");
  expect(text).toContain("No flaky test check ran to its end: the checks are switched off");
}, LIMIT);

test("a rebuild that fails its tests is parked, so the old pull request stays open without a comment", async () => {
  const broken: FakeRun = { write: { "package.json": manifest("^1.4.0"), "a.txt": "broken\n" } };
  const brief = answer({ cause: "a.txt is broken", advice: "Repair it", personMustDecide: false });
  const night = await setUp({ answers: [safe(UPDATE), QUIET, safe(NEWER), brief, QUIET], tirion: [{ write: { "package.json": manifest("^1.3.0") } }, broken, broken] });
  expect(await night.shift(NIGHT_1, 6)).toBe(0);
  await night.commitAndPush({ "package-lock.json": lockfile({ name: "target" }) }, "A person's work");
  await night.changeDocker({ npm: npmWith("1.4.0")! });
  expect(await night.shift(NIGHT_2, 6)).toBe(0);
  const { pulls, comments = {} } = await night.github();
  expect(pulls.map(({ number, state }) => [number, state])).toEqual([[1, "open"]]);
  expect(comments).toEqual({});
  expect(await night.report(NIGHT_2)).toContain("but this one stays open: the new job did not pass everything");
}, LIMIT);

test.each(["before open", "after open", "after comment", "after close"] as const)("a crew that dies %s ends with one new pull request and one comment", async (hang) => {
  const night = await setUp({
    answers: [safe(UPDATE), QUIET, safe(NEWER), safe(NEWER), QUIET],
    tirion: [{ write: { "package.json": manifest("^1.3.0") } }, { write: { "package.json": manifest("^1.4.0") } }],
  });
  expect(await night.shift(NIGHT_1, 6)).toBe(0);
  await night.commitAndPush({ "package-lock.json": lockfile({ name: "target" }) }, "A person's work");
  await night.changeDocker({ npm: npmWith("1.4.0")! });
  await night.changeGitHub({ hang });

  // The first shift never gets an answer from GitHub and never wakes up again, as if its process had died.
  void night.shift(NIGHT_2, 30, { clock: { now: () => new Date(NIGHT_2), sleep: () => new Promise(() => {}) }, timer: () => () => {}, lockState: async () => ({ release: async () => {} }) });
  await vi.waitFor(() => expect(existsSync(path.join(night.services, "hanging.txt"))).toBe(true), { timeout: 90_000, interval: 50 });

  expect(await night.shift(NIGHT_2, 30, { clock: fastClock(NIGHT_2 + 10 * 60_000) })).toBe(0);
  const { pulls, comments } = await night.github();
  expect(pulls.map(({ number, state }) => [number, state])).toEqual([[1, "closed"], [2, "open"]]);
  expect(comments).toEqual({ 1: ["Replaced by #2, because this one conflicted with the base branch."] });
  expect(await night.recorded()).toHaveLength(2);
  expect(await night.report(NIGHT_2)).toContain("**replaced** by [pull request 2]");
}, LIMIT);

test("an idle shift runs the tests of the base commit in the container and reports the broken command", async () => {
  const night = await setUp({
    answers: [QUIET], tirion: [], settings: { flakyCheckSeconds: 900 },
    docker: { npm: {}, commands: { "check-types": { exitCode: 1, stderr: "type error\n" } } },
  });
  expect(await night.shift(NIGHT_1, 60)).toBe(0);
  const text = await night.report(NIGHT_1);
  expect(text).toContain("These are repeated runs and not jobs");
  expect(text).toContain("check-types is **broken**");
  expect(text).toContain("type error");
  expect((await night.log(NIGHT_1)).filter(({ step, event }) => step === "flaky-tests" && event === "started").length).toBeGreaterThanOrEqual(2);
  expect((await night.github()).pulls).toEqual([]);
}, LIMIT);

test("a shift that is too short for a check says so in its report", async () => {
  const night = await setUp({ answers: [QUIET], tirion: [], settings: { flakyCheckSeconds: 900 }, docker: { npm: {} } });
  expect(await night.shift(NIGHT_1, 10)).toBe(0);
  expect(await night.report(NIGHT_1)).toMatch(/No flaky test check ran to its end: when there was nothing else to do, too little time was left .* up to 22 minutes\./);
}, LIMIT);
