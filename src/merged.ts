/* The section "Merged by NightShift": what was merged, how to see it and how to undo it, once for the page and for `report.md`. */
import { changedSizes } from "./diff.ts";
import type { Git } from "./git.ts";
import type { Job, JobState } from "./job.ts";
import { spokenTime } from "./local-time.ts";
import type { Marks } from "./marks.ts";
import type { FinishedJob } from "./report-facts.ts";
import { describeChange } from "./sentences.ts";
import { shownName } from "./simple-words.ts";
import type { LoggedEntry } from "./step-log.ts";
import { count } from "./text.ts";
import { isCommitId } from "./undone.ts";

export const MERGED = "Merged by NightShift";
const MOST_FILES = 10;
const MOST_LATER = 5;
const SHORT_ID = 7;
const ALREADY_MERGED = "not waited for, because it was already merged";

export interface ChangedLines {
  path: string;
  /** Null for a file that is not text. */
  added: number | null;
  removed: number | null;
}

/** One merge of a shift, as its own files tell it. */
export interface Merge {
  job: Job;
  number: number;
  /** The pull request. */
  link: string;
  /** Only a full id, or null if it is not known. */
  commit: string | null;
  at: string | null;
  /** The first ones, or null if they are not known. */
  files: ChangedLines[] | null;
  moreFiles: number;
}

/** Whether the crew made this merge. After a crash only the text of the commit can tell. */
async function isByCrew(git: Git, repo: string, { checks, commit, mergedBy, mergeCommit }: JobState): Promise<boolean> {
  if (checks.gate === ALREADY_MERGED) {
    return false;
  }
  if (mergedBy === undefined) {
    return true;
  }
  const message = isCommitId(mergeCommit) ? await git(["log", "-1", "--format=%B", mergeCommit], { cwd: repo }).catch(() => "") : "";
  return message.split("\n").some((line) => line.trim() === `NightShift-Commit: ${commit}`);
}

async function readFiles(git: Git, repo: string, { baseCommit, commit }: JobState): Promise<ChangedLines[] | null> {
  if (!isCommitId(baseCommit) || !isCommitId(commit)) {
    return null;
  }
  try {
    return await changedSizes(git, repo, baseCommit, commit);
  } catch {
    // An old commit may be gone from the repo.
    return null;
  }
}

/** The merges that the crew made in a shift. */
export async function readMerges(git: Git, repo: string, merged: readonly FinishedJob[], entries: readonly LoggedEntry[]): Promise<Merge[]> {
  const merges: Merge[] = [];
  for (const { state, link } of merged) {
    if (state.prNumber === null || link === null || !(await isByCrew(git, repo, state))) {
      continue;
    }
    const files = await readFiles(git, repo, state);
    const line = entries.findLast(({ jobId, step, event, detail }) => jobId === state.job.id && step === "merge" && event === "finished" && detail === undefined);
    merges.push({
      job: state.job, number: state.prNumber, link, commit: isCommitId(state.mergeCommit) ? state.mergeCommit : null, at: line?.time ?? null,
      files: files && files.slice(0, MOST_FILES), moreFiles: Math.max(0, (files?.length ?? 0) - MOST_FILES),
    });
  }
  return merges;
}

/** The same from older saved facts, which name neither the files nor the time. */
export const mergesFrom = (merged: readonly FinishedJob[]): Merge[] => merged.flatMap(({ state, link }) => (state.prNumber === null || link === null ? [] : [{
  job: state.job, number: state.prNumber, link, commit: isCommitId(state.mergeCommit) ? state.mergeCommit : null, at: null, files: null, moreFiles: 0,
}]));

export interface ToldMerge {
  what: string;
  why: string;
  /** "Undone on ...", or undefined while it stands. */
  undone: string | undefined;
  files: string[];
  /** The merge on GitHub, with its short id and the command for a developer. */
  commit: { link: string; short: string; command: string } | undefined;
  /** Said instead of the above if nobody knows which commit it is. */
  unknown: string | undefined;
  pull: { number: number; link: string };
  /** How to undo it, and whether that may conflict. Empty for one that is undone already. */
  undo: string[];
}

function tellFile({ path, added, removed }: ChangedLines): string {
  const name = shownName(path, "a file");
  return added === null || removed === null ? `${name}: not a text file, so its lines cannot be counted` : `${name}: ${count(added, "line")} added, ${removed} removed`;
}

const HOW_TO_UNDO = "How to undo it: Open the pull request and press Revert at the bottom, then merge the pull request that GitHub makes from it.";

function tellLater(later: readonly string[]): string[] {
  if (later.length === 0) {
    return [];
  }
  const left = later.length - MOST_LATER;
  return [`Undoing it may conflict, because the same files were changed again after it by: ${later.slice(0, MOST_LATER).join("; ")}${left > 0 ? `; and ${left} more` : ""}.`];
}

export function tellMerge({ job, number, link, commit, at, files, moreFiles }: Merge, marks: Marks | undefined): ToldMerge {
  const { what, why } = describeChange(job);
  const mark = marks?.pulls[number];
  const id = commit ?? mark?.commit;
  const undone = mark?.undone === undefined ? undefined : `Undone on ${spokenTime(mark.undone)}`;
  return {
    what, why: `Why: ${why} Merged ${at === null ? "at a time that is not known" : `on ${spokenTime(at)}`}.`, undone,
    files: [...(files ?? []).map(tellFile), ...(moreFiles === 0 ? [] : [`and ${moreFiles} more`])],
    commit: isCommitId(id) ? { link: `${link.slice(0, link.lastIndexOf("/pull/"))}/commit/${id}`, short: id.slice(0, SHORT_ID), command: `git revert ${id}` } : undefined,
    unknown: isCommitId(id) ? undefined : "Where exactly this change is in the project is not known. Its pull request shows it.",
    pull: { number, link },
    undo: undone === undefined ? [HOW_TO_UNDO, ...tellLater(mark?.later ?? [])] : [],
  };
}
