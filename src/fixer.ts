import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { writeFileAtomic } from "./atomic-file.ts";
import { classify, lastLines, parseReport, type Outcome, type TirionReport, type TirionRun } from "./outcome.ts";
import { unlessMissing } from "./paths.ts";
import type { Fixer, FixRequest, FixResult } from "./ports.ts";
import { endRun } from "./process-guard.ts";
import { SetupError } from "./setup-error.ts";
import type { StepLog, StepLogEntry } from "./step-log.ts";
import type { RunTirion } from "./tirion.ts";
import type { JobWorktree, JobWorktrees } from "./worktrees.ts";

const LONGEST_SLEEP_MS = 60_000;

export interface Clock {
  now(): Date;
  sleep(ms: number): Promise<void>;
}

export interface FixerOptions {
  worktrees: JobWorktrees;
  runTirion: RunTirion;
  log: StepLog;
  /** Where to remember a running Tirion or a pause, so that a restart knows about it. */
  stateFolder: string;
  waitSeconds: number;
  clock?: Clock;
}

/** What is going on for a job right now. No file means nothing is. */
type Activity = { kind: "running"; runId: string } | { kind: "paused"; until: string; reason: string };

const systemClock: Clock = { now: () => new Date(), sleep: (ms) => delay(ms) };

function taskText({ job, feedback }: FixRequest): string {
  return [
    job.instructions,
    "",
    "Rules:",
    "- Only edit files in this folder. Do not install packages, do not run tests and do not commit; that is done for you.",
    "- Do not change anything in .github, any SonarQube settings or any quality gate setting.",
    "- Fix the problem itself. Do not hide it with NOSONAR or by disabling or deleting tests.",
    ...(feedback === null
      ? []
      : ["", "Your last attempt was rejected for the reason below. Avoid it this time.", feedback]),
    "",
  ].join("\n");
}

function commitMessage({ job, attempt }: FixRequest): string {
  return `${job.title.replace(/\s+/g, " ").trim()}\n\nNightShift-Job: ${job.id}\nNightShift-Attempt: ${attempt}\n`;
}

function runData(run: TirionRun, report: TirionReport): Record<string, unknown> {
  return {
    exitCode: run.exitCode,
    durationMs: run.durationMs,
    usage: report["usage"] ?? null,
    model: report["effective_model"] ?? report["configured_model"] ?? null,
    stderr: lastLines(run.stderr),
  };
}

export function createFixer(options: FixerOptions): Fixer {
  const { worktrees, runTirion, log, stateFolder, waitSeconds, clock = systemClock } = options;
  const fileOf = (jobId: string) => path.join(stateFolder, `${jobId}.json`);
  const remember = (jobId: string, activity: Activity) => writeFileAtomic(fileOf(jobId), JSON.stringify(activity));
  const forget = (jobId: string) => rm(fileOf(jobId), { force: true });
  const recall = async (jobId: string): Promise<Activity | undefined> => {
    const text = await unlessMissing(readFile(fileOf(jobId), "utf8"));
    return text === undefined ? undefined : (JSON.parse(text) as Activity);
  };
  const report = ({ job, attempt }: FixRequest, entry: Pick<StepLogEntry, "event" | "detail" | "data">) =>
    log.write({ jobId: job.id, step: "fix", attempt, ...entry });

  /** Deals with whatever an earlier run, perhaps in a process that was killed, left unfinished. */
  const settle = async (request: FixRequest): Promise<void> => {
    const activity = await recall(request.job.id);
    if (activity?.kind === "running") {
      await endRun(activity.runId);
    } else if (activity?.kind === "paused") {
      const { until, reason } = activity;
      await report(request, { event: "paused", detail: reason, data: { until } });
      for (let left = Infinity; left > 0; ) {
        left = Date.parse(until) - clock.now().getTime();
        await clock.sleep(Math.max(0, Math.min(left, LONGEST_SLEEP_MS)));
      }
      await report(request, { event: "resumed" });
    }
  };

  const runOnce = async (request: FixRequest, worktree: JobWorktree): Promise<Outcome> => {
    const runId = randomUUID();
    // Saved before the start, so there is no moment in which Tirion runs without a trace of it on disk.
    await remember(request.job.id, { kind: "running", runId });
    const run = await runTirion({ worktreePath: worktree.path, text: taskText(request), runId });
    const result = parseReport(run.stdout);
    const outcome = classify(run, result, clock.now());
    await report(request, { event: "tirion", detail: outcome.kind, data: runData(run, result) });
    return outcome;
  };

  const commit = async (request: FixRequest, worktree: JobWorktree): Promise<FixResult> => {
    const { files, ...result } = await worktree.commit(request.resetTo, commitMessage(request));
    await report(request, { event: "changed", data: { files } });
    return result;
  };

  const pause = async (jobId: string, { reason, resumeAt }: Extract<Outcome, { kind: "temporary" }>) => {
    const until = resumeAt ?? new Date(clock.now().getTime() + waitSeconds * 1_000);
    await remember(jobId, { kind: "paused", until: until.toISOString(), reason });
  };

  return {
    async fix(request) {
      const jobId = request.job.id;
      for (;;) {
        await settle(request);
        const worktree = await worktrees.open(jobId);
        await worktree.reset(request.resetTo);
        const outcome = await runOnce(request, worktree);
        if (outcome.kind === "temporary") {
          await pause(jobId, outcome);
          continue;
        }
        const result = outcome.kind === "success" ? await commit(request, worktree) : undefined;
        await forget(jobId);
        if (outcome.kind === "setup") {
          throw new SetupError(outcome.reason);
        }
        return result ?? { status: "rejected", reason: outcome.kind === "bad" ? outcome.reason : "" };
      }
    },
  };
}
