import type { CheckpointStore } from "./checkpoint-store.ts";
import type { GitHub } from "./github.ts";
import type { JobState } from "./job.ts";
import { readOwn, type ExpectedPlace } from "./pull-requests.ts";
import { SetupError } from "./setup-error.ts";
import { endsWork } from "./shift-over.ts";
import type { StepLog } from "./step-log.ts";
import type { Patiently } from "./temporary-problem.ts";
import { finalStateOf } from "./workflow.ts";
import type { OldWorktrees } from "./worktrees.ts";

const LOGGED = { jobId: "worktrees", step: "worktrees", attempt: 1 } as const;

export interface TidyOptions {
  worktrees: OldWorktrees;
  checkpoints: Pick<CheckpointStore, "list">;
  github: Pick<GitHub, "read">;
  place: ExpectedPlace;
  patiently: Patiently;
  log: StepLog;
}

/** Removes the worktrees of finished jobs whose pull request was merged or closed. One that cannot be removed is logged and left. */
export async function removeOldWorktrees({ worktrees, checkpoints, github, place, patiently, log }: TidyOptions): Promise<void> {
  const isOver = async ({ job, outcome, prNumber }: JobState): Promise<boolean> => {
    if (outcome === "merged" || prNumber === null) {
      return outcome === "merged";
    }
    const pr = await patiently(() => readOwn(github, prNumber, job.id, place));
    return typeof pr !== "string" && !pr.isOpen;
  };
  const removed: string[] = [];
  const lookAt = async (state: JobState): Promise<void> => {
    const { id } = state.job;
    // A look at the disk is cheaper than one at GitHub.
    if (!(await worktrees.hasOld(id)) || !(await isOver(state))) {
      return;
    }
    const result = await worktrees.removeOld(id);
    if (result === "removed") {
      removed.push(id);
    } else {
      await log.write({ ...LOGGED, event: "failed", detail: `the worktree of job ${id} was left: ${result.left}`, data: { jobId: id } });
    }
  };

  const states = (await checkpoints.list()).map(({ checkpoint }) => finalStateOf(checkpoint)).filter((state) => state !== undefined);
  for (const state of states) {
    try {
      await lookAt(state);
    } catch (error) {
      if (error instanceof SetupError || endsWork(error)) {
        throw error;
      }
      await log.write({ ...LOGGED, event: "failed", detail: `the worktree of job ${state.job.id} could not be removed: ${(error as Error).message}`, data: { jobId: state.job.id } });
    }
  }
  if (removed.length > 0) {
    await log.write({ ...LOGGED, event: "finished", detail: `removed the worktrees of ${removed.join(", ")}`, data: { removed } });
  }
}
