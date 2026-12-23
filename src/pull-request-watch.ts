import path from "node:path";
import { writeFileAtomic } from "./atomic-file.ts";
import type { CheckpointStore } from "./checkpoint-store.ts";
import { systemClock, type Clock } from "./clock.ts";
import type { WaitForGate } from "./gate.ts";
import type { GitHub, PullRequest } from "./github.ts";
import type { JobState, NewIssues } from "./job.ts";
import { createPullList, type ListingGitHub } from "./pull-list.ts";
import { readMergeable, readOwn, strangenessOf, type ExpectedPlace } from "./pull-requests.ts";
import { SetupError } from "./setup-error.ts";
import type { Patiently } from "./temporary-problem.ts";
import { plainLine } from "./text.ts";
import { finalStateOf } from "./workflow.ts";

export interface OpenPullRequest {
  state: "open";
  /** Null if GitHub does not say yet. */
  hasConflict: boolean | null;
  headCommit: string;
  /** The commit that the crew pushed last. */
  checkedCommit: string;
  holdsCheckedCommit: boolean;
  /** About `headCommit`, also if that is not ours. */
  gate: "passed" | "failed" | "no result";
  gateReason: string | null;
  newIssues: NewIssues | null;
}

export type PullRequestReport = { jobId: string; number: number; url: string | null } & (
  | OpenPullRequest
  | { state: "merged" | "closed" }
  | { state: "unreadable"; problem: string }
);

export interface WatchOptions {
  checkpoints: Pick<CheckpointStore, "list">;
  github: Pick<GitHub, "read"> & ListingGitHub;
  place: ExpectedPlace;
  /** Should look only once: a gate without a result is reported, not waited for. */
  readGate: WaitForGate;
  patiently: Patiently;
  /** Where `pull-requests.json` goes. */
  stateFolder: string;
  clock?: Clock;
}

type Watched = JobState & { prNumber: number };

/** Reads how the pull requests of the finished jobs are doing now. It changes none of them, and no job. */
export async function watchPullRequests(options: WatchOptions): Promise<PullRequestReport[]> {
  const { checkpoints, github, place, readGate, patiently, stateFolder, clock = systemClock } = options;

  const list = createPullList(github);

  const lookAtOpen = async (pr: PullRequest, checkedCommit: string): Promise<OpenPullRequest> => {
    const { number, headCommit, mergeable } = pr;
    const gate = await readGate(number, headCommit);
    const failure = gate.passed ? null : gate;
    const failedGate = failure?.isFinal ? "no result" : "failed";
    return {
      state: "open",
      hasConflict: mergeable === null ? null : !mergeable,
      headCommit,
      checkedCommit,
      holdsCheckedCommit: headCommit === checkedCommit,
      gate: failure === null ? "passed" : failedGate,
      gateReason: failure?.reason ?? null,
      newIssues: gate.passed ? gate.newIssues : null,
    };
  };

  const lookAt = async ({ job, prNumber: number, prUrl: url, resetTo }: Watched): Promise<PullRequestReport> => {
    const about = { jobId: job.id, number, url };
    try {
      // Only an open one is asked about alone, because the list does not say whether it has a conflict.
      const closed = await list.findClosed(number);
      const pr = closed === undefined ? await readMergeable(() => patiently(() => readOwn(github, number, job.id, place)), clock) : strangenessOf(closed, job.id, place) ?? closed;
      if (typeof pr === "string") {
        return { ...about, state: "unreadable", problem: pr };
      }
      if (pr.isOpen) {
        // A second fix that was rejected before its push is not in the pull request, so `commit` would be wrong here.
        return { ...about, ...(await lookAtOpen(pr, resetTo)) };
      }
      return { ...about, state: pr.isMerged ? "merged" : "closed" };
    } catch (error) {
      // It would stop every other pull request too.
      if (error instanceof SetupError) {
        throw error;
      }
      return { ...about, state: "unreadable", problem: (error as Error).message };
    }
  };

  const states = (await checkpoints.list()).map(({ checkpoint }) => finalStateOf(checkpoint));
  const watched = states.filter((state): state is Watched => typeof state?.prNumber === "number");
  const reports: PullRequestReport[] = [];
  for (const state of watched) {
    reports.push(await lookAt(state));
  }
  const result = { time: clock.now().toISOString(), pullRequests: reports };
  await writeFileAtomic(path.join(stateFolder, "pull-requests.json"), `${JSON.stringify(result, null, 2)}\n`);
  return reports;
}

function describeOpen({ hasConflict, holdsCheckedCommit, headCommit, gate, newIssues }: OpenPullRequest): string {
  const conflict = hasConflict ? "conflict with the base branch" : "no conflict";
  const added = newIssues?.total ?? 0;
  return [
    hasConflict === null ? "conflict not known yet" : conflict,
    holdsCheckedCommit ? "holds our checked commit" : `moved to ${headCommit}, which we did not check`,
    `gate: ${gate}`,
    ...(added === 0 ? [] : [`new issues: ${added}`]),
  ].join(", ");
}

/** One line for a person. */
export function describeReport(report: PullRequestReport): string {
  const start = `${report.jobId}: pull request ${report.number} ${report.state}`;
  const end = report.url === null ? "" : ` ${report.url}`;
  if (report.state === "open") {
    return `${start} (${describeOpen(report)})${end}`;
  }
  return report.state === "unreadable" ? `${start} (${plainLine(report.problem.split("\n")[0]!)})${end}` : `${start}${end}`;
}
