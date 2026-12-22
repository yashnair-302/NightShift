import path from "node:path";
import { describe, expect, test } from "vitest";
import type { JobRecord } from "../src/checkpoint-store.ts";
import { createGitHub, GitHubRefusal, type PullRequest } from "../src/github.ts";
import { initialState, type Job, type JobState, type PackageUpdate } from "../src/job.ts";
import { createProgram } from "../src/program.ts";
import { READY } from "../src/pull-requests.ts";
import { commentFor, createRebuilds, isSameWork, rebuildId, type Found, type RebuildNews } from "../src/rebuild.ts";
import { SetupError } from "../src/setup-error.ts";
import { ShiftOver } from "../src/shift-over.ts";
import type { StepLogEntry } from "../src/step-log.ts";
import { seamsFor, writeFakes } from "./fake-services.ts";
import { fastClock } from "./fake-sonar.ts";
import { temporaryDirectory } from "./helpers.ts";

const PLACE = { githubRepo: "owner/target", baseBranch: "master" };

const update = (to: string, name = "left-pad"): PackageUpdate =>
  ({ kind: "update", name, from: "1.0.0", to, range: "^1.0.0", level: "minor", vulnerability: null, releasedAt: null });
const packageJob = (id: string, to: string, name?: string): Job => ({ id, title: id, instructions: `Update to ${to}.`, mayMergeAlone: true, package: update(to, name) });
const debtJob = (id: string, line = 1): Job =>
  ({ id, title: id, instructions: `Fix line ${line}.`, file: "a.ts", rule: "typescript:S1", issues: [{ line, message: "Prefer that." }], sonarType: "CODE_SMELL" });
const lockfileJob = (id: string, name: string): Job => ({ id, title: id, instructions: "npm does it.", package: { kind: "lockfile", packages: [{ name, severity: "high" }] } });

/** A finished job that passed everything and waits for a person, unless told otherwise. */
function ready(job: Job, number: number, changes: Partial<JobState> = {}): JobState {
  const commit = `commit-${number}`;
  return {
    ...initialState(job), commit, resetTo: commit, baseCommit: "base-1", prNumber: number, prUrl: `url-${number}`, outcome: "parked", parkReason: READY,
    checks: { tests: "passed", skeptic: "passed", gate: "passed", others: "there are none" }, ...changes,
  };
}
const parkedWithout = (job: Job, reason = "both tries failed", baseCommit = "base-2"): JobState =>
  ({ ...initialState(job), baseCommit, outcome: "parked", parkReason: reason });

const finished = (state: JobState): JobRecord =>
  ({ version: 1, job: state.job, checkpoint: { state: { nodes: { log: { content: state } } } } as unknown as JobRecord["checkpoint"] });
const unfinished = (job: Job): JobRecord => ({ version: 1, job, checkpoint: null });
const replacing = (job: Job, old: Job, number: number, baseCommit = "base-2"): Job => ({ ...job, replaces: { jobId: old.id, number, url: `url-${number}`, baseCommit } });

const found = (debt: Partial<NonNullable<Found["debt"]>> = {}, deps: Partial<NonNullable<Found["deps"]>> = {}): Found =>
  ({ debt: { jobs: [], skipped: [], risky: [], ...debt }, deps: { jobs: [], skipped: [], ...deps } });

type Moment = "before comment" | "after comment" | "before close" | "after close";

/** `pulls` says how each pull request differs from an open one without a conflict. */
async function setUp(records: JobRecord[], pulls: Record<number, Partial<PullRequest>> = {}, { damaged = [], merges = {} }: { damaged?: string[]; /** The merge commits that each base commit holds. */ merges?: Record<string, string[]> } = {}) {
  const root = await temporaryDirectory();
  const github = { pulls, comments: {} as Record<number, string[]>, reads: 0, dieAt: undefined as Moment | undefined, onComment: () => {}, failure: undefined as Error | undefined };
  const written: StepLogEntry[] = [];
  const clock = fastClock();
  let died = () => {};
  const death = new Promise<void>((resolve) => {
    died = resolve;
  });
  /** The process dies here: this call never comes back. */
  const reach = async (moment: Moment): Promise<void> => {
    if (github.dieAt === moment) {
      github.dieAt = undefined;
      died();
      await new Promise(() => {});
    }
  };
  const jobOf = (number: number): string => records.find(({ checkpoint }) => JSON.stringify(checkpoint).includes(`"prNumber":${number},`))?.job.id ?? "none";
  const start = () => createRebuilds({
    checkpoints: { list: async () => [...records], damaged: async () => damaged.map((jobId) => ({ jobId, reason: "broken" })) },
    contains: async (commit, base) => merges[base]?.includes(commit) === true,
    github: {
      async read(number) {
        github.reads += 1;
        if (github.failure !== undefined) {
          throw github.failure;
        }
        return {
          number, url: `https://github.com/owner/target/pull/${number}`, isOpen: true, isMerged: false, isDraft: false, mergeable: true,
          baseRepo: "owner/target", baseBranch: "master", headRepo: "owner/target", headBranch: `nightshift/${jobOf(number)}`,
          headCommit: `commit-${number}`, mergeCommit: null, body: "", ...github.pulls[number],
        };
      },
      comments: async (number) => github.comments[number] ?? [],
      async comment(number, body) {
        await reach("before comment");
        github.comments[number] = [...(github.comments[number] ?? []), body];
        github.onComment();
        await reach("after comment");
      },
      async close(number) {
        await reach("before close");
        github.pulls[number] = { ...github.pulls[number], isOpen: false };
        await reach("after close");
      },
    },
    place: PLACE, patiently: (work) => work(), clock, log: { write: async (entry) => void written.push(entry) }, file: path.join(root, "rebuilds.json"),
  });
  const news = () => written.filter(({ event }) => event === "rebuild").map(({ data }) => data as unknown as RebuildNews);
  return { github, start, rebuilds: start(), news, written, clock, death, records };
}

const CONFLICT: Partial<PullRequest> = { mergeable: false };
const OLD = packageJob("deps-left-pad-1-3-0", "1.3.0");
const DEBT = debtJob("debt-a");

describe("planning", () => {
  test("a conflicting package update is rebuilt with today's version, and the scout's own job for it is left out", async () => {
    const { rebuilds, news } = await setUp([finished(ready(OLD, 1))], { 1: CONFLICT });
    const today = packageJob("deps-left-pad-1-4-0", "1.4.0");
    const other = packageJob("deps-other", "2.0.0", "other");
    const { jobs, covered } = await rebuilds.plan("base-2", found({}, { jobs: [today, other] }));
    expect(jobs).toEqual([{
      ...today, id: "deps-left-pad-1-3-0-r2",
      replaces: { jobId: OLD.id, number: 1, url: "https://github.com/owner/target/pull/1", baseCommit: "base-2" },
    }]);
    expect([...covered]).toEqual([today.id]);
    expect(news()).toEqual([{ outcome: "planned", number: 1, jobId: OLD.id, newJobId: "deps-left-pad-1-3-0-r2" }]);
  });

  test("a conflicting SonarQube fix is rebuilt with today's line numbers, also if the scout now thinks it risky", async () => {
    const { rebuilds } = await setUp([finished(ready(DEBT, 1))], { 1: CONFLICT });
    const risky = { ...debtJob("debt-a", 9), risky: true, mayMergeAlone: false };
    const { jobs } = await rebuilds.plan("base-2", found({ risky: [risky] }));
    expect(jobs).toMatchObject([{ id: "debt-a-r2", risky: true, mayMergeAlone: false, issues: [{ line: 9 }], replaces: { number: 1 } }]);
  });

  test("a conflicting lockfile job is rebuilt from today's lockfile job", async () => {
    const { rebuilds } = await setUp([finished(ready(lockfileJob("deps-lockfile-1", "minimist"), 1))], { 1: CONFLICT });
    const { jobs, covered } = await rebuilds.plan("base-2", found({}, { jobs: [lockfileJob("deps-lockfile-2", "ini")] }));
    expect(jobs).toMatchObject([{ id: "deps-lockfile-1-r2", package: { packages: [{ name: "ini" }] } }]);
    expect([...covered]).toEqual(["deps-lockfile-2"]);
  });

  test.each<[string, Partial<PullRequest>]>([
    ["has no conflict", { mergeable: true }],
    ["was closed", { ...CONFLICT, isOpen: false }],
    ["is not the crew's own", { ...CONFLICT, baseRepo: "original/target" }],
  ])("a pull request that %s is left alone", async (_name, pull) => {
    const { rebuilds, news } = await setUp([finished(ready(DEBT, 1))], { 1: pull });
    expect((await rebuilds.plan("base-2", found({ jobs: [DEBT] }))).jobs).toEqual([]);
    expect(news()).toEqual([]);
  });

  test("one that a person pushed to is left alone, and the report is told", async () => {
    const { rebuilds, news } = await setUp([finished(ready(DEBT, 1))], { 1: { ...CONFLICT, headCommit: "theirs" } });
    expect((await rebuilds.plan("base-2", found({ jobs: [DEBT] }))).jobs).toEqual([]);
    expect(news()).toMatchObject([{ outcome: "left", number: 1, why: expect.stringContaining("a person pushed to it") }]);
  });

  test.each<[string, Job, Found, Partial<RebuildNews>]>([
    ["an issue that is gone", DEBT, found(), { outcome: "fixed" }],
    ["a package that is up to date", OLD, found(), { outcome: "fixed" }],
    ["work that the debt scout skips", DEBT, found({ skipped: [{ id: "x", file: "a.ts", rule: "typescript:S1", reason: "forbidden" }] }), { outcome: "left", why: "the debt scout skipped it: forbidden" }],
    ["work that the dependency scout skips", OLD, found({}, { skipped: [{ id: "x", name: "left-pad", reason: "too young" }] }), { outcome: "left", why: "the dependency scout skipped left-pad: too young" }],
    ["a job without a rule or package", { id: "mine", title: "t", instructions: "i" }, found(), { outcome: "left", why: expect.stringContaining("names no package") as string }],
  ])("%s is not rebuilt", async (_name, job, scouts, expected) => {
    const { rebuilds, news } = await setUp([finished(ready(job, 1))], { 1: CONFLICT });
    expect((await rebuilds.plan("base-2", scouts)).jobs).toEqual([]);
    expect(news()).toMatchObject([expected]);
  });

  test("without a scout's result nothing is decided, and the next scan looks again", async () => {
    const { rebuilds, news, github } = await setUp([finished(ready(DEBT, 1)), finished(ready(OLD, 2))], { 1: CONFLICT, 2: CONFLICT });
    expect((await rebuilds.plan("base-2", { debt: undefined, deps: undefined })).jobs).toEqual([]);
    expect(news()).toEqual([]);
    expect((await rebuilds.plan("base-2", found({ jobs: [DEBT] }, { jobs: [OLD] }))).jobs.map(({ id }) => id)).toEqual(["deps-left-pad-1-3-0-r2", "debt-a-r2"]);
    const { reads } = github;
    await rebuilds.plan("base-2", found({ jobs: [DEBT] }, { jobs: [OLD] }));
    expect(github.reads).toBe(reads);
  });

  test("while GitHub does not know the conflict yet, a newer update of the same package waits", async () => {
    const { rebuilds, github } = await setUp([finished(ready(OLD, 1))], { 1: { mergeable: null } });
    const scouts = found({}, { jobs: [packageJob("deps-left-pad-1-4-0", "1.4.0")] });
    expect(await rebuilds.plan("base-2", scouts)).toEqual({ jobs: [], covered: new Set(["deps-left-pad-1-4-0"]), neverAgain: [] });
    github.pulls[1] = CONFLICT;
    expect((await rebuilds.plan("base-2", scouts)).jobs).toHaveLength(1);
  });

  test("a pull request made from this very base commit waits for the newer commit that GitHub knows", async () => {
    const { rebuilds, news } = await setUp([finished(ready(DEBT, 1))], { 1: CONFLICT });
    expect((await rebuilds.plan("base-1", found({ jobs: [DEBT] }))).jobs).toEqual([]);
    expect(news()).toEqual([]);
  });

  test("the same base commit is never tried twice, also after a restart, but a new one is", async () => {
    const second = replacing(debtJob("debt-a-r2"), DEBT, 1);
    const { start, news } = await setUp([finished(ready(DEBT, 1)), finished(parkedWithout(second))], { 1: CONFLICT });
    expect((await start().plan("base-2", found({ jobs: [DEBT] }))).jobs).toEqual([]);
    expect(news()).toMatchObject([{ outcome: "left", why: "job debt-a-r2 already tried that on the same base commit: both tries failed" }]);
    expect((await start().plan("base-3", found({ jobs: [DEBT] }))).jobs).toMatchObject([{ id: "debt-a-r3", replaces: { jobId: "debt-a", number: 1 } }]);
  });

  test("a rebuild that conflicts later is rebuilt itself, and its version is not queued twice", async () => {
    const second = replacing(packageJob(`${OLD.id}-r2`, "1.4.0"), OLD, 1);
    const { rebuilds, github } = await setUp([finished(ready(OLD, 1)), finished(ready(second, 2, { baseCommit: "base-2" }))], { 1: { isOpen: false }, 2: {} });
    const scouts = found({}, { jobs: [packageJob("deps-left-pad-1-4-0", "1.4.0")] });
    expect(await rebuilds.plan("base-3", scouts)).toEqual({ jobs: [], covered: new Set(["deps-left-pad-1-4-0"]), neverAgain: [] });
    github.pulls[2] = CONFLICT;
    expect((await rebuilds.plan("base-4", scouts)).jobs).toMatchObject([{ id: `${OLD.id}-r3`, replaces: { jobId: second.id, number: 2 } }]);
  });

  test("a rebuild that stopped with an error continues", async () => {
    const second = replacing(debtJob("debt-a-r2"), DEBT, 1);
    const { rebuilds } = await setUp([finished(ready(DEBT, 1)), unfinished(second)], { 1: CONFLICT });
    expect((await rebuilds.plan("base-5", found({ jobs: [DEBT] }))).jobs).toEqual([second]);
  });

  test("of two pull requests for the same package only the newer one is rebuilt", async () => {
    const newer = packageJob("deps-left-pad-1-4-0", "1.4.0");
    const { rebuilds, news } = await setUp([finished(ready(OLD, 1)), finished(ready(newer, 2))], { 1: CONFLICT, 2: CONFLICT });
    const { jobs } = await rebuilds.plan("base-2", found({}, { jobs: [packageJob("deps-left-pad-1-5-0", "1.5.0")] }));
    expect(jobs.map(({ id }) => id)).toEqual(["deps-left-pad-1-4-0-r2"]);
    expect(news()).toMatchObject([{ number: 2, outcome: "planned" }, { number: 1, outcome: "left", why: "job deps-left-pad-1-4-0-r2 already does the same work" }]);
  });

  test("one that cannot be read is logged and looked at again, but a missing sign-in stops the shift", async () => {
    const { rebuilds, github, written } = await setUp([finished(ready(DEBT, 1))], { 1: CONFLICT });
    github.failure = new Error("Gave up after 5 tries");
    expect((await rebuilds.plan("base-2", found({ jobs: [DEBT] }))).jobs).toEqual([]);
    expect(written).toMatchObject([{ event: "failed", detail: "pull request 1: Gave up after 5 tries" }]);
    github.failure = new SetupError("not signed in");
    await expect(rebuilds.plan("base-2", found())).rejects.toThrow("not signed in");
    github.failure = new ShiftOver("the shift ended");
    await expect(rebuilds.settle()).resolves.toBeUndefined();
    await expect(rebuilds.plan("base-2", found())).rejects.toThrow(ShiftOver);
  });
});

describe("finished work that the scouts find again", () => {
  const again = (job: Job, earlier: Job, baseCommit = "base-2"): Job => ({ ...job, repeats: { jobId: earlier.id, baseCommit } });
  const MERGED: Partial<PullRequest> = { isOpen: false, isMerged: true, mergeable: null, mergeCommit: "merge-1" };
  const CLOSED: Partial<PullRequest> = { isOpen: false };
  const DEBT_AGAIN = found({ jobs: [DEBT] });

  test("gets a new job if the last one was parked without a pull request and the base has a new commit", async () => {
    const { rebuilds } = await setUp([finished(parkedWithout(DEBT, "out of time", "base-1"))]);
    expect(await rebuilds.plan("base-1", DEBT_AGAIN)).toMatchObject({ jobs: [], neverAgain: [] });
    const { jobs, covered } = await rebuilds.plan("base-2", DEBT_AGAIN);
    expect(jobs).toEqual([{ ...DEBT, id: "debt-a-r2", repeats: { jobId: "debt-a", baseCommit: "base-2" } }]);
    expect([...covered]).toEqual(["debt-a"]);
    expect((await rebuilds.plan("base-3", found())).jobs).toEqual([]);
  });

  test("gets three jobs at most, and then the reason is told", async () => {
    const second = again(debtJob("debt-a-r2"), DEBT);
    const third = again(debtJob("debt-a-r3"), second, "base-3");
    const two = [finished(parkedWithout(DEBT, "x", "base-1")), finished(parkedWithout(second))];
    const { start, records } = await setUp(two);
    expect((await start().plan("base-2", DEBT_AGAIN)).jobs).toEqual([]);
    expect((await start().plan("base-3", DEBT_AGAIN)).jobs).toMatchObject([{ id: "debt-a-r3", repeats: { jobId: "debt-a-r2" } }]);
    records.push(finished(parkedWithout(third, "x", "base-3")));
    expect(await start().plan("base-4", DEBT_AGAIN)).toMatchObject({
      jobs: [], neverAgain: [{ id: "debt-a", title: "debt-a", why: "3 jobs for this work ended without a pull request" }],
    });
  });

  test.each<[string, Partial<JobState>, Partial<PullRequest>]>([
    ["the crew", { outcome: "merged", mergeCommit: "merge-1" }, {}],
    ["a person", {}, MERGED],
  ])("gets a new job after a merge by %s, but only on a base commit that holds the merge", async (_name, state, pull) => {
    const { rebuilds } = await setUp([finished(ready(DEBT, 1, state))], { 1: pull }, { merges: { "base-3": ["merge-1"] } });
    expect(await rebuilds.plan("base-2", DEBT_AGAIN)).toMatchObject({ jobs: [], neverAgain: [] });
    expect((await rebuilds.plan("base-3", DEBT_AGAIN)).jobs).toMatchObject([{ id: "debt-a-r2", repeats: { jobId: "debt-a", baseCommit: "base-3" } }]);
  });

  test("is counted anew after a merge", async () => {
    const second = again(debtJob("debt-a-r2"), DEBT);
    const third = again(debtJob("debt-a-r3"), second);
    const before = [finished(parkedWithout(DEBT, "x", "base-1")), finished(parkedWithout(second)), finished(ready(third, 1))];
    const { rebuilds } = await setUp(before, { 1: MERGED }, { merges: { "base-4": ["merge-1"] } });
    expect((await rebuilds.plan("base-4", DEBT_AGAIN)).jobs).toMatchObject([{ id: "debt-a-r4", repeats: { jobId: "debt-a-r3" } }]);
  });

  test("never gets one while a pull request is open, or after a person closed it", async () => {
    const open = await setUp([finished(ready(DEBT, 1))]);
    expect(await open.rebuilds.plan("base-2", DEBT_AGAIN)).toMatchObject({ jobs: [], neverAgain: [] });
    const closed = await setUp([finished(ready(DEBT, 1))], { 1: CLOSED });
    for (const base of ["base-2", "base-3"]) {
      expect(await closed.rebuilds.plan(base, DEBT_AGAIN)).toMatchObject({
        jobs: [], neverAgain: [{ id: "debt-a", why: "a person closed its pull request, and a closed one stays closed" }],
      });
    }
    expect((await closed.rebuilds.plan("base-4", found())).neverAgain).toEqual([]);
  });

  test("never gets one while an older pull request of the same work is still open", async () => {
    const second = replacing(debtJob("debt-a-r2"), DEBT, 1);
    const records = [finished(ready(DEBT, 1)), finished(ready(second, 2, { baseCommit: "base-2" }))];
    const merges = { "base-3": ["merge-1"] };
    const open = await setUp(records, { 2: MERGED }, { merges });
    expect((await open.rebuilds.plan("base-3", DEBT_AGAIN)).jobs).toEqual([]);
    const replaced = await setUp(records, { 1: CLOSED, 2: MERGED }, { merges });
    expect((await replaced.rebuilds.plan("base-3", DEBT_AGAIN)).jobs).toMatchObject([{ id: "debt-a-r3", repeats: { jobId: "debt-a-r2" } }]);
  });

  test("a newer version of a package is other work, so the scout's own job for it is left alone", async () => {
    const { rebuilds } = await setUp([finished(ready(OLD, 1))], { 1: CLOSED });
    const newer = packageJob("deps-left-pad-1-4-0", "1.4.0");
    expect(await rebuilds.plan("base-2", found({}, { jobs: [newer] }))).toEqual({ jobs: [], covered: new Set(), neverAgain: [] });
  });

  test("a job that merged and conflicts in its next round is rebuilt, and both kinds share one row of ids", async () => {
    const second = again(debtJob("debt-a-r2"), DEBT);
    const { rebuilds, records, github } = await setUp([finished(ready(DEBT, 1)), finished(ready(second, 2, { baseCommit: "base-2" }))], { 1: MERGED, 2: CONFLICT });
    expect((await rebuilds.plan("base-3", DEBT_AGAIN)).jobs).toMatchObject([{ id: "debt-a-r3", replaces: { jobId: "debt-a-r2", number: 2 } }]);
    records.push(finished(ready(replacing(debtJob("debt-a-r3"), second, 2, "base-3"), 3, { baseCommit: "base-3" })));
    await rebuilds.settle();
    expect(github.comments).toEqual({ 2: [commentFor(3)] });
  });

  test("a kill at any moment never makes two jobs for the same work", async () => {
    const { start, records } = await setUp([finished(parkedWithout(DEBT, "x", "base-1"))]);
    const planned = async (base: string) => (await start().plan(base, DEBT_AGAIN)).jobs;
    // Killed after the plan and before the start: the same id again, also on a newer base.
    const [job] = await planned("base-2");
    expect((await planned("base-2")).map(({ id }) => id)).toEqual([job!.id]);
    expect((await planned("base-3")).map(({ id }) => id)).toEqual([job!.id]);
    // Killed at any step of the job: it continues as it was saved.
    records.push(unfinished(job!));
    expect(await planned("base-3")).toEqual([job]);
    // Killed right after its end, before the queue knew.
    records[1] = finished(parkedWithout(job!, "x", "base-2"));
    expect(await planned("base-2")).toEqual([]);
    records[1] = finished(ready(job!, 2, { baseCommit: "base-2" }));
    expect(await planned("base-3")).toEqual([]);
  });

  test("the plan follows a job that ended meanwhile, without a new base commit", async () => {
    const { rebuilds, records } = await setUp([finished(parkedWithout(DEBT, "x", "base-1"))]);
    const [job] = (await rebuilds.plan("base-2", DEBT_AGAIN)).jobs;
    records.push(finished(parkedWithout(job!)));
    expect((await rebuilds.plan("base-2", DEBT_AGAIN)).jobs).toEqual([]);
  });
});

describe("a saved state that cannot be read", () => {
  const second = replacing(debtJob("debt-a-r2"), DEBT, 1);

  test.each<[string, JobRecord[], string]>([
    ["the rebuild", [finished(ready(DEBT, 1))], "debt-a-r2"],
    ["the first job", [finished(ready(second, 2, { baseCommit: "base-2" }))], "debt-a"],
  ])("of %s holds back that work, and only that", async (_name, records, damaged) => {
    const other = ready(OLD, 7);
    const { rebuilds } = await setUp([...records, finished(other)], { 1: CONFLICT, 2: CONFLICT, 7: CONFLICT }, { damaged: [damaged] });
    const { jobs, covered } = await rebuilds.plan("base-3", found({ jobs: [DEBT] }, { jobs: [OLD] }));
    expect(jobs.map(({ id }) => id)).toEqual([`${OLD.id}-r2`]);
    expect(covered.has("debt-a")).toBe(true);
  });

  test("an unexpected error in one piece of work does not stop the others", async () => {
    const broken = { ...finished(ready(DEBT, 1)), checkpoint: { state: { nodes: { log: { content: { prNumber: 1 } } } } } as unknown as JobRecord["checkpoint"] };
    const { rebuilds, written } = await setUp([broken, finished(ready(OLD, 7))], { 1: CONFLICT, 7: CONFLICT });
    const { jobs, covered } = await rebuilds.plan("base-3", found({ jobs: [DEBT] }, { jobs: [OLD] }));
    expect(jobs.map(({ id }) => id)).toEqual([`${OLD.id}-r2`]);
    expect(covered.has("debt-a")).toBe(true);
    expect(written.some(({ event }) => event === "failed")).toBe(true);
  });
});

test("comments are read from every page, and a comment and a closing reach the right pull request", async () => {
  const root = await temporaryDirectory();
  const pull = {
    number: 7, state: "open" as const, merged_at: null, merge_commit_sha: null, mergeable: false, draft: false, html_url: "https://github.com/owner/target/pull/7",
    title: "t", body: "b", base: { ref: "master", repo: { full_name: "owner/target" } }, head: { ref: "nightshift/debt-a", sha: "a", repo: { full_name: "owner/target" } },
  };
  const many = Array.from({ length: 100 }, (_, index) => `comment ${index}`);
  const services = await writeFakes(root, root, { pulls: [pull], comments: { 7: many } });
  const github = createGitHub({ gh: createProgram(process.execPath, seamsFor(services, "").ghArguments), repo: "owner/target", waitSeconds: 1 });
  await github.comment(7, commentFor(8));
  expect(await github.comments(7)).toEqual([...many, commentFor(8)]);
  await github.close(7);
  expect(await github.read(7)).toMatchObject({ isOpen: false, isMerged: false, headCommit: "a", body: "b" });
});

describe("the id of a rebuild", () => {
  test("stays within the limit, and two long ids stay different", () => {
    const start = "a".repeat(97);
    expect(rebuildId("debt-a", 2)).toBe("debt-a-r2");
    expect(rebuildId(start, 2)).toBe(`${start}-r2`);
    const long = [`${start}bcd`, `${start}bce`].map((id) => rebuildId(id, 12));
    expect(long[0]).not.toBe(long[1]);
    expect(long.every((id) => id.length === 100 && id.endsWith("-r12"))).toBe(true);
  });

  test("is not one that another job already has", async () => {
    const first = { ...DEBT, id: "x".repeat(100) };
    const second = rebuildId(first.id, 2);
    const { rebuilds } = await setUp([finished(ready(first, 1)), finished(ready({ id: second, title: "t", instructions: "i" }, 7))], { 1: CONFLICT });
    expect((await rebuilds.plan("base-2", found({ jobs: [first] }))).jobs.map(({ id }) => id)).toEqual([rebuildId(first.id, 3)]);
  });

  test("two jobs are the same work only for the same file and rule or the same package", () => {
    expect(isSameWork(DEBT, debtJob("other"), true)).toBe(true);
    expect(isSameWork(DEBT, { ...DEBT, rule: "typescript:S2" }, false)).toBe(false);
    expect(isSameWork(DEBT, OLD, false)).toBe(false);
    expect(isSameWork(OLD, packageJob("x", "1.4.0"), false)).toBe(true);
    expect(isSameWork(OLD, packageJob("x", "1.4.0"), true)).toBe(false);
    expect(isSameWork(OLD, lockfileJob("x", "left-pad"), false)).toBe(false);
  });
});

describe("closing the old pull request", () => {
  const SECOND = replacing(debtJob("debt-a-r2"), DEBT, 1);
  const pair = (second: JobState = ready(SECOND, 2)) => [finished(ready(DEBT, 1)), finished(second)];

  test("happens once the new one passed everything, with one comment, and never again", async () => {
    const { rebuilds, start, github, news } = await setUp(pair(), { 1: CONFLICT });
    await rebuilds.settle();
    expect(github.pulls[1]).toMatchObject({ isOpen: false });
    expect(github.comments).toEqual({ 1: ["Replaced by #2, because this one conflicted with the base branch."] });
    expect(news()).toEqual([{ outcome: "replaced", number: 1, jobId: "debt-a", newJobId: "debt-a-r2", newNumber: 2 }]);
    const { reads } = github;
    await start().settle();
    expect(github.reads).toBe(reads);
    expect(news()).toHaveLength(1);
  });

  test("closes every older one that is still open", async () => {
    const third = replacing(debtJob("debt-a-r3"), SECOND, 2, "base-3");
    const { rebuilds, github } = await setUp([...pair(), finished(ready(third, 3))], { 1: CONFLICT, 2: CONFLICT });
    await rebuilds.settle();
    expect(github.comments).toEqual({ 1: [commentFor(3)], 2: [commentFor(3)] });
    expect([github.pulls[1]!.isOpen, github.pulls[2]!.isOpen, github.pulls[3]]).toEqual([false, false, undefined]);
  });

  test.each<[string, JobState, Partial<PullRequest>, string]>([
    ["was parked without a pull request", parkedWithout(SECOND), {}, "both tries failed"],
    ["failed its gate", ready(SECOND, 2, { checks: { tests: "passed", skeptic: "passed", gate: "failed" }, parkReason: "the gate failed\nmore" }), {}, "the gate failed"],
    ["was rejected by the Skeptic", ready(SECOND, 2, { commit: "commit-3", checks: { tests: "passed", skeptic: "failed" }, parkReason: "the Skeptic says no" }), {}, "the Skeptic says no"],
    ["had a failed GitHub check", ready(SECOND, 2, { checks: { tests: "passed", skeptic: "passed", gate: "passed", others: "failed" }, parkReason: "lint" }), {}, "lint"],
    ["conflicts too", ready(SECOND, 2), CONFLICT, "has a conflict too"],
    ["has an unknown conflict", ready(SECOND, 2), { mergeable: null }, "does not say yet"],
    ["was closed by a person", ready(SECOND, 2), { isOpen: false }, "a person closed the new pull request 2"],
    ["holds another commit", ready(SECOND, 2), { headCommit: "theirs" }, "did not check"],
    ["belongs elsewhere", ready(SECOND, 2), { baseRepo: "original/target" }, "belongs to original/target"],
  ])("does not happen if the new one %s", async (_name, second, pull, why) => {
    const { rebuilds, github, news } = await setUp(pair(second), { 1: CONFLICT, 2: pull });
    await rebuilds.settle();
    expect(github.pulls[1]).toEqual(CONFLICT);
    expect(github.comments).toEqual({});
    expect(news()).toMatchObject([{ outcome: "kept", number: 1, newJobId: "debt-a-r2", why: expect.stringContaining(why) }]);
  });

  test("also follows a new one that was merged meanwhile", async () => {
    const { rebuilds, github } = await setUp(pair(ready(SECOND, 2, { outcome: "merged", parkReason: null })), { 1: CONFLICT, 2: { isOpen: false, isMerged: true, mergeable: null } });
    await rebuilds.settle();
    expect(github.pulls[1]).toMatchObject({ isOpen: false });
  });

  test("does not happen if a person pushed to the old one, before or right after the comment", async () => {
    const before = await setUp(pair(), { 1: { ...CONFLICT, headCommit: "theirs" } });
    await before.rebuilds.settle();
    expect(before.github.comments).toEqual({});
    const after = await setUp(pair(), { 1: CONFLICT });
    after.github.onComment = () => {
      after.github.pulls[1] = { ...CONFLICT, headCommit: "theirs" };
    };
    await after.rebuilds.settle();
    for (const { github, news } of [before, after]) {
      expect(github.pulls[1]!.isOpen).toBeUndefined();
      expect(news()).toMatchObject([{ outcome: "kept", why: expect.stringContaining("a person pushed to it") }]);
    }
  });

  test("an old one that a person closed or merged gets no comment", async () => {
    for (const isMerged of [false, true]) {
      const { rebuilds, github, news } = await setUp(pair(), { 1: { isOpen: false, isMerged } });
      await rebuilds.settle();
      expect(github.comments).toEqual({});
      expect(news()).toEqual([]);
    }
  });

  test.each<Moment>(["before comment", "after comment", "before close", "after close"])("a kill %s ends with one comment and one closed pull request", async (moment) => {
    const { start, github, news, death } = await setUp(pair(), { 1: CONFLICT });
    github.dieAt = moment;
    void start().settle();
    await death;
    await start().settle();
    expect(github.comments).toEqual({ 1: [commentFor(2)] });
    expect(github.pulls[1]).toMatchObject({ isOpen: false });
    expect(news()).toMatchObject([{ outcome: "replaced", newNumber: 2 }]);
  });

  test("a refusal by GitHub is told, and the next shift tries again", async () => {
    const { rebuilds, start, github, news } = await setUp(pair(), { 1: CONFLICT });
    github.onComment = () => {
      throw new GitHubRefusal("HTTP 403");
    };
    await rebuilds.settle();
    expect(news()).toMatchObject([{ outcome: "kept", why: "GitHub refused to close it: HTTP 403" }]);
    github.onComment = () => {};
    await start().settle();
    expect(github.pulls[1]).toMatchObject({ isOpen: false });
    expect(github.comments[1]).toHaveLength(1);
  });
});
