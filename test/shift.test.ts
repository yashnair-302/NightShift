import { mkdir } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { DamagedCheckpoint } from "../src/checkpoint-store.ts";
import type { JobResult } from "../src/crew.ts";
import type { DependencyScoutResult } from "../src/dependency-scout.ts";
import { createFlakyChecks, type FlakyChecks } from "../src/flaky-check.ts";
import { initialState, type Job, type JobState } from "../src/job.ts";
import { createFileQueue } from "../src/queue.ts";
import type { Rebuilds } from "../src/rebuild.ts";
import { ScanNotReady, type ScoutResult } from "../src/scout.ts";
import { SetupError } from "../src/setup-error.ts";
import { CapReached, ShiftOver } from "../src/shift-over.ts";
import { parseUntil, runShift, type ShiftScouts } from "../src/shift.ts";
import { createFileStepLog } from "../src/step-log.ts";
import { fastClock } from "./fake-sonar.ts";
import { readStepLog, temporaryDirectory } from "./helpers.ts";

const MINUTE = 60_000;
const job = (id: string, changes: Partial<Job> = {}): Job => ({ id, title: id, instructions: "Fix it.", ...changes });
const finished = (one: Job, outcome: "merged" | "parked" = "parked"): JobResult =>
  ({ finished: true, state: { ...initialState(one), outcome, prUrl: `url-${one.id}` } });

interface Plan {
  /** What each scan of each scout gives; the last entry stays. A ScanNotReady or Error is thrown. */
  debt?: (ScoutResult | Error)[];
  deps?: (DependencyScoutResult | Error)[];
  results?: Record<string, (JobResult | Error)[]>;
  minutes?: number;
  /** How long each job takes. */
  jobMinutes?: number;
  recheckError?: Error;
  /** The spending cap is reached after this many jobs. */
  capAfter?: number;
  /** How long nothing ran before a restart. */
  goneMs?: number;
  rebuilds?: Rebuilds;
  tidy?: () => Promise<void>;
  foremanError?: Error;
  /** A person pushes to the base branch after this many jobs. */
  pushAfter?: number;
  /** The look between two jobs fails. */
  peekError?: Error;
  hasFinished?: (jobId: string) => Promise<boolean>;
  /** Switches flaky test checks on: how often, how long each may take and takes, and what goes wrong. */
  flaky?: { everyMinutes: number; longestMinutes: number; minutes: number; error?: Error };
}

async function setUp({ debt = [], deps = [], results = {}, minutes = 30, jobMinutes = 5, recheckError, capAfter = Infinity, goneMs, rebuilds, tidy, flaky, foremanError, pushAfter = Infinity, peekError, hasFinished }: Plan = {}) {
  const root = await temporaryDirectory();
  const clock = fastClock();
  const log = createFileStepLog(path.join(root, "runs"), () => clock.now());
  const finishedEarlier = new Set<string>();
  const queue = createFileQueue({ file: path.join(root, "state", "queue.json"), hasFinished: hasFinished ?? (async (id) => finishedEarlier.has(id)), clock });
  const calls: string[] = [];
  let merges = 0;
  const next = <T>(list: T[], fallback: T): T => (list.length > 1 ? list.shift()! : list[0] ?? fallback);
  const answer = async <T>(name: string, list: (T | Error)[], fallback: T): Promise<T> => {
    calls.push(name);
    const value = next(list, fallback);
    if (value instanceof Error) {
      throw value;
    }
    return value;
  };
  const jobsRun = () => calls.filter((call) => call.startsWith("job")).length;
  const baseNow = () => `base-${merges + Number(jobsRun() >= pushAfter)}`;
  const scouts: ShiftScouts = {
    base: async () => ({ commit: baseNow(), files: new Map() }),
    async peekBase() {
      if (peekError !== undefined) {
        throw peekError;
      }
      return baseNow();
    },
    debt: () => answer("debt", debt, { jobs: [], skipped: [], risky: [] }),
    dependencies: () => answer("deps", deps, { jobs: [], skipped: [] }),
  };
  const checksUntil = (until: Date): FlakyChecks | undefined => flaky && createFlakyChecks({
    file: path.join(root, "state", "flaky-tests.json"), everySeconds: flaky.everyMinutes * 60, until, clock, log, fetchBase: async () => `base-${merges}`,
    tests: {
      longestMs: flaky.longestMinutes * MINUTE,
      async run() {
        calls.push("check");
        await clock.sleep(flaky.minutes * MINUTE);
        if (flaky.error !== undefined) {
          throw flaky.error;
        }
        return [{ command: ["check-a"], passed: true, failure: null }];
      },
    },
  });
  const lines: string[] = [];
  const counted: string[] = [];
  const run = (until = new Date(clock.now().getTime() + minutes * MINUTE)) => runShift({
    until,
    clock,
    log,
    scouts,
    foreman: async (jobs) => {
      calls.push("foreman");
      if (foremanError !== undefined) {
        throw foremanError;
      }
      return { order: jobs, held: [] };
    },
    queue,
    runJob: async (one) => {
      calls.push(`job ${one.id}`);
      await clock.sleep(jobMinutes * MINUTE);
      const result = next(results[one.id] ?? [], finished(one));
      if (result instanceof Error) {
        throw result;
      }
      merges += Number(result.finished && result.state.outcome === "merged");
      return result;
    },
    recheck: async () => {
      calls.push("recheck");
      if (recheckError !== undefined) {
        throw recheckError;
      }
    },
    idleWaitSeconds: 600,
    whyCapped: () => (jobsRun() < capAfter ? undefined : "the cap is reached"),
    countDebt: async (at) => void counted.push(at),
    ...(goneMs === undefined ? {} : { goneMs }),
    ...(rebuilds === undefined ? {} : { rebuilds }),
    ...(tidy === undefined ? {} : { tidy }),
    ...(flaky === undefined ? {} : { flaky: checksUntil(until)! }),
    say: (line) => lines.push(line),
  });
  return { root, clock, queue, calls, run, lines, finishedEarlier, counted };
}

const debtResult = (...jobs: Job[]): ScoutResult => ({ jobs, skipped: [], risky: [] });

test("--until takes a clock time or a date and time in the future", () => {
  const now = new Date(2026, 11, 22, 22, 0);
  expect(parseUntil("06:00", now)).toEqual(new Date(2026, 11, 23, 6, 0));
  expect(parseUntil("23:30", now)).toEqual(new Date(2026, 11, 22, 23, 30));
  expect(parseUntil("2026-12-23T06:00", now)).toEqual(new Date(2026, 11, 23, 6, 0));
  for (const text of ["6am", "24:00", "tomorrow", "2026-12-23"]) {
    expect(() => parseUntil(text, now)).toThrow("needs a time such as 06:00");
  }
  expect(() => parseUntil("2026-12-22T21:00", now)).toThrow("already over");
});

test("both scouts, the foreman and the jobs run in order; a merge brings a new scan, and the end brings the recheck", async () => {
  const { run, calls, queue, root, lines } = await setUp({
    debt: [debtResult(job("debt-a"))],
    deps: [{ jobs: [job("deps-b")], skipped: [] }],
    results: { "debt-a": [finished(job("debt-a"), "merged")] },
    minutes: 15,
  });
  expect(await run()).toEqual({ ran: ["debt-a", "deps-b"], merged: ["debt-a"] });
  expect(calls.slice(0, 7)).toEqual(["debt", "deps", "foreman", "job debt-a", "debt", "deps", "foreman"]);
  expect(calls.slice(7, 8)).toEqual(["job deps-b"]);
  expect(calls.at(-1)).toBe("recheck");
  expect((await queue.entries()).map(({ job: { id }, status, reason }) => [id, status, reason])).toEqual([
    ["debt-a", "finished", "merged url-debt-a"], ["deps-b", "finished", "parked url-deps-b"],
  ]);
  const log = await readStepLog(root);
  expect(log.every(({ time }) => time.startsWith("2026-12-21T18:"))).toBe(true);
  expect(log.at(-1)).toMatchObject({ jobId: "shift", step: "shift", event: "finished", detail: "2 jobs ran, 1 merged" });
  expect(lines.some((line) => /^2026-12-21T18:\d\d:00\.000Z queue finished: 1 queued/.test(line))).toBe(true);
});

test("an empty queue makes it wait a few minutes, then look again", async () => {
  const { run, calls, clock, root } = await setUp({ debt: [debtResult(), debtResult(job("debt-late"))], minutes: 25 });
  expect(await run()).toMatchObject({ ran: ["debt-late"] });
  expect(calls.slice(0, 7)).toEqual(["debt", "deps", "foreman", "debt", "deps", "foreman", "job debt-late"]);
  expect(clock.slept.slice(0, 10).reduce((sum, ms) => sum + ms, 0)).toBe(10 * MINUTE);
  expect((await readStepLog(root)).find(({ event }) => event === "waiting")).toMatchObject({ detail: expect.stringContaining("nothing to do") });
});

test("a scan that is not ready makes the debt scout try again later instead of stopping", async () => {
  const notReady = new ScanNotReady("SonarQube last analysed an older commit");
  const { run, calls, root } = await setUp({
    debt: [notReady, notReady, debtResult(job("debt-a"))],
    deps: [{ jobs: [job("deps-b")], skipped: [] }],
    minutes: 30,
  });
  expect(await run()).toMatchObject({ ran: ["deps-b", "debt-a"] });
  expect(calls.slice(0, 8)).toEqual(["debt", "deps", "foreman", "job deps-b", "debt", "deps", "foreman", "debt"]);
  const failures = (await readStepLog(root)).filter(({ event }) => event === "failed");
  expect(failures[0]).toMatchObject({ detail: expect.stringContaining("the debt scout: SonarQube last analysed") });
});

test("no new job starts after the end time, but the running one may finish", async () => {
  const { run, calls } = await setUp({ debt: [debtResult(job("debt-a"), job("debt-b"))], minutes: 3, jobMinutes: 10 });
  expect(await run()).toMatchObject({ ran: ["debt-a"] });
  expect(calls).toEqual(["debt", "deps", "foreman", "job debt-a", "recheck"]);
});

test("a crash while a job runs: the next shift continues that job first, before any scan", async () => {
  const { run, calls, queue } = await setUp({ debt: [debtResult(job("debt-b"))], minutes: 8 });
  await queue.plan([job("debt-a"), job("debt-b")], []);
  await queue.claim(job("debt-a"));
  await run();
  expect(calls.slice(0, 5)).toEqual(["job debt-a", "debt", "deps", "foreman", "job debt-b"]);
  expect(calls.filter((call) => call === "job debt-a")).toHaveLength(1);
});

test("a job id that finished in an earlier night is not queued again", async () => {
  const { run, calls, finishedEarlier } = await setUp({ debt: [debtResult(job("debt-old"))], minutes: 5 });
  finishedEarlier.add("debt-old");
  await run();
  expect(calls.filter((call) => call.startsWith("job"))).toEqual([]);
});

test("a job that stops with an error is skipped, and waits until the shift has waited once", async () => {
  const stopped: JobResult = { finished: false, jobId: "debt-a", error: "Gave up after 5 tries", stopsCrew: false };
  const { run, calls, queue } = await setUp({
    debt: [debtResult(job("debt-a"))],
    results: { "debt-a": [stopped, new Error("checkpoint unreadable"), finished(job("debt-a"))] },
    minutes: 40,
  });
  expect((await run()).ran).toEqual(["debt-a", "debt-a", "debt-a"]);
  const jobs = calls.map((call, index) => [call, index] as const).filter(([call]) => call === "job debt-a").map(([, index]) => index);
  // Between two tries there are two scans, the second after the wait.
  expect(jobs[1]! - jobs[0]!).toBeGreaterThan(4);
  expect((await queue.entries())[0]).toMatchObject({ status: "finished" });
});

describe("a setup problem stops the shift", () => {
  test("from a job", async () => {
    const { run, calls } = await setUp({
      debt: [debtResult(job("debt-a"))],
      results: { "debt-a": [{ finished: false, jobId: "debt-a", error: "Tirion is not signed in", stopsCrew: true }] },
    });
    await expect(run()).rejects.toThrow("needs you: Tirion is not signed in");
    expect(calls).not.toContain("recheck");
  });

  test("from a scout, or thrown by a job", async () => {
    await expect((await setUp({ deps: [new SetupError("Docker does not answer")] })).run()).rejects.toThrow("Docker does not answer");
    const thrown = await setUp({ debt: [debtResult(job("debt-a"))], results: { "debt-a": [new SetupError("gone")] } });
    await expect(thrown.run()).rejects.toThrow("gone");
  });
});

test("a scout that fails keeps its last list for the same base, and a failed recheck does not stop the end", async () => {
  const stopped: JobResult = { finished: false, jobId: "deps-a", error: "no network", stopsCrew: false };
  const { run, calls, root } = await setUp({
    deps: [{ jobs: [job("deps-a")], skipped: [] }, new Error("npm outdated gave no answer")],
    results: { "deps-a": [stopped] },
    minutes: 5,
    jobMinutes: 1,
    recheckError: new Error("GitHub does not answer"),
  });
  await run();
  expect(calls.filter((call) => call.startsWith("job"))).toEqual(["job deps-a"]);
  const details = (await readStepLog(root)).flatMap(({ detail }) => detail ?? []);
  expect(details).toContain("the dependency scout: npm outdated gave no answer");
  // The old list still counts, so the job that stopped is held back instead of forgotten.
  expect(details).toContain("0 queued, 1 held back, 0 finished before");
  expect(details).toContain("the pull request recheck: GitHub does not answer");
  expect(details.at(-1)).toBe("1 jobs ran, 0 merged");
});

test("at the cap no new job and no scan starts, but the shift stays up until its end time and rechecks", async () => {
  const { run, calls, clock, root, queue, counted } = await setUp({ debt: [debtResult(job("debt-a"), job("debt-b"))], minutes: 60, capAfter: 1 });
  const end = new Date(clock.now().getTime() + 60 * MINUTE);
  expect(await run()).toMatchObject({ ran: ["debt-a"] });
  expect(calls).toEqual(["debt", "deps", "foreman", "job debt-a", "recheck"]);
  expect(clock.now()).toEqual(end);
  expect(counted).toEqual(["start", "end"]);
  expect((await queue.entries()).find(({ job: { id } }) => id === "debt-b")).toMatchObject({ status: "queued" });
  const caps = (await readStepLog(root)).filter(({ event }) => event === "cap");
  expect(caps).toMatchObject([{ detail: expect.stringContaining("no new job starts"), data: { until: end.toISOString() } }]);
});

test("a cap that was reached before a restart lets only the running job finish", async () => {
  const { run, calls, queue, root } = await setUp({ capAfter: 0, goneMs: 7 * MINUTE });
  await queue.plan([job("debt-a"), job("debt-b")], []);
  await queue.claim(job("debt-a"));
  await run();
  expect(calls).toEqual(["job debt-a", "recheck"]);
  expect((await readStepLog(root))[0]).toMatchObject({ event: "restarted", detail: expect.stringContaining("7 minutes"), data: { goneMs: 7 * MINUTE } });
});

test.each([
  [0, "0 seconds"], [1_000, "1 second"], [22_000, "22 seconds"], [2 * MINUTE - 1_000, "119 seconds"], [2 * MINUTE, "2 minutes"], [20 * MINUTE, "20 minutes"],
])("a restart after %i ms is logged as %s", async (goneMs, words) => {
  const { run, root } = await setUp({ minutes: 1, goneMs });
  await run();
  expect((await readStepLog(root))[0]).toMatchObject({
    event: "restarted", detail: `the shift was started again, ${words} after its last sign of life`, data: { goneMs },
  });
});

test("a scout that meets the cap or the end time ends the scan, not the shift", async () => {
  const { run, calls, root } = await setUp({ debt: [new CapReached("the cap is reached")], minutes: 15, capAfter: 0 });
  await run();
  expect(calls).toEqual(["recheck"]);
  const over = await setUp({ debt: [new ShiftOver("the shift ended during a pause")], minutes: 1 });
  over.clock.sleep = async () => void over.clock.slept.push(MINUTE);
  await over.run();
  expect(over.calls.at(-1)).toBe("recheck");
  expect((await readStepLog(over.root)).find(({ event }) => event === "unfinished")).toMatchObject({ detail: expect.stringContaining("looking for work") });
  expect((await readStepLog(root)).some(({ event }) => event === "failed")).toBe(false);
});

describe("flaky test checks", () => {
  const flaky = { everyMinutes: 15, longestMinutes: 10, minutes: 4 };

  test("run only while there is nothing to do, count towards the wait, and none starts that could outlast the shift", async () => {
    const { run, calls, root, clock } = await setUp({ debt: [debtResult(job("debt-a"))], minutes: 60, flaky });
    const start = clock.now().getTime();
    await run();
    expect(calls.slice(0, 7)).toEqual(["debt", "deps", "foreman", "job debt-a", "debt", "deps", "foreman"]);
    expect(calls[7]).toBe("check");
    const log = (await readStepLog(root)).map((entry) => ({ ...entry, minute: (Date.parse(entry.time) - start) / MINUTE }));
    // A look for work comes every 10 minutes from minute 5 on, and a check is due 15 minutes after the last one.
    expect(log.filter(({ step, event }) => step === "flaky-tests" && event === "started").map(({ minute }) => minute)).toEqual([5, 25, 45]);
    expect(log.find(({ event }) => event === "waiting")).toMatchObject({ minute: 9, detail: expect.stringContaining("18:15:00") });
    expect(clock.now().getTime()).toBe(start + 60 * MINUTE);
  });

  test("go on after the cap until too little time is left", async () => {
    const { run, calls, clock } = await setUp({ capAfter: 0, minutes: 40, flaky });
    const end = clock.now().getTime() + 40 * MINUTE;
    await run();
    expect(calls).toEqual(["check", "check", "check", "recheck"]);
    expect(clock.now().getTime()).toBe(end);
  });

  test("do not run while SonarQube has not scanned the base commit, and the log says so", async () => {
    const { run, calls, root } = await setUp({ debt: [new ScanNotReady("an older commit")], minutes: 60, flaky });
    await run();
    expect(calls).not.toContain("check");
    expect((await readStepLog(root)).filter(({ step, data }) => step === "flaky-tests" && data !== undefined)).toMatchObject([{ detail: expect.stringContaining("SonarQube had not scanned") }]);
  });

  test("a container that is gone stops the shift, as in a job, and one that was restarted does not", async () => {
    const gone = await setUp({ flaky: { ...flaky, error: new SetupError("The container is not running") } });
    await expect(gone.run()).rejects.toThrow("The container is not running");
    const restarted = await setUp({ minutes: 20, flaky: { ...flaky, error: new Error("The container was restarted") } });
    await restarted.run();
    expect(restarted.calls.at(-1)).toBe("recheck");
    expect((await readStepLog(restarted.root)).filter(({ event }) => event === "failed")).toMatchObject([{ step: "flaky-tests", detail: expect.stringContaining("gave no result") }]);
  });
});

describe("rebuilds", () => {
  const second = job("debt-a-r2", { replaces: { jobId: "debt-a", number: 1, url: "url", baseCommit: "base-0" } });
  const rebuildsWith = (settle: () => Promise<void>): Rebuilds => ({ plan: async () => ({ jobs: [second], covered: new Set(["debt-new"]), neverAgain: [] }), settle });

  test("are queued instead of the scouts' own job, and the old pull request is settled before the job counts as finished", async () => {
    const statuses: (string | undefined)[] = [];
    const night = await setUp({
      debt: [debtResult(job("debt-new"), job("debt-b"))], minutes: 12,
      rebuilds: rebuildsWith(async () => void statuses.push((await night.queue.entries()).find(({ job: { id } }) => id === second.id)?.status)),
    });
    expect((await night.run()).ran).toEqual(["debt-a-r2", "debt-b"]);
    expect(statuses).toEqual([undefined, "queued", "finished"]);
  });

  test("an end time during the closing is no failure, and a setup problem stops the shift", async () => {
    const over = await setUp({ minutes: 5, rebuilds: rebuildsWith(async () => Promise.reject(new ShiftOver("the shift ended"))) });
    await over.run();
    expect(over.calls.at(-1)).toBe("recheck");
    const signedOut = await setUp({ rebuilds: rebuildsWith(async () => Promise.reject(new SetupError("not signed in"))) });
    await expect(signedOut.run()).rejects.toThrow("not signed in");
  });
});

describe("a group of updates", () => {
  const group = job("deps-group-1", {
    package: { kind: "group", packages: [{ kind: "update", name: "a", from: "1.0.0", to: "1.1.0", range: "^1.0.0", level: "minor", vulnerability: null, releasedAt: null }] },
  });
  const ended = (changes: Partial<JobState>): JobResult => ({ finished: true, state: { ...initialState(group), outcome: "parked", ...changes } });

  test.each<[string, Partial<JobState>, boolean]>([
    ["without a pull request", {}, true],
    ["with a rejected one", { attempt: 2, prNumber: 1 }, true],
    ["with a good one", { isFinal: true, prNumber: 1 }, false],
  ])("that ended %s is settled, and planned again only if its packages may be free: %j", async (_name, state, plansAgain) => {
    let settled = 0;
    const rebuilds: Rebuilds = { plan: async () => ({ jobs: [group], covered: new Set(), neverAgain: [] }), settle: async () => void (settled += 1) };
    const { run, calls } = await setUp({ deps: [{ jobs: [job("deps-z")], skipped: [] }], results: { [group.id]: [ended(state)] }, minutes: 12, rebuilds });
    await run();
    expect(settled).toBe(3);
    expect(calls.slice(0, 5)).toEqual(["debt", "deps", "foreman", "job deps-group-1", plansAgain ? "debt" : "job deps-z"]);
  });
});

describe("old worktrees", () => {
  test("are removed once at the start, before any scan, and a failure does not stop the shift", async () => {
    const seen: number[] = [];
    const night = await setUp({
      debt: [debtResult(job("debt-a"))], minutes: 5,
      tidy: async () => {
        seen.push(night.calls.length);
        throw new Error("EBUSY");
      },
    });
    expect((await night.run()).ran).toEqual(["debt-a"]);
    expect(seen).toEqual([0]);
    expect((await readStepLog(night.root)).find(({ event }) => event === "failed")).toMatchObject({ detail: "removing old worktrees: EBUSY" });
    const signedOut = await setUp({ tidy: async () => Promise.reject(new SetupError("not signed in")) });
    await expect(signedOut.run()).rejects.toThrow("not signed in");
  });
});

describe("a new commit on the base branch", () => {
  const three = [debtResult(job("debt-a"), job("debt-b"), job("debt-c"))];

  test("is noticed between two jobs, and the shift plans again", async () => {
    const { run, calls, root } = await setUp({ debt: three, minutes: 14, pushAfter: 1 });
    await run();
    expect(calls.slice(0, 8)).toEqual(["debt", "deps", "foreman", "job debt-a", "debt", "deps", "foreman", "job debt-b"]);
    expect(calls.slice(8, 9)).toEqual(["job debt-c"]);
    expect((await readStepLog(root)).filter(({ detail }) => detail?.includes("has a new commit"))).toHaveLength(1);
  });

  test("changes nothing while the look fails or finds the same commit", async () => {
    for (const plan of [{ pushAfter: 1, peekError: new SetupError("not signed in") }, {}]) {
      const { run, calls } = await setUp({ debt: three, minutes: 14, ...plan });
      await run();
      expect(calls.slice(0, 6)).toEqual(["debt", "deps", "foreman", "job debt-a", "job debt-b", "job debt-c"]);
    }
  });
});

describe("trouble with one piece of work does not stop the shift", () => {
  const failuresIn = async (root: string) => (await readStepLog(root)).filter(({ event }) => event === "failed").map(({ detail }) => detail);

  test("a damaged checkpoint of the running job: it is held back and never started again, and the others run", async () => {
    const damaged = new DamagedCheckpoint("its saved state cannot be read");
    const night = await setUp({
      debt: [debtResult(job("debt-a"), job("debt-b"))], results: { "debt-a": [damaged] }, minutes: 25,
      hasFinished: async (id) => (id === "debt-a" ? Promise.reject(damaged) : false),
    });
    await night.queue.claim(job("debt-a"));
    expect((await night.run()).ran).toContain("debt-b");
    expect(night.calls.filter((call) => call === "job debt-a")).toHaveLength(1);
    expect((await night.queue.entries()).find(({ job: { id } }) => id === "debt-a")).toMatchObject({ status: "skipped", reason: "its saved state cannot be read" });
    expect(night.calls.at(-1)).toBe("recheck");
  });

  test("an unexpected error in closing the rebuilds or in the foreman's step", async () => {
    const rebuilds: Rebuilds = { plan: async () => ({ jobs: [], covered: new Set(), neverAgain: [] }), settle: async () => Promise.reject(new Error("strange answer")) };
    const { run, root } = await setUp({ debt: [debtResult(job("debt-a"))], minutes: 4, rebuilds, foremanError: new Error("no idea") });
    expect((await run()).ran).toEqual(["debt-a"]);
    expect(await failuresIn(root)).toEqual([
      "closing the replaced pull requests: strange answer", "the foreman, so the plain order is used: no idea", "closing the replaced pull requests: strange answer",
    ]);
  });

  test("an unexpected error in planning the rebuilds: the queue stays, and nothing new is added without knowing what is done", async () => {
    const rebuilds: Rebuilds = { plan: async () => Promise.reject(new Error("strange answer")), settle: async () => {} };
    const { run, root, queue, calls } = await setUp({ debt: [debtResult(job("debt-new"))], minutes: 12, rebuilds });
    await queue.plan([job("debt-old")], []);
    expect((await run()).ran).toEqual(["debt-old"]);
    expect(calls).not.toContain("foreman");
    expect((await failuresIn(root))[0]).toBe("planning the rebuilds, so the queue stays as it is: strange answer");
  });

  test("but a setup problem in planning or in the foreman's step does", async () => {
    const rebuilds: Rebuilds = { plan: async () => Promise.reject(new SetupError("signed out")), settle: async () => {} };
    await expect((await setUp({ rebuilds })).run()).rejects.toThrow("signed out");
    await expect((await setUp({ foremanError: new SetupError("no model") })).run()).rejects.toThrow("no model");
  });

  test("a file of the flaky test checks that cannot be read, also after the cap", async () => {
    const flaky = { everyMinutes: 15, longestMinutes: 10, minutes: 4 };
    for (const capAfter of [0, Infinity]) {
      const night = await setUp({ minutes: 40, flaky, capAfter });
      await mkdir(path.join(night.root, "state", "flaky-tests.json"), { recursive: true });
      await night.run();
      expect(night.calls.at(-1)).toBe("recheck");
      const failures = await failuresIn(night.root);
      expect(failures.length).toBeGreaterThan(1);
      expect(failures.length).toBeLessThan(20);
    }
  });
});

test("a job that the end time stops during a pause stays the running one and is not failed", async () => {
  const over: JobResult = { finished: false, jobId: "debt-a", error: "the shift ended during a pause", stopsCrew: false, shiftOver: true };
  const { run, calls, queue, root } = await setUp({ results: { "debt-a": [over] }, minutes: 5 });
  // The first step of a job claims it.
  await queue.claim(job("debt-a"));
  expect(await run()).toEqual({ ran: [], merged: [] });
  expect(calls.at(-1)).toBe("recheck");
  expect((await queue.entries())[0]).toMatchObject({ status: "running" });
  const events = (await readStepLog(root)).map(({ event }) => event);
  expect(events).toContain("unfinished");
  expect(events).not.toContain("failed");
});
