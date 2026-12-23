import { DamagedCheckpoint } from "./checkpoint-store.ts";
import { sleepUntil, type Clock } from "./clock.ts";
import type { JobResult } from "./crew.ts";
import type { Waiting } from "./approvals.ts";
import type { DependencyScoutResult } from "./dependency-scout.ts";
import type { FlakyChecks } from "./flaky-check.ts";
import { groupOf, plainOrder, type ForemanResult } from "./foreman.ts";
import { isRejectedTwice } from "./groups.ts";
import type { RestartedBy, StopCause } from "./restart.ts";
import { isGroup, type Job, type JobState } from "./job.ts";
import { describeGone } from "./log-story.ts";
import type { Queue, QueueEntry } from "./queue.ts";
import type { RebuildPlan, Rebuilds } from "./rebuild.ts";
import { ScanNotReady, type Base, type ScoutResult } from "./scout.ts";
import { SetupError } from "./setup-error.ts";
import { endsWork } from "./shift-over.ts";
import type { StepLog, StepLogEntry } from "./step-log.ts";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const CLOCK_TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * "HH:MM" is the next time the clock shows it, in local time; anything else must be a full date and time, such as
 * "2026-12-23T06:00". The end must be in the future.
 */
export function parseUntil(text: string, now: Date): Date {
  const clock = CLOCK_TIME.exec(text);
  let until: Date;
  if (clock === null) {
    until = new Date(text.includes("T") ? text : Number.NaN);
  } else {
    until = new Date(now);
    until.setHours(Number(clock[1]), Number(clock[2]), 0, 0);
    if (until <= now) {
      until = new Date(until.getTime() + DAY_MS);
    }
  }
  if (Number.isNaN(until.getTime())) {
    throw new SetupError(`"--until" needs a time such as 06:00, or a date and time such as 2026-12-23T06:00, not ${JSON.stringify(text)}.`);
  }
  if (until <= now) {
    throw new SetupError(`"--until" ${text} is already over.`);
  }
  return until;
}

export interface ShiftScouts {
  /** Fetches the latest base branch. */
  base(): Promise<Base>;
  /** Throws ScanNotReady while SonarQube has not scanned the base commit. */
  debt(base: Base): Promise<ScoutResult>;
  dependencies(base: Base): Promise<DependencyScoutResult>;
  /** One cheap look at the base branch's latest commit on GitHub. */
  peekBase?(): Promise<string | undefined>;
}

export interface ShiftOptions {
  until: Date;
  clock: Clock;
  log: StepLog;
  scouts: ShiftScouts;
  foreman: (jobs: Job[]) => Promise<ForemanResult>;
  queue: Queue;
  runJob: (job: Job) => Promise<JobResult>;
  /** The pull request recheck at the end of the shift. */
  recheck: () => Promise<void>;
  /** Has conflicting and outdated pull requests made again, and forms and splits up groups of updates. */
  rebuilds?: Rebuilds;
  /** Removes the worktrees of jobs whose pull request was merged or closed. */
  tidy?: () => Promise<void>;
  /** Runs the tests of the base commit again while there is nothing else to do. */
  flaky?: FlakyChecks;
  idleWaitSeconds: number;
  /** Says that the spending cap is reached, or undefined while it is not. */
  whyCapped?: () => string | undefined;
  /** Logs how much debt there is. It must not throw. */
  countDebt?: (at: "start" | "end") => Promise<void>;
  /** How long nothing ran before a restart of the same shift, or null for a new one. */
  goneMs?: number | null;
  /** Who started it again, and why it had stopped, as far as the files prove it. */
  restart?: { by: RestartedBy; why: StopCause };
  /** Runs once, right after the log says that the shift started. It must not throw. */
  onStart?: () => Promise<void>;
  /** Looks at an approved job again right before it starts: the job from the newest base commit, or why it must wait. */
  confirmApproved?: (job: Job) => Promise<Job | Waiting>;
  /** For a shift that works only on what a person approved for now: the next of these jobs, or undefined after the last one. */
  onlyApproved?: (tried: ReadonlySet<string>) => Promise<Job | undefined>;
  /** Whether a person wants the shift to end before its next job. */
  wantsStop?: () => Promise<boolean>;
  /** Prints one line for a person. */
  say?: (line: string) => void;
}

export interface ShiftReport {
  ran: string[];
  merged: string[];
  /** A person ended it between two jobs. */
  isStopped?: true;
}

const CAUSE_WORDS: Record<StopCause, string> = {
  person: "a person had stopped it",
  laptop: "the laptop had been started again",
  hung: "it had given no sign of life for too long, so it was stopped",
  problem: "it had stopped with a problem that the log names",
  unknown: "it was closed or it crashed",
};

type Note = Pick<StepLogEntry, "step" | "event" | "detail" | "data">;

function describeResult(result: Extract<JobResult, { finished: true }>): string {
  const { outcome, parkReason, prUrl } = result.state;
  const parts = [`${outcome}${parkReason === null ? "" : ": "}${parkReason?.split("\n")[0] ?? ""}`, ...(prUrl === null ? [] : [prUrl])];
  return parts.join(" ");
}

/** Whether a group may have been split up, so that its packages need jobs of their own. */
const mayBeSplit = (state: JobState): boolean => isGroup(state.job) && (state.prNumber === null || isRejectedTwice(state));

/** What a person approved comes before other work of the same rank, and nobody holds it back. */
function approvedFirst({ order, held }: ForemanResult): ForemanResult {
  const isApproved = ({ approved }: Job): boolean => approved !== undefined;
  const all = [...order, ...held.map(({ job }) => job).filter(isApproved)];
  const sorted = all.map((job, index) => ({ job, index })).toSorted((one, other) => groupOf(one.job) - groupOf(other.job)
    || Number(isApproved(other.job)) - Number(isApproved(one.job)) || one.index - other.index);
  return all.some(isApproved) ? { order: sorted.map(({ job }) => job), held: held.filter(({ job }) => !isApproved(job)) } : { order, held };
}

/** Runs the scouts, the foreman and the jobs, one at a time, until the end time. */
export async function runShift(options: ShiftOptions): Promise<ShiftReport> {
  const { until, clock, log, scouts, queue, rebuilds, flaky, say = () => {}, whyCapped = () => undefined, countDebt = async () => {}, goneMs = null, wantsStop = async () => false } = options;
  const report: ShiftReport = { ran: [], merged: [] };
  const last: { debt?: { commit: string; result: ScoutResult } | undefined; deps?: { commit: string; result: DependencyScoutResult } | undefined } = {};
  /** Jobs that stopped with an error. They are not queued again before the next wait, so that none runs in a tight loop. */
  const resting = new Set<string>();
  /** The base commit that the queue was planned for. */
  let plannedBase: string | undefined;
  /** A group ended without a good pull request since the last plan. */
  let hasFreed = false;

  const note = async ({ step, event, detail, data }: Note): Promise<void> => {
    await log.write({ jobId: "shift", step, attempt: 1, event, ...(detail === undefined ? {} : { detail }), ...(data === undefined ? {} : { data }) });
    const words = detail === undefined ? "" : ": ".concat(detail);
    say(`${clock.now().toISOString()} ${step} ${event}${words}`);
  };
  const isOver = () => clock.now() >= until;

  /** A scout that fails keeps its last list for the same base commit. A setup problem stops the shift. */
  const attempt = async <T>(name: string, work: () => Promise<T>, earlier: T | undefined): Promise<T | undefined> => {
    try {
      return await work();
    } catch (error) {
      if (endsWork(error) || (error instanceof SetupError && !(error instanceof ScanNotReady))) {
        throw error;
      }
      await note({ step: "shift", event: "failed", detail: `${name}: ${(error as Error).message}` });
      return error instanceof ScanNotReady ? undefined : earlier;
    }
  };

  /** Whether an error is about this one piece of work, so that the shift can go on without it. */
  const isOwnTrouble = (error: unknown): boolean => !endsWork(error) && !(error instanceof SetupError);

  /** Undefined if it failed. Without it nobody knows what is done already, so the queue must stay as it is. */
  const planRebuilds = async (base: Base, found: { debt: ScoutResult | undefined; deps: DependencyScoutResult | undefined }): Promise<RebuildPlan | undefined> => {
    try {
      return (await rebuilds?.plan(base.commit, found)) ?? { jobs: [], covered: new Set(), neverAgain: [] };
    } catch (error) {
      if (!isOwnTrouble(error)) {
        throw error;
      }
      await note({ step: "shift", event: "failed", detail: `planning the rebuilds, so the queue stays as it is: ${(error as Error).message}` });
      return undefined;
    }
  };

  const askForeman = async (jobs: Job[]): Promise<ForemanResult> => {
    try {
      return await options.foreman(jobs);
    } catch (error) {
      if (!isOwnTrouble(error)) {
        throw error;
      }
      await note({ step: "shift", event: "failed", detail: `the foreman, so the plain order is used: ${(error as Error).message}` });
      return { order: plainOrder(jobs), held: [] };
    }
  };

  /** Whether a person pushed or merged something since the last plan. A look that fails changes nothing. */
  const hasNewBase = async (): Promise<boolean> => {
    if (plannedBase === undefined) {
      return false;
    }
    const latest = await scouts.peekBase?.().catch(() => undefined);
    if (latest === undefined || latest === plannedBase) {
      return false;
    }
    await note({ step: "shift", event: "started", detail: "the base branch has a new commit, so the shift plans again" });
    return true;
  };

  /** Returns true while the debt scout waits for SonarQube. */
  const scan = async (): Promise<boolean> => {
    await note({ step: "shift", event: "started", detail: "both scouts look for work" });
    const base = await attempt("fetching the base branch", () => scouts.base(), undefined);
    if (base === undefined) {
      return false;
    }
    const same = <T>(saved: { commit: string; result: T } | undefined) => (saved?.commit === base.commit ? saved.result : undefined);
    let waitsForScan = false;
    const debt = await attempt("the debt scout", async () => {
      try {
        return await scouts.debt(base);
      } catch (error) {
        waitsForScan = error instanceof ScanNotReady;
        throw error;
      }
    }, same(last.debt));
    const deps = await attempt("the dependency scout", () => scouts.dependencies(base), same(last.deps));
    last.debt = debt === undefined ? undefined : { commit: base.commit, result: debt };
    last.deps = deps === undefined ? undefined : { commit: base.commit, result: deps };
    const rebuilt = await planRebuilds(base, { debt, deps });
    if (rebuilt === undefined) {
      return waitsForScan;
    }
    const scouted = [...(debt?.jobs ?? []), ...(deps?.jobs ?? []), ...(debt?.risky ?? [])];
    const jobs = [...rebuilt.jobs, ...scouted.filter(({ id }) => !rebuilt.covered.has(id))];
    const foreman = approvedFirst(await askForeman(jobs));
    const held = [
      ...foreman.held.map(({ job, reason }) => ({ job, reason: `held back by the foreman: ${reason}` })),
      ...foreman.order.filter(({ id }) => resting.has(id)).map((job) => ({ job, reason: "it stopped with an error, so it waits until the shift has waited once" })),
    ];
    const order = foreman.order.filter(({ id }) => !resting.has(id));
    const { queued, finishedBefore } = await queue.plan(order, held);
    plannedBase = base.commit;
    await note({
      step: "queue", event: "finished",
      detail: `${queued.length} queued, ${held.length} held back, ${finishedBefore.length} finished before`,
      data: { base: base.commit, queued, held: held.map(({ job }) => job.id), finishedBefore, neverAgain: rebuilt.neverAgain, waitsForScan },
    });
    return waitsForScan;
  };

  /** The cap and the end time may stop a scan in the middle. What the queue held before then stays. */
  const scanUnlessEnded = async (): Promise<boolean> => {
    try {
      return await scan();
    } catch (error) {
      if (!endsWork(error)) {
        throw error;
      }
      await note({ step: "shift", event: "unfinished", detail: `looking for work: ${error.message}` });
      return true;
    }
  };

  /** Closes replaced pull requests. What it could not finish is repeated later, also by the next shift. */
  const settle = async (): Promise<void> => {
    try {
      await rebuilds?.settle();
    } catch (error) {
      if (error instanceof SetupError) {
        throw error;
      }
      await note({ step: "shift", event: endsWork(error) ? "unfinished" : "failed", detail: `closing the replaced pull requests: ${(error as Error).message}` });
    }
  };

  /** Old worktrees only take up space, so nothing but a setup problem in this may stop the shift. */
  const tidy = async (): Promise<void> => {
    try {
      await options.tidy?.();
    } catch (error) {
      if (error instanceof SetupError) {
        throw error;
      }
      await note({ step: "shift", event: endsWork(error) ? "unfinished" : "failed", detail: `removing old worktrees: ${(error as Error).message}` });
    }
  };

  /** The checks only fill the time, so nothing but a setup problem in them may stop the shift. */
  const checkSafely = async <T>(work: (checks: FlakyChecks) => Promise<T>): Promise<T | undefined> => {
    try {
      return flaky && (await work(flaky));
    } catch (error) {
      if (error instanceof SetupError) {
        throw error;
      }
      await note({ step: "shift", event: "failed", detail: `a flaky test check: ${(error as Error).message}` });
      return undefined;
    }
  };

  /** Nothing but flaky test checks until the end time. */
  const checkUntilEnd = async (): Promise<void> => {
    while (!isOver()) {
      await checkSafely((checks) => checks.runIfDue());
      const next = await checkSafely(async (checks) => (await checks.nextAt()) ?? until);
      // Without an answer, although there are checks, it asks again after a while.
      const later = new Date(clock.now().getTime() + options.idleWaitSeconds * 1_000);
      const wake = next ?? (flaky === undefined ? until : later);
      await sleepUntil(wake < until ? wake : until, clock);
    }
  };

  /** Waits before the next look for work. A check that runs meanwhile is part of the wait. */
  const idle = async (isWaitingForScan: boolean): Promise<void> => {
    const wake = new Date(Math.min(clock.now().getTime() + options.idleWaitSeconds * 1_000, until.getTime()));
    if (isWaitingForScan) {
      await checkSafely((checks) => checks.skip("SonarQube had not scanned the latest commit of the base branch yet, so the shift was waiting for that"));
    } else {
      await checkSafely((checks) => checks.runIfDue());
    }
    if (clock.now() < wake) {
      await note({ step: "shift", event: "waiting", detail: `nothing to do, so it looks again at ${wake.toISOString()}`, data: { until: wake.toISOString() } });
      await sleepUntil(wake, clock);
    }
    resting.clear();
  };

  const run = async (job: Job): Promise<void> => {
    await note({ step: "shift", event: "started", detail: `job ${job.id}` });
    let result: JobResult;
    try {
      result = await options.runJob(job);
    } catch (error) {
      if (error instanceof SetupError) {
        throw error;
      }
      if (error instanceof DamagedCheckpoint) {
        // It never starts from the beginning again, and it is no failure of tonight.
        await queue.skip(job.id, error.message);
        await note({ step: "shift", event: "failed", detail: `job ${job.id}: ${error.message}` });
        return;
      }
      result = { finished: false, jobId: job.id, error: (error as Error).message, stopsCrew: false };
    }
    if (!result.finished && result.shiftOver) {
      // It stays the running job of the queue, so the next shift continues it first.
      await note({ step: "shift", event: "unfinished", detail: `job ${job.id}: ${result.error}` });
      return;
    }
    report.ran.push(job.id);
    if (result.finished) {
      if (job.replaces !== undefined || isGroup(job)) {
        await settle();
      }
      hasFreed ||= mayBeSplit(result.state);
      await queue.finish(job.id, describeResult(result));
      await note({ step: "shift", event: "finished", detail: `job ${job.id}: ${describeResult(result)}` });
      if (result.state.outcome === "merged") {
        report.merged.push(job.id);
      }
      return;
    }
    if (result.stopsCrew) {
      throw new SetupError(`The shift stopped, because this needs you: ${result.error}`);
    }
    // Its checkpoint stays, so a later scan that finds it again continues it.
    await queue.skip(job.id, `stopped: ${result.error}`);
    resting.add(job.id);
    await note({ step: "shift", event: "failed", detail: `job ${job.id}: ${result.error}` });
  };

  const finish = async (why: string): Promise<void> => {
    await note({ step: "shift", event: "started", detail: `${why}, so no new job starts; the pull requests are checked again` });
    try {
      if (options.onlyApproved === undefined) {
        await settle();
      }
      await options.recheck();
    } catch (error) {
      await note({ step: "shift", event: "failed", detail: `the pull request recheck: ${(error as Error).message}` });
    }
    await countDebt("end");
    await note({ step: "shift", event: "finished", detail: `${report.ran.length} jobs ran, ${report.merged.length} merged` });
  };

  /** The job to run, or undefined for an approved one whose problem changed since it was planned. */
  const confirm = async ({ job, status }: QueueEntry): Promise<Job | undefined> => {
    if (job.approved === undefined || status !== "queued") {
      return job;
    }
    let found: Job | Waiting;
    try {
      found = (await options.confirmApproved?.(job)) ?? job;
    } catch (error) {
      if (!isOwnTrouble(error)) {
        throw error;
      }
      found = "not known";
    }
    if (typeof found === "string") {
      await queue.skip(job.id, `its approved solution waits: ${found}`);
      resting.add(job.id);
      await note({ step: "shift", event: "finished", detail: `the approved job ${job.id} was not started: ${found}` });
      return undefined;
    }
    await log.write({
      jobId: "approvals", step: "approvals", attempt: 1, event: "used", detail: `the approval for job ${job.repeats?.jobId ?? job.replaces?.jobId ?? job.id} became job ${job.id}`,
      data: { key: job.approved.key, jobId: job.id },
    });
    return found;
  };

  /** Ends the shift between two jobs, if a person wants that. */
  const stopIfWanted = async (): Promise<ShiftReport | undefined> => {
    if (!(await wantsStop())) {
      return undefined;
    }
    await finish("a person wants the shift to end after this job");
    return { ...report, isStopped: true };
  };

  /** Only the approved jobs, one after another. It looks for no other work and does not wait for any. */
  const runApproved = async (nextJob: NonNullable<ShiftOptions["onlyApproved"]>): Promise<void> => {
    const tried = new Set<string>();
    while (!isOver() && !(await wantsStop())) {
      let next = await queue.next();
      const capped = next?.status === "running" ? undefined : whyCapped();
      if (capped !== undefined) {
        await note({ step: "shift", event: "cap", detail: `${capped}, so no new job starts` });
        return;
      }
      if (next?.status !== "running") {
        const job = await nextJob(tried);
        await queue.plan(job === undefined ? [] : [job], []);
        next = await queue.next();
      }
      if (next === undefined || tried.has(next.job.id)) {
        return;
      }
      tried.add(next.job.id);
      const job = await confirm(next);
      if (job !== undefined) {
        await run(job);
      }
    }
  };

  if (goneMs !== null) {
    const { by, why } = options.restart ?? {};
    const how = by === undefined || why === undefined ? "" : `, by ${by === "guard" ? "the guard" : "a person"}; ${CAUSE_WORDS[why]}`;
    await note({
      step: "shift", event: "restarted", detail: `the shift was started again, ${describeGone(goneMs)} after its last sign of life${how}`,
      data: { goneMs, ...options.restart },
    });
  }
  await note({ step: "shift", event: "started", detail: `the shift runs until ${until.toISOString()}` });
  await options.onStart?.();
  await checkSafely((checks) => checks.begin());
  await countDebt("start");
  if (options.onlyApproved !== undefined) {
    await runApproved(options.onlyApproved);
    const stopped = await stopIfWanted();
    if (stopped !== undefined) {
      return stopped;
    }
    await finish(isOver() ? "the end time has come" : "every approved solution was tried");
    return report;
  }
  // A crash may have come between a finished rebuild and the closing of the old pull request.
  await settle();
  await tidy();
  let scanNeeded = true;
  let waitsForScan = false;
  while (!isOver()) {
    let next = await queue.next();
    // A job that was at work before a restart is the current one, so it still comes to its end.
    const stopped = next?.status === "running" ? undefined : await stopIfWanted();
    if (stopped !== undefined) {
      return stopped;
    }
    let justScanned = false;
    // A job that was running when the process died continues first, also at the cap, as it would have without the crash.
    const capped = next?.status === "running" ? undefined : whyCapped();
    if (capped !== undefined) {
      await note({ step: "shift", event: "cap", detail: `${capped}, so no new job starts and no model is asked until the end time`, data: { until: until.toISOString() } });
      await checkUntilEnd();
      break;
    }
    if (next?.status !== "running" && (scanNeeded || waitsForScan)) {
      waitsForScan = await scanUnlessEnded();
      if (isOver() || whyCapped() !== undefined) {
        continue;
      }
      [scanNeeded, justScanned] = [false, true];
      next = await queue.next();
    }
    if (next === undefined) {
      if (justScanned) {
        await idle(waitsForScan);
      }
      scanNeeded = true;
      continue;
    }
    if (isOver()) {
      break;
    }
    const job = await confirm(next);
    if (job === undefined) {
      continue;
    }
    const mergesBefore = report.merged.length;
    await run(job);
    // A merge changes the base branch, and with it what the scouts find. A person may have changed it too.
    scanNeeded ||= hasFreed || report.merged.length > mergesBefore || (await hasNewBase());
    hasFreed = false;
  }
  await finish("the end time has come");
  return report;
}
