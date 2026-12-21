import { describe, expect, test } from "vitest";
import { runJob, startCrew } from "../src/crew.ts";
import type { FixRequest, FixResult, Ports, Verdict } from "../src/ports.ts";
import { SetupError } from "../src/setup-error.ts";
import { createStubPorts } from "../src/stub-ports.ts";
import { crewOptions, readStepLog, temporaryDirectory } from "./helpers.ts";
import { recordingPorts } from "./recording-ports.ts";

const job = { id: "job-1", title: "Fix one thing", instructions: "Fix it." };
const ALL_CALLS = ["claim", "worktree", "fix", "tests", "skeptic", "push", "babysit", "merge"];

/** Answers with each verdict in turn, then passes. */
function verdicts(...answers: Verdict[]): () => Promise<Verdict> {
  return async () => answers.shift() ?? { passed: true };
}

const rejected = (reason: string): Verdict => ({ passed: false, reason });

async function setUp(overrides: Partial<Ports> = {}) {
  const root = await temporaryDirectory();
  const calls: string[] = [];
  const fixes: FixRequest[] = [];
  const fixer = overrides.fixer ?? createStubPorts().fixer;
  const ports = recordingPorts((call) => calls.push(call), {
    ...overrides,
    fixer: {
      fix(request) {
        fixes.push(request);
        return fixer.fix(request);
      },
    },
  });
  return { root, calls, fixes, options: crewOptions(root, ports) };
}

describe("a job", () => {
  test("merges when every check passes, and logs every step", async () => {
    const { root, calls, options } = await setUp();

    expect(await runJob(job, options)).toMatchObject({
      finished: true,
      state: { job, outcome: "merged", attempt: 1, prNumber: 1, commit: "stub-fix-1" },
    });
    expect(calls).toEqual(ALL_CALLS);
    const log = await readStepLog(root);
    expect(log.map(({ step, event }) => `${step} ${event}`)).toEqual(
      [...ALL_CALLS, "log"].flatMap((step) => [`${step} started`, `${step} finished`]),
    );
    expect(log.at(-1)).toMatchObject({ jobId: "job-1", attempt: 1, detail: "merged" });
  });

  test("keeps the mark that a person must merge it", async () => {
    const { options } = await setUp();
    const marked = { ...job, mayMergeAlone: false };
    expect(await runJob(marked, options)).toMatchObject({ state: { job: marked } });
    expect((await options.checkpoints.load(job.id))!.job).toEqual(marked);
  });

  test("retries once from main, with the reason, when tests reject the first fix", async () => {
    const { calls, fixes, options } = await setUp({ tests: { run: verdicts(rejected("2 tests failed")) } });

    expect(await runJob(job, options)).toMatchObject({ state: { outcome: "merged", attempt: 2 } });
    expect(calls).toEqual(["claim", "worktree", "fix", "tests", ...ALL_CALLS.slice(2)]);
    expect(fixes).toMatchObject([
      { attempt: 1, resetTo: "stub-base", feedback: null },
      { attempt: 2, resetTo: "stub-base", feedback: "2 tests failed" },
    ]);
  });

  test("retries from the pushed commit when the PR checks fail", async () => {
    const pullRequests = { ...createStubPorts().pullRequests, waitForChecks: verdicts(rejected("gate failed")) };
    const { fixes, options } = await setUp({ pullRequests });

    expect(await runJob(job, options)).toMatchObject({ state: { outcome: "merged", attempt: 2 } });
    expect(fixes[1]).toMatchObject({ attempt: 2, resetTo: "stub-fix-1", feedback: "gate failed" });
  });

  test("is parked after a second rejection, whichever check made it", async () => {
    const { root, calls, options } = await setUp({
      tests: { run: verdicts(rejected("a test failed")) },
      skeptic: { review: verdicts(rejected("adds NOSONAR")) },
    });

    expect(await runJob(job, options)).toMatchObject({
      finished: true,
      state: { outcome: "parked", attempt: 2, feedback: "adds NOSONAR" },
    });
    expect(calls).toEqual(["claim", "worktree", "fix", "tests", "fix", "tests", "skeptic"]);
    const details = (await readStepLog(root)).flatMap(({ detail }) => detail ?? []);
    expect(details).toEqual(["rejected: a test failed", "rejected: adds NOSONAR", "parked"]);
  });

  test("is parked, without running tests, when both fixes are rejected", async () => {
    const reject = async (): Promise<FixResult> => ({ status: "rejected", reason: "no files were changed" });
    const { root, calls, fixes, options } = await setUp({ fixer: { fix: reject } });

    expect(await runJob(job, options)).toMatchObject({ state: { outcome: "parked", attempt: 2 } });
    expect(calls).toEqual(["claim", "worktree", "fix", "fix"]);
    expect(fixes[1]).toMatchObject({ attempt: 2, resetTo: "stub-base", feedback: "no files were changed" });
    expect((await readStepLog(root)).flatMap(({ detail }) => detail ?? [])).toEqual([
      "rejected: no files were changed", "rejected: no files were changed", "parked",
    ]);
  });

  test("does nothing when it already finished", async () => {
    const { calls, options } = await setUp();
    const first = await runJob(job, options);
    calls.length = 0;

    expect(await runJob(job, options)).toEqual(first);
    expect(calls).toEqual([]);
  });
});

describe("starting the crew", () => {
  test("resumes a job at the step that threw, before running new jobs", async () => {
    let broken = true;
    const { root, calls, options } = await setUp({
      tests: {
        async run() {
          if (broken) {
            throw new Error("container is down");
          }
          return { passed: true };
        },
      },
    });
    expect(await startCrew([job], options)).toMatchObject([
      { finished: false, jobId: "job-1", error: expect.stringContaining("container is down") },
    ]);
    expect((await readStepLog(root)).at(-1)).toMatchObject({ step: "tests", event: "failed" });
    broken = false;
    calls.length = 0;

    const results = await startCrew([{ ...job, id: "job-0" }, job], options);
    expect(results).toMatchObject([{ state: { job } }, { state: { job: { id: "job-0" } } }]);
    expect(calls).toEqual([...ALL_CALLS.slice(3), ...ALL_CALLS]);
  });

  test("stops at a setup problem and leaves the job to be resumed", async () => {
    let ready = false;
    const fix = async (): Promise<FixResult> => {
      if (!ready) {
        throw new SetupError("Tirion is not signed in");
      }
      return { status: "committed", commit: "fixed" };
    };
    const { calls, options } = await setUp({ fixer: { fix } });

    expect(await startCrew([job, { ...job, id: "job-2" }], options)).toEqual([
      { finished: false, jobId: "job-1", error: "Tirion is not signed in", stopsCrew: true },
    ]);
    expect(calls).toEqual(["claim", "worktree", "fix"]);
    ready = true;
    expect(await startCrew([], options)).toMatchObject([{ state: { outcome: "merged", attempt: 1 } }]);
  });

  test("runs a job that was saved but had not finished any step", async () => {
    const { calls, options } = await setUp();
    await options.checkpoints.save({ version: 1, job, checkpoint: null });

    expect(await startCrew([], options)).toMatchObject([{ finished: true }]);
    expect(calls).toEqual(ALL_CALLS);
    expect(await startCrew([], options)).toEqual([]);
  });
});
