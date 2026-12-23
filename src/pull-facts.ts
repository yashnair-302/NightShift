import { PACKAGE_FILE } from "./change-policy.ts";
import { createChangeReader, describeLimits, isSmall, type SizeLimits } from "./diff.ts";
import type { Git } from "./git.ts";
import type { JobState, Review } from "./job.ts";
import type { MergeTry } from "./merge-order.ts";
import type { OpenPullRequest, PullRequestReport } from "./pull-request-watch.ts";
import { reviewOf } from "./review.ts";
import { isTestFile } from "./test-words.ts";
import { count } from "./text.ts";

/** Where a pull request's card belongs. `ready` is exactly what `isReady` says. */
export type PullGroup = "ready" | "look" | "not yet" | "close";

export interface Check {
  name: "Tests" | "Skeptic" | "Quality gate" | "Conflict";
  result: "good" | "bad" | "unsure" | "unknown";
  words: string;
}

export interface ChangeFacts {
  files: number;
  added: number;
  removed: number;
  /** Files that are not text, so that nobody counted their lines. */
  binary: number;
  packageFiles: number;
  testFiles: number;
  otherFiles: number;
  /** Over the size that may merge by itself. */
  isLarge: boolean;
  /** There is no such size, so nothing is said about it. */
  hasNoLimit?: true;
}

/** What the crew knows about one open pull request. The report is missing if it was not checked again. */
export interface Known {
  state: JobState;
  report: PullRequestReport | undefined;
}

const COMMIT = /^[0-9a-f]{40,64}$/;

const openReport = ({ report }: Known): OpenPullRequest | undefined => (report?.state === "open" ? report : undefined);

/** Whether it holds another commit than the crew pushed last, so that the crew's own checks say nothing about it. */
export function hasMoved(known: Known): boolean {
  const report = openReport(known);
  return report !== undefined && report.headCommit !== known.state.resetTo;
}

/** The review of exactly the commit that the pull request holds. */
export function reviewNow(known: Known): Review | undefined {
  const { resetTo, reviews } = known.state;
  return hasMoved(known) ? undefined : reviewOf({ commit: resetTo, ...(reviews === undefined ? {} : { reviews }) });
}

/** The job's checks, if they are about the commit that the pull request holds. */
const checksNow = (known: Known): JobState["checks"] =>
  (known.state.commit === known.state.resetTo && !hasMoved(known) ? known.state.checks : {});

/** Whether something is known to be wrong. What is only not known needs a look, and is no reason against it. */
function isBad(known: Known): boolean {
  const report = openReport(known);
  const { tests, gate, others } = checksNow(known);
  return report?.hasConflict === true || report?.gate === "failed" || [tests, gate, others].includes("failed") || reviewNow(known)?.verdict === "reject";
}

export function groupOf(known: Known, isReady: boolean, closeBecause: string | null): PullGroup {
  if (isReady) {
    return "ready";
  }
  if (closeBecause !== null && !hasMoved(known)) {
    return "close";
  }
  return isBad(known) ? "not yet" : "look";
}

function testCheck(known: Known): Check {
  const { tests } = checksNow(known);
  const results: Record<string, Check["result"]> = { passed: "good", failed: "bad" };
  return { name: "Tests", result: results[tests ?? ""] ?? "unknown", words: tests ?? "not known for this commit" };
}

function skepticCheck(known: Known): Check {
  const review = reviewNow(known);
  if (review === undefined) {
    return { name: "Skeptic", result: "unknown", words: "nobody reviewed this commit" };
  }
  if (review.verdict === "approve") {
    return review.facts.length === 0
      ? { name: "Skeptic", result: "good", words: "approved" }
      : { name: "Skeptic", result: "unsure", words: "approved, but code found something for you" };
  }
  return review.verdict === "reject" ? { name: "Skeptic", result: "bad", words: "rejected" } : { name: "Skeptic", result: "unsure", words: "asks you to look" };
}

function gateCheck(known: Known): Check {
  const report = openReport(known);
  const gate = report?.gate ?? checksNow(known).gate;
  const added = report?.newIssues?.total ?? 0;
  if (gate === "passed") {
    return added === 0
      ? { name: "Quality gate", result: "good", words: "passed" }
      : { name: "Quality gate", result: "unsure", words: `passed, with ${count(added, "new issue")}` };
  }
  return { name: "Quality gate", result: gate === "failed" ? "bad" : "unknown", words: gate ?? "not known" };
}

function conflictCheck(known: Known, tried: MergeTry | undefined): Check {
  const hasConflict = openReport(known)?.hasConflict;
  if (hasConflict === true) {
    return { name: "Conflict", result: "bad", words: "yes, with the base branch" };
  }
  if (tried?.result === "conflicts with the ones before it") {
    return { name: "Conflict", result: "unsure", words: "will conflict after the ones before it" };
  }
  if (tried?.result === "conflicts with the base branch") {
    return { name: "Conflict", result: "unsure", words: "yes, when git tried it here" };
  }
  return hasConflict === false ? { name: "Conflict", result: "good", words: "none" } : { name: "Conflict", result: "unknown", words: "not known" };
}

export const checksOf = (known: Known, tried: MergeTry | undefined): Check[] =>
  [testCheck(known), skepticCheck(known), gateCheck(known), conflictCheck(known, tried)];

/** The size and the kinds of files of a change, from the target's own git objects. Null means that they are not known. */
export async function readChange(git: Git, repo: string, known: Known, limits: SizeLimits): Promise<ChangeFacts | null> {
  const { baseCommit, resetTo } = known.state;
  if (hasMoved(known) || !COMMIT.test(baseCommit) || !COMMIT.test(resetTo)) {
    return null;
  }
  const changes = createChangeReader(git, repo);
  try {
    const paths = (await changes.files(baseCommit, resetTo)).map(({ path }) => path);
    const size = await changes.size(baseCommit, resetTo);
    const packageFiles = paths.filter((path) => PACKAGE_FILE.test(path)).length;
    const testFiles = paths.filter((path) => !PACKAGE_FILE.test(path) && isTestFile(path)).length;
    return paths.length === 0 ? null : {
      files: size.files, added: size.added, removed: size.removed, binary: size.binaryFiles.length,
      packageFiles, testFiles, otherFiles: paths.length - packageFiles - testFiles, ...(describeLimits(limits) === undefined ? { isLarge: false, hasNoLimit: true } : { isLarge: !isSmall(size, limits) }),
    };
  } catch {
    // An old commit may be gone from the repo.
    return null;
  }
}
