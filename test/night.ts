/* Writes what a shift leaves on disk, for the tests of the report and the pages. No program is started. */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createFileCheckpointStore, type JobRecord } from "../src/checkpoint-store.ts";
import type { Git } from "../src/git.ts";
import { initialState, type Job, type JobState, type PackageUpdate } from "../src/job.ts";
import { REPORT_FILE, saveRecheck, writeReport } from "../src/night-report.ts";
import type { OpenPullRequest, PullRequestReport } from "../src/pull-request-watch.ts";
import { READY } from "../src/pull-requests.ts";
import { createFileQueue } from "../src/queue.ts";
import type { ReportPlace } from "../src/report-facts.ts";
import { finishShift, openShift } from "../src/shift-record.ts";
import { createFileStepLog, type StepLogEntry } from "../src/step-log.ts";
import { fastClock } from "./fake-sonar.ts";
import { temporaryDirectory } from "./helpers.ts";

export const START = Date.parse("2026-12-21T18:00:00Z");
export const at = (minute: number): Date => new Date(START + minute * 60_000);

export const reportSettings = (targetRepo: string): ReportPlace["settings"] =>
  ({ targetRepo, githubRepo: "owner/target", baseBranch: "master", sonarProjectKey: "owner_target", maxMergeFiles: 2, maxMergeLines: 60 });

export const job = (id: string, changes: Partial<Job> = {}): Job => ({ id, title: `Fix ${id}`, instructions: "Fix it.", mayMergeAlone: true, ...changes });

/** A job whose pull request is open and as good as it gets. */
export function ready(one: Job, number: number, changes: Partial<JobState> = {}): JobState {
  const commit = `commit-${number}`;
  return {
    ...initialState(one),
    commit,
    resetTo: commit,
    checks: { tests: "passed", skeptic: "passed", gate: "passed", others: "there are none" },
    reviews: [{ attempt: 1, commit, verdict: "approve", reason: "Nothing is wrong.", advice: "", facts: [] }],
    prNumber: number,
    outcome: "parked",
    parkReason: READY,
    ...changes,
  };
}

export function openReport({ job: { id }, prNumber, resetTo }: JobState, changes: Partial<OpenPullRequest> = {}): PullRequestReport {
  return {
    jobId: id, number: prNumber!, url: null, state: "open", hasConflict: false, headCommit: resetTo, checkedCommit: resetTo,
    holdsCheckedCommit: true, gate: "passed", gateReason: null, newIssues: null, ...changes,
  };
}

export type Line = [minute: number, entry: Partial<StepLogEntry>];

export interface Night {
  states?: JobState[];
  recheck?: PullRequestReport[];
  lines?: Line[];
  isFinished?: boolean;
  running?: Job;
  held?: { job: Job; reason: string }[];
  skipped?: object[];
}

/** Every merge works, except one of a commit that is named here. */
export const fakeGit = (conflicts: readonly string[] = []): Git => async (args) => {
  if (args[0] === "merge-tree" && conflicts.includes(args.at(-1)!)) {
    throw new Error("git merge-tree failed", { cause: { code: 1 } });
  }
  return args[0] === "merge-tree" ? "tree\n" : "tip\n";
};

/** Writes what a shift leaves on disk. */
export async function setUp({ states = [], recheck, lines = [], isFinished = true, running, held = [], skipped }: Night = {}, git = fakeGit()) {
  const root = await temporaryDirectory();
  const stateFolder = path.join(root, "state");
  const runsFolder = path.join(root, "runs");
  const { record, folder } = await openShift({ stateFolder, runsFolder, until: at(60), now: at(0) });
  let now = at(0);
  const log = createFileStepLog(folder, () => now);
  const write = async ([minute, entry]: Line) => {
    now = at(minute);
    await log.write({ jobId: "shift", step: "shift", attempt: 1, event: "started", ...entry });
  };
  for (const line of lines) {
    await write(line);
  }
  const queue = createFileQueue({ file: path.join(stateFolder, "queue.json"), hasFinished: async () => false, clock: fastClock(START) });
  const checkpoints = createFileCheckpointStore(stateFolder);
  await queue.plan(running === undefined ? [] : [running], held);
  if (running !== undefined) {
    await queue.claim(running);
  }
  for (const state of states) {
    const checkpoint = { state: { nodes: { log: { content: state } } } } as unknown as JobRecord["checkpoint"];
    await checkpoints.save({ version: 1, job: state.job, checkpoint });
    await write([1, { jobId: state.job.id, step: "log", event: "finished", detail: state.outcome! }]);
  }
  if (recheck !== undefined) {
    await saveRecheck(folder, at(50), recheck);
  }
  if (skipped !== undefined) {
    await mkdir(path.join(stateFolder, "scouts", "debt"), { recursive: true });
    await writeFile(path.join(stateFolder, "scouts", "debt", "skipped.json"), JSON.stringify({ skipped }));
  }
  if (isFinished) {
    await finishShift(stateFolder, record, at(60));
  }
  const place = { settings: reportSettings(root), stateFolder, runsFolder, git };
  const read = async () => {
    await writeReport(place);
    return readFile(path.join(folder, REPORT_FILE), "utf8");
  };
  return { place, folder, log, read };
}

export const update = (name: string, changes: Partial<PackageUpdate> = {}): PackageUpdate => ({
  kind: "update", name, from: "1.0.0", to: "1.1.0", range: "^1.0.0", level: "minor", vulnerability: null, releasedAt: null, ...changes,
});
