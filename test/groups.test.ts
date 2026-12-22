/* Small updates that share one pull request: how a group is formed, made again and split up. */
import { describe, expect, test } from "vitest";
import { findForbiddenChange } from "../src/change-policy.ts";
import type { DependencyScoutResult } from "../src/dependency-scout.ts";
import { groupOf } from "../src/foreman.ts";
import { GitHubRefusal, type PullRequest } from "../src/github.ts";
import { formGroups, groupJob, isSmallUpdate } from "../src/groups.ts";
import { isPackageChange, PERSON_DECIDES, updatesOf, type Job, type JobState } from "../src/job.ts";
import { rebuildId, SPLIT_COMMENT } from "../src/rebuild.ts";
import {
  CONFLICT, finished, found, MOMENTS, packageJob, parkedWithout, ready, replacing, setUp, unfinished, update,
} from "./rebuild-setup.ts";

const single = (name: string, to = "1.1.0"): Job => packageJob(`deps-${name}-${to.replaceAll(".", "-")}`, to, name);
const many = (length: number): Job[] => Array.from({ length }, (_, index) => single(`p${String(index).padStart(2, "0")}`));
const ABC = [single("a"), single("b"), single("c")];
const GROUP = groupJob(ABC);
const AGAIN = rebuildId(GROUP.id, 2);
const ids = (jobs: readonly Job[]): string[] => jobs.map(({ id }) => id);
const scouts = (jobs: Job[], skipped: DependencyScoutResult["skipped"] = []) => found({}, { jobs, skipped });
const ON = { groupSmallUpdates: true, shift: "night 1" };
const LATER = { shift: "night 2" };

/** How a group can end. */
const rejected: Partial<JobState> = { attempt: 2, isFinal: false, parkReason: "The tests failed.\nmore" };
const rejectedWithout = (job = GROUP): JobState => ({ ...parkedWithout(job), ...rejected });
const rejectedByGate = (job = GROUP, number = 1): JobState => ready(job, number, { ...rejected, checks: { tests: "passed", skeptic: "passed", gate: "failed" } });
const personDecides = (job = GROUP): JobState => ({ ...parkedWithout(job, `${PERSON_DECIDES}a needs a new license`), isFinal: true });
const timedOut = (job = GROUP): JobState => ({ ...parkedWithout(job, "the tests only ran out of time"), isFinal: true });

describe("forming", () => {
  test("the id depends only on the packages and their versions", () => {
    expect(groupJob(ABC.toReversed()).id).toBe(GROUP.id);
    expect(groupJob(ABC.map((job) => ({ ...job, package: { ...updatesOf(job)[0]!, releasedAt: "2026-01-01" } }))).id).toBe(GROUP.id);
    expect(groupJob([single("a", "1.2.0"), ABC[1]!, ABC[2]!]).id).not.toBe(GROUP.id);
    expect(groupJob(ABC.slice(1)).id).not.toBe(GROUP.id);
  });

  test.each([[2, []], [3, [3]], [8, [8]], [10, [8]], [11, [8, 3]], [17, [8, 8]]])("%i packages become groups of %j", (length, sizes) => {
    expect(formGroups(many(length)).map((job) => updatesOf(job).length)).toEqual(sizes);
  });

  test("only patch and minor updates that are safe and fix no vulnerability take part", () => {
    const [job] = ABC;
    expect(isSmallUpdate(job!)).toBe(true);
    expect(isSmallUpdate({ ...job!, mayMergeAlone: false })).toBe(false);
    expect(isSmallUpdate({ ...job!, package: { ...update("2.0.0"), level: "major" } })).toBe(false);
    expect(isSmallUpdate({ ...job!, package: { ...update("1.1.0"), vulnerability: { severity: "low", advisories: [] } } })).toBe(false);
  });

  test("the task and the title name every package, and the job is a small update for the foreman", () => {
    expect(GROUP.title).toBe("Update 3 packages together: a, b, c");
    for (const name of ["a", "b", "c"]) {
      expect(GROUP.instructions).toContain(`"${name}" from version 1.0.0 to 1.1.0 (a minor update): change "^1.0.0" to "^1.1.0"`);
    }
    expect(GROUP.mayMergeAlone).toBe(true);
    expect(groupOf(GROUP)).toBe(2);
    expect(isPackageChange(JSON.parse(JSON.stringify(GROUP.package)))).toBe(true);
    expect(isPackageChange({ kind: "group", packages: [] })).toBe(false);
    expect(isPackageChange({ kind: "group", packages: [{ name: "a" }] })).toBe(false);
  });

  test("the plan holds the group instead of its packages, and leaves the others alone", async () => {
    const { rebuilds } = await setUp([], {}, { options: ON });
    const major = { ...single("big", "2.0.0"), mayMergeAlone: false };
    const { jobs, covered } = await rebuilds.plan("base-1", scouts([...ABC, major]));
    expect(jobs).toEqual([GROUP]);
    expect([...covered].toSorted((one, other) => one.localeCompare(other))).toEqual(ids(ABC));
  });

  test("switched off, everything is as before", async () => {
    const { rebuilds } = await setUp([], {}, { options: { groupSmallUpdates: false } });
    expect(await rebuilds.plan("base-1", scouts(many(10)))).toEqual({ jobs: [], covered: new Set(), neverAgain: [] });
  });

  test("a package whose version had a job, or that has an open pull request or an unfinished job, does not take part", async () => {
    const records = [finished(ready(single("closed"), 1)), finished(ready(single("open", "1.0.5"), 2)), unfinished(single("busy", "1.0.5")), finished(parkedWithout(single("old", "1.0.5")))];
    const { rebuilds } = await setUp(records, { 1: { isOpen: false }, 2: { headCommit: "theirs" } }, { options: ON });
    const { jobs } = await rebuilds.plan("base-1", scouts([single("closed"), single("open"), single("busy"), single("old"), single("x"), single("y")]));
    expect(jobs.map((job) => updatesOf(job).map(({ name }) => name))).toEqual([["old", "x", "y"]]);
  });
});

describe("the change policy for a group", () => {
  const manifest = (versions: Record<string, string>, extra: object = {}) => JSON.stringify({ name: "t", dependencies: versions, ...extra });
  const before = manifest({ a: "^1.0.0", b: "^1.0.0", c: "^1.0.0", d: "^1.0.0" });
  const all = { a: "^1.1.0", b: "^1.1.0", c: "^1.1.0", d: "^1.0.0" };
  const check = (after: string, paths = ["package.json", "package-lock.json"]) => findForbiddenChange(
    paths.map((path) => ({ path, mode: "100644" })), async () => "", { job: GROUP, readFile: async (_path, side) => (side === "old" ? before : after) },
  );

  test("allows exactly its versions and the lockfile", async () => {
    expect(await check(manifest(all))).toBeUndefined();
  });

  test.each<[string, string, string]>([
    ["another package", manifest({ ...all, d: "^1.1.0" }), "changes more than the version of a, b, c"],
    ["another field", manifest(all, { scripts: {} }), "changes more than"],
    ["only some of them", manifest({ ...all, c: "^1.0.0" }), 'asks for "^1.0.0" of c'],
    ["another version", manifest({ ...all, b: "^1.2.0" }), 'asks for "^1.2.0" of b'],
    ["a removed one", manifest({ a: "^1.1.0", b: "^1.1.0", d: "^1.0.0" }), "c was added to or removed from"],
  ])("refuses %s", async (_name, after, reason) => {
    expect(await check(after)).toContain(reason);
  });

  test("refuses any other package file", async () => {
    expect(await check(manifest(all), ["sub/package.json"])).toContain("this job may only change package.json and package-lock.json");
  });
});

describe("a group that did not pass", () => {
  /** Settles as often as a night does, and gives what the next plan holds. */
  const planAfter = async (setup: Awaited<ReturnType<typeof setUp>>, more = {}, jobs = ABC, base = "base-2") => {
    const rebuilds = setup.start(more);
    await rebuilds.settle();
    return rebuilds.plan(base, scouts(jobs));
  };

  test.each<[string, JobState, string]>([
    ["was rejected twice", rejectedWithout(), "The tests failed."],
    ["needs a person's decision", personDecides(), `${PERSON_DECIDES}a needs a new license`],
  ])("without a pull request, and %s, lets its packages go at once and never comes back", async (_name, state, why) => {
    const setup = await setUp([finished(state)], {}, { options: ON });
    const free = { jobs: [], covered: new Set(), neverAgain: [] };
    expect(await planAfter(setup)).toEqual(free);
    expect(await planAfter(setup, LATER, ABC, "base-3")).toEqual(free);
    expect(setup.splits()).toEqual([{
      outcome: "split", jobId: GROUP.id, title: GROUP.title, why, packages: ["a", "b", "c"].map((name) => ({ name, from: "1.0.0", to: "1.1.0" })),
    }]);
    // Newer versions are other work and may share a group again.
    const newer = ["a", "b", "c"].map((name) => single(name, "1.2.0"));
    expect((await planAfter(setup, LATER, newer)).jobs).toEqual([groupJob(newer)]);
  });

  test("before the split is noted, its packages wait", async () => {
    const { rebuilds } = await setUp([finished(rejectedWithout())], {}, { options: ON });
    const { jobs, covered } = await rebuilds.plan("base-2", scouts(ABC));
    expect(jobs).toEqual([]);
    expect([...covered]).toEqual(ids(ABC));
  });

  test("because of a timeout is tried again in a later shift, three times in all, and then lets go", async () => {
    const setup = await setUp([finished(timedOut())], {}, { options: ON });
    const waits = { jobs: [], covered: new Set(ids(ABC)) };
    expect(await planAfter(setup)).toMatchObject(waits);
    // A new base commit or a restart of the same shift changes nothing.
    expect(await planAfter(setup, {}, ABC, "base-3")).toMatchObject(waits);
    const second = await planAfter(setup, LATER);
    expect(second).toMatchObject({ jobs: [{ id: AGAIN, package: GROUP.package, repeats: { jobId: GROUP.id } }], covered: new Set(ids(ABC)) });
    setup.records.push(finished(timedOut(second.jobs[0])));
    expect(await planAfter(setup, LATER)).toMatchObject(waits);
    const third = await planAfter(setup, { shift: "night 3" });
    expect(ids(third.jobs)).toEqual([rebuildId(GROUP.id, 3)]);
    setup.records.push(finished(timedOut(third.jobs[0])));
    expect(setup.splits()).toEqual([]);
    expect(await planAfter(setup, { shift: "night 3" })).toEqual({ jobs: [], covered: new Set(), neverAgain: [] });
    expect(setup.splits()).toMatchObject([{ outcome: "split", why: expect.stringContaining("3 jobs for this group ended without a pull request") }]);
  });

  test("continues first if it stopped in the middle", async () => {
    const setup = await setUp([unfinished(GROUP)], {}, { options: ON });
    const { jobs, covered } = await planAfter(setup, {}, [...ABC, single("d")]);
    expect(jobs).toEqual([GROUP]);
    expect([...covered]).toEqual(ids(ABC));
  });

  test("is closed first if its pull request is open, with one comment, and only then split up", async () => {
    const setup = await setUp([finished(rejectedByGate())], {}, { options: ON });
    expect((await planAfter(setup)).covered).toEqual(new Set());
    expect(setup.github.pulls[1]).toMatchObject({ isOpen: false });
    expect(setup.github.comments).toEqual({ 1: [SPLIT_COMMENT] });
    expect(setup.splits()).toMatchObject([{ outcome: "split", number: 1, why: "The tests failed." }]);
    const { reads } = setup.github;
    await setup.start().settle();
    expect(setup.github.reads).toBe(reads);
  });

  test.each(MOMENTS)("after a kill %s has no package in two open pull requests", async (moment) => {
    const setup = await setUp([finished(rejectedByGate())], {}, { options: ON });
    setup.github.dieAt = moment;
    void setup.start().settle();
    await setup.death;
    // Whatever a plan says now, its packages are free only if the pull request is closed and that is known.
    expect((await setup.start().plan("base-2", scouts(ABC))).covered).toEqual(new Set(ids(ABC)));
    expect(await planAfter(setup)).toEqual({ jobs: [], covered: new Set(), neverAgain: [] });
    expect(setup.github.pulls[1]).toMatchObject({ isOpen: false });
    expect(setup.github.comments).toEqual({ 1: [SPLIT_COMMENT] });
    expect(setup.splits()).toHaveLength(1);
  });

  test.each<[string, JobState]>([
    ["needs a person's decision", ready(GROUP, 1, { isFinal: true, parkReason: `${PERSON_DECIDES}look` })],
    ["got no gate result in time", ready(GROUP, 1, { isFinal: true, parkReason: "no result", checks: { tests: "passed", skeptic: "passed", gate: "no result in time" } })],
    ["is ready to merge after a second try", ready(GROUP, 1, { attempt: 2 })],
  ])("stays open and whole if its pull request %s", async (_name, state) => {
    const setup = await setUp([finished(state)], {}, { options: ON });
    expect(await planAfter(setup, LATER)).toEqual({ jobs: [], covered: new Set(ids(ABC)), neverAgain: [] });
    expect([setup.github.pulls, setup.github.comments, setup.splits()]).toEqual([{}, {}, []]);
  });

  test("stays open and whole if a person pushed to it, also right after the comment, or GitHub refuses", async () => {
    const pushed = await setUp([finished(rejectedByGate())], { 1: { headCommit: "theirs" } }, { options: ON });
    const later = await setUp([finished(rejectedByGate())], {}, { options: ON });
    later.github.onComment = () => {
      later.github.pulls[1] = { headCommit: "theirs" };
    };
    const refused = await setUp([finished(rejectedByGate())], {}, { options: ON });
    refused.github.onComment = () => {
      throw new GitHubRefusal("HTTP 403");
    };
    for (const setup of [pushed, later, refused]) {
      expect((await planAfter(setup)).covered).toEqual(new Set(ids(ABC)));
      expect(setup.github.pulls[1]?.isOpen).toBeUndefined();
      expect(setup.splits()).toMatchObject([{ outcome: "kept", number: 1 }]);
    }
  });

  test.each<[string, JobState]>([["was rejected", rejectedByGate()], ["was good", ready(GROUP, 1)]])(
    "and that a person closed never comes back in these versions, if it %s", async (_name, state) => {
      const setup = await setUp([finished(state)], { 1: { isOpen: false } }, { options: ON });
      const { jobs, covered, neverAgain } = await planAfter(setup, LATER);
      expect([jobs, covered]).toEqual([[], new Set(ids(ABC))]);
      expect(neverAgain).toMatchObject([{ title: GROUP.title, why: expect.stringContaining("a person closed") }]);
      expect(setup.splits()).toEqual([]);
    },
  );

  test("holds its packages back if its saved state cannot be read, as long as the queue names it", async () => {
    const setup = await setUp([], {}, { damaged: [GROUP.id], options: { ...ON, queuedJobs: async () => [GROUP] } });
    expect(await planAfter(setup)).toEqual({ jobs: [GROUP], covered: new Set(ids(ABC)), neverAgain: [] });
  });
});

describe("an open group", () => {
  const plan = async (pull: Partial<PullRequest>, jobs: Job[], skipped: DependencyScoutResult["skipped"] = []) => {
    const setup = await setUp([finished(ready(GROUP, 1))], { 1: pull }, { options: ON });
    return { ...setup, result: await setup.rebuilds.plan("base-2", scouts(jobs, skipped)) };
  };

  test("that conflicts is made again with the packages that are still found", async () => {
    const left = [single("a"), single("b", "1.2.0")];
    const { result } = await plan(CONFLICT, left);
    expect(result.jobs).toMatchObject([{ id: AGAIN, package: groupJob(left).package, replaces: { number: 1, jobId: GROUP.id } }]);
    expect(result.jobs[0]!.replaces).not.toHaveProperty("because");
    expect(result.covered).toEqual(new Set(ids(left)));
  });

  test("with a newer version of one package is made again as a whole", async () => {
    const today = [single("a", "1.2.0"), ABC[1]!, ABC[2]!];
    const { result } = await plan({}, today);
    expect(result.jobs).toMatchObject([{ id: AGAIN, package: groupJob(today).package, replaces: { number: 1, because: "newer version" } }]);
    expect(result.covered).toEqual(new Set(ids(today)));
  });

  test("waits while the scout skips one of its packages, so that no update gets lost", async () => {
    const { result, news } = await plan({}, [single("a", "1.2.0"), ABC[1]!], [{ id: "x", name: "c", reason: "too young" }]);
    expect(result.jobs).toEqual([]);
    expect(result.covered).toEqual(new Set(["deps-a-1-2-0", "deps-b-1-1-0"]));
    expect(news()).toMatchObject([{ outcome: "left", why: "it waits, because the dependency scout skipped c: too young" }]);
  });

  test("is replaced once the new one is good, and stays if that one is rejected, which is then not split up", async () => {
    const base = replacing(groupJob([single("a", "1.2.0"), ABC[1]!, ABC[2]!]), GROUP, 1);
    const second: Job = { ...base, id: AGAIN, replaces: { ...base.replaces!, because: "newer version" } };
    const good = await setUp([finished(ready(GROUP, 1)), finished(ready(second, 2))], {}, { options: ON });
    await good.rebuilds.settle();
    expect(good.github.comments).toEqual({ 1: ["Replaced by #2, which updates the same packages, at least one of them to a newer version."] });
    for (const state of [rejectedByGate(second, 2), rejectedWithout(second)]) {
      const bad = await setUp([finished(ready(GROUP, 1)), finished(state)], {}, { options: ON });
      await bad.rebuilds.settle();
      expect([bad.github.pulls, bad.github.comments, bad.splits()]).toEqual([{}, {}, []]);
      expect((await bad.rebuilds.plan("base-2", scouts(ABC))).covered).toEqual(new Set(ids(ABC)));
    }
  });
});
