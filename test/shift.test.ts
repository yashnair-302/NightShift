import path from "node:path";
import { describe, expect, test } from "vitest";
import type { JobResult } from "../src/crew.ts";
import type { DependencyScoutResult } from "../src/dependency-scout.ts";
import { initialState, type Job } from "../src/job.ts";
import { createFileQueue } from "../src/queue.ts";
import { ScanNotReady, type ScoutResult } from "../src/scout.ts";
import { SetupError } from "../src/setup-error.ts";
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
}

async function setUp({ debt = [], deps = [], results = {}, minutes = 30, jobMinutes = 5, recheckError }: Plan = {}) {
  const root = await temporaryDirectory();
  const clock = fastClock();
  const log = createFileStepLog(path.join(root, "runs"), () => clock.now());
  const finishedEarlier = new Set<string>();
  const queue = createFileQueue({ file: path.join(root, "state", "queue.json"), hasFinished: async (id) => finishedEarlier.has(id), clock });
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
  const scouts: ShiftScouts = {
    base: async () => ({ commit: `base-${merges}`, files: new Map() }),
    debt: () => answer("debt", debt, { jobs: [], skipped: [], risky: [] }),
    dependencies: () => answer("deps", deps, { jobs: [], skipped: [] }),
  };
  const lines: string[] = [];
  const run = (until = new Date(clock.now().getTime() + minutes * MINUTE)) => runShift({
    until,
    clock,
    log,
    scouts,
    foreman: async (jobs) => {
      calls.push("foreman");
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
    say: (line) => lines.push(line),
  });
  return { root, clock, queue, calls, run, lines, finishedEarlier };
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
