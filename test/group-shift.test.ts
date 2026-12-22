/* Whole shifts with real git, in which small updates share one pull request. */
import { existsSync } from "node:fs";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { updateJobId } from "../src/dependency-scout.ts";
import { SPLIT_COMMENT } from "../src/rebuild.ts";
import { fastClock } from "./fake-sonar.ts";
import type { FakeRun } from "./fixtures/fake-tirion.ts";
import { answer, LIMIT, NIGHT_1, NIGHT_2, order, QUIET, safe, setUpNight, type NightPlan } from "./shift-setup.ts";
import { gitIn } from "./target-repo.ts";

const NAMES = ["a", "b", "c"];
const OLD = { a: "^1.0.0", b: "^1.0.0", c: "^1.0.0" };
const manifest = (changes: Record<string, string>) => `${JSON.stringify({ name: "target", dependencies: { ...OLD, ...changes } }, null, 2)}\n`;
const LOCKFILE = JSON.stringify({ lockfileVersion: 3, packages: Object.fromEntries([["", { dependencies: OLD }], ...NAMES.map((name) => [`node_modules/${name}`, { version: "1.0.0" }])]) });
const RELEASED = new Date(NIGHT_1 - 30 * 24 * 60 * 60_000).toISOString();
const NPM = {
  outdated: Object.fromEntries(NAMES.map((name) => [name, { current: "1.0.0", wanted: "1.1.0", latest: "1.1.0" }])),
  times: Object.fromEntries(NAMES.map((name) => [name, { "1.1.0": RELEASED }])),
};
const IDS = NAMES.map((name) => updateJobId(name, "1.1.0"));
const BRIEF = answer({ cause: "c needs another call", advice: "Change it", personMustDecide: false });
const ALL: FakeRun = { write: { "package.json": manifest({ a: "^1.1.0", b: "^1.1.0", c: "^1.1.0" }) } };
const SINGLES: FakeRun[] = NAMES.map((name) => ({ write: { "package.json": manifest({ [name]: "^1.1.0" }) } }));

const setUp = ({ settings = {}, ...plan }: Omit<NightPlan, "files" | "docker">) => setUpNight({
  files: { "package.json": manifest({}), "package-lock.json": LOCKFILE, "a.txt": "original\n" }, docker: { npm: NPM }, settings: { groupSmallUpdates: true, ...settings }, ...plan,
});
type Night = Awaited<ReturnType<typeof setUp>>;

const pullsOf = async (night: Night) => (await night.github()).pulls.map(({ number, state }) => [number, state]);

test("three small updates share one pull request, whose text and report list them all, and a closed one never comes back", async () => {
  const night = await setUp({ answers: [safe(...IDS), QUIET, safe(...IDS), QUIET], tirion: [ALL] });
  expect(await night.shift(NIGHT_1, 6)).toBe(0);
  const [pull, ...others] = (await night.github()).pulls;
  expect(others).toEqual([]);
  const branch = pull!.head.ref;
  expect(branch).toMatch(/^nightshift\/deps-group-[0-9a-f]{16}$/);
  expect(gitIn(night.origin, "diff-tree", "-r", "--name-only", "--no-commit-id", "master", branch).split("\n")).toEqual(["package-lock.json", "package.json"]);
  const report = await night.report(NIGHT_1);
  for (const name of NAMES) {
    expect(pull!.body).toContain(`- ${name} from 1.0.0 to 1.1.0 (minor update`);
    expect(report).toContain(`${name} from 1.0.0 to 1.1.0`);
  }

  // A person closes it. The next night removes its worktree and leaves its branch.
  const { pulls } = await night.github();
  await night.changeGitHub({ pulls: [{ ...pulls[0]!, state: "closed" }] });
  const worktree = path.join(night.worktreesFolder, branch.slice("nightshift/".length));
  expect(existsSync(worktree)).toBe(true);
  expect(await night.shift(NIGHT_2, 6)).toBe(0);
  expect(await pullsOf(night)).toEqual([[1, "closed"]]);
  expect(existsSync(worktree)).toBe(false);
  expect(gitIn(night.repo, "rev-parse", branch)).toBe(night.headOf(branch));
  expect(await night.recorded()).toHaveLength(1);
}, LIMIT);

test("without the setting, each package gets its own pull request, as before", async () => {
  const night = await setUp({ answers: [safe(...IDS), order(...IDS), QUIET], tirion: SINGLES, settings: { groupSmallUpdates: false } });
  expect(await night.shift(NIGHT_1, 6)).toBe(0);
  expect((await night.github()).pulls.map(({ head }) => head.ref)).toEqual(IDS.map((id) => `nightshift/${id}`));
}, LIMIT);

test("a group that fails its gate twice is closed first, and then each package gets its own pull request", async () => {
  const night = await setUp({ answers: [safe(...IDS), BRIEF, order(...IDS), QUIET], tirion: [ALL, { write: { ...ALL.write, "a.txt": "second\n" } }, ...SINGLES], failingGates: [1] });
  expect(await night.shift(NIGHT_1, 30)).toBe(0);
  expect(await pullsOf(night)).toEqual([[1, "closed"], [2, "open"], [3, "open"], [4, "open"]]);
  expect((await night.github()).comments).toEqual({ 1: [SPLIT_COMMENT] });
  const report = await night.report(NIGHT_1);
  expect(report).toContain("## Groups that were split up");
  expect(report).toContain("**split up**, so each package gets a job of its own. Why: ");
}, LIMIT);

test.each(["before comment", "after comment", "after close"] as const)("a crew that dies %s of a split never has a package in two open pull requests", async (hang) => {
  const night = await setUp({
    answers: [safe(...IDS), BRIEF, safe(...IDS), order(...IDS), QUIET], tirion: [ALL, { write: { ...ALL.write, "a.txt": "second\n" } }, ...SINGLES], failingGates: [1],
  });
  await night.changeGitHub({ hang });
  // The first shift never gets an answer from GitHub and never wakes up again, as if its process had died.
  void night.shift(NIGHT_1, 60, { clock: { now: () => new Date(NIGHT_1), sleep: () => new Promise(() => {}) }, timer: () => () => {}, lockState: async () => ({ release: async () => {} }) });
  await vi.waitFor(() => expect(existsSync(path.join(night.services, "hanging.txt"))).toBe(true), { timeout: 90_000, interval: 50 });
  expect((await pullsOf(night)).map(([number]) => number)).toEqual([1]);

  expect(await night.shift(NIGHT_1, 60, { clock: fastClock(NIGHT_1 + 10 * 60_000) })).toBe(0);
  expect(await pullsOf(night)).toEqual([[1, "closed"], [2, "open"], [3, "open"], [4, "open"]]);
  expect((await night.github()).comments).toEqual({ 1: [SPLIT_COMMENT] });
}, LIMIT);
