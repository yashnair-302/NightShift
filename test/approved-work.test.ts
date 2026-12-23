/* How approved solutions get into a night, and a shift that works on nothing else. Without git and without any service. */
import path from "node:path";
import { describe, expect, test } from "vitest";
import type { ApprovedPlan, Waiting } from "../src/approvals.ts";
import type { JobResult } from "../src/crew.ts";
import { initialState, isGroup, isPair, type Job } from "../src/job.ts";
import { createFileQueue } from "../src/queue.ts";
import { openShift, readShift } from "../src/shift-record.ts";
import { runShift, type ShiftOptions } from "../src/shift.ts";
import type { Solution } from "../src/solution.ts";
import type { StepLogEntry } from "../src/step-log.ts";
import { createSummaries } from "../src/summary.ts";
import { createTestRunner } from "../src/container-tests.ts";
import { createTestRecords } from "../src/test-record.ts";
import type { ChangeReader } from "../src/diff.ts";
import { fakeContainer, gitWithLockfile } from "./fake-container.ts";
import { fastClock } from "./fake-sonar.ts";
import { temporaryDirectory } from "./helpers.ts";
import { CONFLICT, debtJob, finished, found, packageJob, parkedWithout, ready, setUp, unfinished, update } from "./rebuild-setup.ts";

const RULE: Solution = { kind: "rule", rule: "checks stay on" };
const approvedJob = (id: string, repeats: string, solution: Solution = RULE, changes: Partial<Job> = {}): Job =>
  ({ ...packageJob(id, "2.0.0"), mayMergeAlone: false, repeats: { jobId: repeats, baseCommit: "base-2" }, approved: { key: `key-${id}`, solution }, ...changes });
const PAIR: Job = approvedJob("deps-a-r2", "deps-a", {
  kind: "together", packages: [{ name: "left-pad", from: "1.0.0", to: "2.0.0", level: "major" }, { name: "right-pad", from: "1.0.0", to: "2.0.0", level: "major" }],
}, { package: { kind: "group", packages: [update("2.0.0"), update("2.0.0", "right-pad")] } });
const planOf = (changes: Partial<ApprovedPlan>): ApprovedPlan => ({ jobs: [], holding: [], waiting: [], ...changes });

describe("the plan of a night", () => {
  const FAILED = finished(parkedWithout(packageJob("deps-a", "2.0.0"), "x", "base-1"));

  test("an approved job comes first and takes the place of the usual repeat, also on the same base commit", async () => {
    const job = approvedJob("deps-a-r2", "deps-a");
    const { start } = await setUp([FAILED]);
    const source = found({}, { jobs: [packageJob("deps-a", "2.0.0")] });
    expect((await start().plan("base-2", source)).jobs.map(({ id, approved }) => [id, approved])).toEqual([["deps-a-r2", undefined]]);
    const approvals = { plan: async () => planOf({ jobs: [job] }), remake: async () => "unknown" as const };
    expect((await start({ approvals }).plan("base-1", source)).jobs).toEqual([job]);
    expect((await start({ approvals }).plan("base-2", source)).jobs).toEqual([job]);
  });

  test("work whose approval waits gets no other job meanwhile", async () => {
    const { start } = await setUp([FAILED]);
    const approvals = { plan: async () => planOf({ holding: [packageJob("deps-a", "2.0.0")] }), remake: async () => "unknown" as const };
    const plan = await start({ approvals }).plan("base-2", found({}, { jobs: [packageJob("deps-b", "2.1.0")] }));
    expect([plan.jobs, [...plan.covered]]).toEqual([[], ["deps-b"]]);
  });

  test("trouble with the approvals is logged, and the rest of the plan goes on", async () => {
    const { start, written } = await setUp([FAILED]);
    const approvals = { plan: async () => Promise.reject(new Error("a broken file")), remake: async () => "unknown" as const };
    expect((await start({ approvals }).plan("base-2", found({}, { jobs: [packageJob("deps-a", "2.0.0")] }))).jobs).toHaveLength(1);
    expect(written).toMatchObject([{ event: "failed", detail: "the approved solutions: a broken file" }]);
  });

  test("a pair is no group of small updates: it holds both packages, is never split up, and is not repeated without the other one", async () => {
    expect([isPair(PAIR), isGroup(PAIR)]).toEqual([true, false]);
    const scouted = found({}, { jobs: [packageJob("deps-other", "3.0.0", "right-pad")] });
    const atWork = await setUp([FAILED, unfinished(PAIR)]);
    const plan = await atWork.start().plan("base-2", scouted);
    expect([plan.jobs.map(({ id }) => id), [...plan.covered]]).toEqual([["deps-a-r2"], ["deps-other"]]);

    const failed = await setUp([FAILED, finished({ ...parkedWithout(PAIR, "x", "base-1"), attempt: 2 })]);
    await failed.start().settle();
    expect(failed.splits()).toEqual([]);
    const after = await failed.start().plan("base-2", found({}, { jobs: [packageJob("deps-a", "2.0.0"), ...scouted.deps!.jobs] }));
    expect([after.jobs, [...after.covered]]).toEqual([[], []]);
  });

  test("a pull request of an approved solution that conflicts is made again as the same solution, and the old one is closed after that", async () => {
    const { package: change, approved } = PAIR;
    const { start, github, records, news } = await setUp([FAILED, finished(ready(PAIR, 5))], { 5: CONFLICT });
    const approvals = { plan: async () => planOf({}), remake: async () => ({ id: "x", title: "t", instructions: "i", mayMergeAlone: false, package: change!, approved: approved! }) };
    const { jobs } = await start({ approvals }).plan("base-2", found());
    expect(jobs).toMatchObject([{ id: "deps-a-r3", approved, replaces: { jobId: "deps-a-r2", number: 5 } }]);
    records.push(finished(ready(jobs[0]!, 6)));
    await start({ approvals }).settle();
    expect(github.pulls[5]).toMatchObject({ isOpen: false });
    expect(news().at(-1)).toMatchObject({ outcome: "replaced", newNumber: 6 });
  });

  test("a newer version of one of the two packages does not replace the open pull request of a pair", async () => {
    const { start } = await setUp([FAILED, finished(ready(PAIR, 5))]);
    const plan = await start().plan("base-2", found({}, { jobs: [packageJob("deps-new", "3.0.0", "right-pad")] }));
    expect([plan.jobs, [...plan.covered]]).toEqual([[], ["deps-new"]]);
  });
});

interface Night {
  approved?: Job[];
  rebuilt?: Job[];
  scouted?: Job[];
  confirm?: (job: Job) => Promise<Job | Waiting>;
  held?: string[];
  capAfter?: number;
  isOnly?: boolean;
  /** A person wants the shift to end once this many jobs are done. */
  stopAfter?: number;
}

async function runNight({ approved = [], rebuilt = [], scouted = [], confirm = async (job) => job, held = [], capAfter = Infinity, isOnly = false, stopAfter = Infinity }: Night) {
  const root = await temporaryDirectory();
  const clock = fastClock();
  const calls: string[] = [];
  const written: StepLogEntry[] = [];
  const call = (name: string) => async (): Promise<void> => void calls.push(name);
  const queue = createFileQueue({ file: path.join(root, "queue.json"), hasFinished: async () => false, clock });
  const options: ShiftOptions = {
    until: new Date(clock.now().getTime() + 60 * 60_000), clock, log: { write: async (entry) => void written.push(entry) }, queue, idleWaitSeconds: 600,
    scouts: {
      base: async () => ({ commit: "base", files: new Map() }),
      debt: async () => {
        calls.push("scout");
        return { jobs: scouted, skipped: [], risky: [] };
      },
      dependencies: async () => ({ jobs: [], skipped: [] }),
    },
    foreman: async (jobs) => ({ order: jobs.filter(({ id }) => !held.includes(id)), held: jobs.filter(({ id }) => held.includes(id)).map((job) => ({ job, reason: "same file" })) }),
    runJob: async (job): Promise<JobResult> => {
      calls.push(job.id);
      await clock.sleep(60_000);
      return { finished: true, state: { ...initialState(job), outcome: "parked", prNumber: 1 } };
    },
    recheck: call("recheck"),
    rebuilds: { plan: async () => ({ jobs: [...rebuilt, ...approved], covered: new Set(), neverAgain: [] }), settle: call("settle") },
    tidy: call("tidy"),
    whyCapped: () => (calls.filter((name) => name.startsWith("d")).length >= capAfter ? "the models cost too much" : undefined),
    confirmApproved: confirm,
    wantsStop: async () => calls.filter((name) => name.startsWith("de")).length >= stopAfter,
    ...(isOnly ? { onlyApproved: async (tried: ReadonlySet<string>) => approved.find(({ id }) => !tried.has(id)) } : {}),
  };
  const report = await runShift(options);
  return { report, calls, written, clock, entries: await queue.entries(), options, queue };
}

describe("the order of a night", () => {
  const smell = debtJob("debt-smell");
  const approved = { ...debtJob("debt-approved-r2"), repeats: { jobId: "debt-approved", baseCommit: "b" }, approved: { key: "k", solution: RULE } };
  const minor = packageJob("deps-minor", "1.1.0");

  test("what a person approved comes before other work of the same rank, and nobody holds it back", async () => {
    const { calls, written } = await runNight({ approved: [approved], rebuilt: [smell], scouted: [minor], held: ["debt-approved-r2"] });
    expect(calls.filter((name) => name.startsWith("de")).slice(0, 3)).toEqual(["deps-minor", "debt-approved-r2", "debt-smell"]);
    expect(written.filter(({ event }) => event === "used")).toMatchObject([{ jobId: "approvals", data: { key: "k", jobId: "debt-approved-r2" } }]);
  });

  test("the job is looked at once more right before it starts, and one that is solved by then never runs", async () => {
    const { calls, entries } = await runNight({ approved: [approved], scouted: [smell], confirm: async () => "solved" });
    expect(calls).not.toContain("debt-approved-r2");
    expect(calls).toContain("debt-smell");
    expect(entries.find(({ job }) => job.id === "debt-approved-r2")).toMatchObject({ status: "skipped" });
  });

  test("the job from the newest commit runs, and a look that fails starts nothing", async () => {
    expect((await runNight({ approved: [approved], confirm: async (job) => ({ ...job, title: "Newer" }) })).calls).toContain("debt-approved-r2");
    const broken = await runNight({ approved: [approved], confirm: async () => Promise.reject(new Error("no answer")) });
    expect(broken.calls).not.toContain("debt-approved-r2");
  });
});

test.each([false, true])("a person's wish ends the shift between two jobs, after the pull requests were checked again (only approved work: %s)", async (isOnly) => {
  const jobs = ["debt-1", "debt-2"].map((id) => ({ ...debtJob(`${id}-r2`), approved: { key: id, solution: RULE } }));
  const { report, calls, written } = await runNight({ approved: jobs, isOnly, stopAfter: 1 });
  expect(report).toMatchObject({ ran: ["debt-1-r2"], isStopped: true });
  expect(calls.filter((name) => name === "debt-2-r2")).toEqual([]);
  expect(calls.at(-1)).toBe("recheck");
  expect(written.some(({ detail }) => detail?.startsWith("a person wants the shift to end after this job"))).toBe(true);
});

describe("a shift for what was approved for now", () => {
  const jobs = ["debt-1", "debt-2", "debt-3"].map((id) => ({ ...debtJob(`${id}-r2`), approved: { key: id, solution: RULE } }));

  test("works on exactly these, one after another, looks for nothing else, and ends by itself", async () => {
    const { calls, clock, written } = await runNight({ approved: jobs, scouted: [debtJob("debt-other")], isOnly: true });
    expect(calls).toEqual(["debt-1-r2", "debt-2-r2", "debt-3-r2", "recheck"]);
    expect(clock.slept).toEqual([60_000, 60_000, 60_000]);
    expect(written.at(-1)).toMatchObject({ event: "finished", detail: "3 jobs ran, 0 merged" });
  });

  test("goes on after one that must not start, and stops at the spending cap without a wait", async () => {
    expect((await runNight({ approved: jobs, isOnly: true, confirm: async (job) => (job.id === "debt-1-r2" ? "not known" : job) })).calls).toEqual(["debt-2-r2", "debt-3-r2", "recheck"]);
    const capped = await runNight({ approved: jobs, isOnly: true, capAfter: 1 });
    expect(capped.calls).toEqual(["debt-1-r2", "recheck"]);
    expect(capped.written.some(({ event }) => event === "cap")).toBe(true);
  });

  test("goes on with the job that was at work when it was cut off", async () => {
    const { options, queue, calls } = await runNight({ isOnly: true });
    await queue.plan([jobs[0]!], []);
    await queue.claim(jobs[0]!);
    calls.length = 0;
    await runShift(options);
    expect(calls).toEqual(["debt-1-r2", "recheck"]);
  });

  test("its record is its own, so neither kind of shift goes on with the other", async () => {
    const root = await temporaryDirectory();
    const place = { stateFolder: path.join(root, "state"), runsFolder: path.join(root, "runs"), until: new Date("2026-12-24T06:00:00Z"), now: new Date("2026-12-23T18:00:00Z") };
    await openShift({ ...place, only: "approved" });
    expect(await readShift(place.stateFolder)).toMatchObject({ only: "approved", finished: false });
    expect((await openShift({ ...place, only: "approved" })).goneMs).toBe(0);
    expect((await openShift(place)).goneMs).toBeNull();
  });
});

test("more time is given to the tests of the approved job only, and never more than 30 minutes", async () => {
  const root = await temporaryDirectory();
  const fake = fakeContainer();
  const limits: number[] = [];
  const container = { ...fake.container, exec: async (call: Parameters<typeof fake.container.exec>[0]) => {
    if (call.command[0] === "check-a") {
      limits.push(call.timeLimitMs / 1_000);
    }
    return fake.container.exec(call);
  } };
  const changes = { files: async () => [{ path: "a.txt", mode: "100644", oldMode: "100644" }], forbidden: async () => undefined } as unknown as ChangeReader;
  const runner = createTestRunner({
    container, git: gitWithLockfile("lock"), targetRepo: root, projectFolder: "/work", commands: [["check-a"]], timeLimitSeconds: 600, installTimeLimitSeconds: 600,
    temporaryFolder: root, changes, records: createTestRecords(path.join(root, "tests")), log: { write: async () => {} },
  });
  for (const seconds of [undefined, 1_200, 999_999]) {
    const job: Job = { id: "job-1", title: "t", instructions: "i", ...(seconds === undefined ? {} : { approved: { key: "k", solution: { kind: "time", seconds } } }) };
    expect(await runner.run({ job, worktreePath: root, baseCommit: "b", commit: "c", checks: {} }, 1)).toEqual({ passed: true });
  }
  expect(limits).toEqual([600, 1_200, 1_800]);
});

test("the pull request says that it was made from an approved solution", async () => {
  const changes = { size: async () => ({ files: 0, added: 0, removed: 0, binaryFiles: [] }), files: async () => [] } as unknown as ChangeReader;
  const summaries = createSummaries({ changes, limits: { maxMergeFiles: 1, maxMergeLines: 1 } });
  const textFor = (job: Job) => summaries.write({ job, worktreePath: "", baseCommit: "b", commit: "c", checks: {} });
  expect(await textFor(PAIR)).toContain("A person approved a solution for this work, which had failed before.");
  expect(await textFor(debtJob("debt-1"))).not.toContain("approved a solution");
});
