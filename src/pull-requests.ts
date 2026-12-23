import { PACKAGE_FILE } from "./change-policy.ts";
import { systemClock, type Clock } from "./clock.ts";
import { describeLimits, isSmall, type ChangeReader, type SizeLimits } from "./diff.ts";
import type { WaitForGate } from "./gate.ts";
import { GitHubRefusal, type CommitCheck, type GitHub, type PullRequest } from "./github.ts";
import type { Job } from "./job.ts";
import { lastLines } from "./outcome.ts";
import type { Change, ChecksResult, MergeResult, Parked, PublishResult, PullRequests } from "./ports.ts";
import { isCovered, isPartFile, NPM_PROJECT, type Project } from "./project.ts";
import type { Remote } from "./remote.ts";
import { whyReviewStops } from "./review.ts";
import { TemporaryProblem, type Patiently } from "./temporary-problem.ts";
import { codeBlock, safeTitle } from "./text.ts";
import { isCommitId } from "./undone.ts";
import { branchOf } from "./worktrees.ts";

const CHECKS_POLL_MS = 30_000;
const MERGEABLE_POLL_MS = 5_000;
const MERGEABLE_TRIES = 12;

export const READY = "ready, waiting for a person to merge";

export interface PullRequestOptions {
  github: GitHub;
  remote: Remote;
  changes: ChangeReader;
  waitForGate: WaitForGate;
  /** Reads the setting again, so that a job started earlier follows its current value. */
  readAutoMerge: () => Promise<boolean>;
  patiently: Patiently;
  /** The fork, as `owner/name`. */
  githubRepo: string;
  baseBranch: string;
  limits: SizeLimits;
  /** The longest wait for the gate and the other checks together. */
  gateTimeLimitSeconds: number;
  authorEmail: string;
  clock?: Clock;
  /** Without it, it is an npm project. */
  project?: Project;
}

/** An npm project keeps its own rules. In any other one, only package files of the job and files that the settings name as covered may be merged alone. */
function mayMergeFile(project: Project, { package: change }: Job, path: string): boolean {
  const place = change?.kind === "update" ? change.place : undefined;
  const part = project.parts.find(({ id, folder }) => id === place?.recipe && folder === place.folder);
  return isCovered(project, path) || (part !== undefined && isPartFile(part, path)) || (project.hasNpm && change !== undefined && place === undefined && PACKAGE_FILE.test(path));
}

function textFor(summary: string): string {
  return [
    "NightShift, an automated maintenance crew, made this pull request. Code wrote the text below, except for the words of the babysitter and the Skeptic, which are AI models and marked as such.",
    codeBlock(summary),
  ].join("\n\n");
}

function messageFor({ job, commit }: Change, number: number): string {
  return `NightShift made this change.\n\nNightShift-Job: ${job.id}\nNightShift-Commit: ${commit}\nNightShift-Pull-Request: ${number}\n`;
}

const describeCheck = ({ name, detail }: CommitCheck): string => `- ${name}: ${lastLines(detail, 20, 1_000)}`;

const sameName = (one: string | null, other: string): boolean => one?.toLowerCase() === other.toLowerCase();

export interface ExpectedPlace {
  /** The fork, as `owner/name`. */
  githubRepo: string;
  baseBranch: string;
}

/** Why a pull request is not the one this job may use, or undefined if it is. */
export function strangenessOf(pr: PullRequest, jobId: string, { githubRepo, baseBranch }: ExpectedPlace): string | undefined {
  const wrong = [
    ...(sameName(pr.baseRepo, githubRepo) ? [] : [`it belongs to ${pr.baseRepo}`]),
    ...(sameName(pr.headRepo, githubRepo) ? [] : [`its branch is in ${pr.headRepo ?? "a deleted repo"}`]),
    ...(pr.baseBranch === baseBranch ? [] : [`it targets ${pr.baseBranch}`]),
    ...(pr.headBranch === branchOf(jobId) ? [] : [`it comes from ${pr.headBranch}`]),
  ];
  return wrong.length === 0 ? undefined : `pull request ${pr.url} was left alone, because ${wrong.join(" and ")}`;
}

/** Reads the pull request of a job, or says why it is not the job's own. */
export async function readOwn(
  github: Pick<GitHub, "read">, number: number, jobId: string, place: ExpectedPlace,
): Promise<PullRequest | string> {
  const pr = await github.read(number);
  return strangenessOf(pr, jobId, place) ?? pr;
}

/** Gives GitHub some time to work out whether there is a conflict. If it needs longer, `mergeable` stays null. */
export async function readMergeable(read: () => Promise<PullRequest | string>, clock: Clock): Promise<PullRequest | string> {
  for (let attempt = 1; ; attempt += 1) {
    const pr = await read();
    if (typeof pr === "string" || !pr.isOpen || pr.mergeable !== null || attempt >= MERGEABLE_TRIES) {
      return pr;
    }
    await clock.sleep(MERGEABLE_POLL_MS);
  }
}

export function createPullRequests(options: PullRequestOptions): PullRequests {
  const { github, remote, changes, waitForGate, readAutoMerge, patiently, githubRepo, baseBranch, limits } = options;
  const { gateTimeLimitSeconds, authorEmail, clock = systemClock, project = NPM_PROJECT } = options;

  const parked = (reason: string, pullRequest?: PullRequest): Parked => ({
    status: "parked",
    reason,
    ...(pullRequest === undefined ? {} : { pullRequest: { number: pullRequest.number, url: pullRequest.url } }),
  });

  const place: ExpectedPlace = { githubRepo, baseBranch };
  const strangeness = (pr: PullRequest, job: Job): string | undefined => strangenessOf(pr, job.id, place);

  /** Never returns a pull request of another repo or branch, so nothing can be done to one. */
  const read = (number: number, job: Job): Promise<PullRequest | string> => readOwn(github, number, job.id, place);

  const pushAndOpen = async (
    { job, commit }: Change, previousCommit: string | null, summary: string, existing: PullRequest | undefined,
  ): Promise<PublishResult> => {
    const branch = branchOf(job.id);
    const head = await remote.headOf(branch);
    if (head !== undefined && head !== commit && head !== previousCommit) {
      return parked(`branch ${branch} on GitHub holds commit ${head}, which is not ours`, existing);
    }
    const refusal = head === commit ? undefined : await remote.push(commit, branch);
    if (refusal !== undefined) {
      return parked(`GitHub refused the push: ${refusal}`, existing);
    }
    if (existing !== undefined) {
      return { status: "published", pullRequest: { number: existing.number, url: existing.url } };
    }
    const opened = await github.open({ title: safeTitle(job.title), body: textFor(summary), branch, base: baseBranch });
    const strange = strangeness(opened, job);
    return strange === undefined ? { status: "published", pullRequest: { number: opened.number, url: opened.url } } : parked(strange);
  };

  /** Undefined while a check is still running. */
  const judgeOthers = (found: readonly CommitCheck[]): ChecksResult | undefined => {
    const failed = found.filter(({ state }) => state === "failed");
    if (failed.length > 0) {
      const reason = ["These GitHub checks failed:", ...failed.map(describeCheck)].join("\n");
      return { passed: false, reason, checks: { others: "failed" } };
    }
    const stuck = found.filter(({ state }) => state === "stuck");
    if (stuck.length > 0) {
      const reason = ["These GitHub checks ended without a result:", ...stuck.map(describeCheck)].join("\n");
      return { passed: false, isFinal: true, reason, checks: { others: "ended without a result" } };
    }
    return found.some(({ state }) => state === "running")
      ? undefined
      : { passed: true, checks: { others: found.length === 0 ? "there are none" : `${found.length} passed` } };
  };

  const waitForOthers = async (commit: string, deadline: number): Promise<ChecksResult> => {
    for (;;) {
      const found = await patiently(() => github.checks(commit));
      const verdict = judgeOthers(found);
      if (verdict !== undefined) {
        return verdict;
      }
      const left = deadline - clock.now().getTime();
      if (left <= 0) {
        const names = found.filter(({ state }) => state === "running").map(({ name }) => name).join(", ");
        const reason = `These GitHub checks gave no result within ${gateTimeLimitSeconds} seconds: ${names}`;
        return { passed: false, isFinal: true, reason, checks: { others: "no result in time" } };
      }
      await clock.sleep(Math.min(CHECKS_POLL_MS, left));
    }
  };

  /** The result if a person already decided, or if this is not our pull request. */
  const decidedByPerson = async (job: Job, number: number): Promise<ChecksResult | undefined> => {
    const pr = await patiently(() => read(number, job));
    if (typeof pr === "string") {
      return { passed: false, isFinal: true, reason: pr, checks: {} };
    }
    if (pr.isMerged) {
      return { passed: true, checks: { gate: "not waited for, because it was already merged" } };
    }
    return pr.isOpen ? undefined : { passed: false, isFinal: true, reason: "a person closed the pull request", checks: {} };
  };

  /** Also used after a crash or when a person merged it, so it only finishes what is left to do. */
  const finishMerged = async ({ job, commit }: Change, pr: PullRequest, wasMerged = false): Promise<MergeResult> => {
    const branch = branchOf(job.id);
    // A branch that moved on holds someone else's work.
    if ((await remote.headOf(branch)) === commit) {
      await remote.deleteBranch(branch);
    }
    const mergeCommit = pr.mergeCommit ?? "unknown";
    const undo = isCommitId(mergeCommit)
      ? `To undo it, run "git revert ${mergeCommit}" on an up to date ${baseBranch} and push that, or press Revert on ${pr.url}`
      : `To undo it, press Revert on ${pr.url}`;
    return { status: "merged", mergeCommit, undo, ...(wasMerged ? { wasMerged } : {}) };
  };

  /** Why the crew may not merge an open pull request, or undefined if it may. The setting is read last. */
  const whyNot = async (change: Change, pr: PullRequest): Promise<string | undefined> => {
    const { job, baseCommit, commit } = change;
    if (pr.headCommit !== commit) {
      return `the pull request now holds commit ${pr.headCommit}, not ${commit}, which was checked`;
    }
    if (pr.mergeable !== true) {
      return `the pull request has a conflict with ${baseBranch}`;
    }
    if (pr.isDraft) {
      return "a person made the pull request a draft";
    }
    const forbidden = await changes.forbidden(baseCommit, commit, job);
    if (forbidden !== undefined) {
      return `the change is not allowed: ${forbidden}`;
    }
    const stop = whyReviewStops(change);
    if (stop !== undefined) {
      return stop;
    }
    // A diff that cannot be read throws here, so it never merges.
    const size = await changes.size(baseCommit, commit);
    if (!(await readAutoMerge())) {
      return READY;
    }
    if (job.mayMergeAlone !== true) {
      return "a person must merge this kind of change";
    }
    const files = project.hasNpm && project.parts.length === 0 ? [] : await changes.files(baseCommit, commit);
    const uncovered = files.find(({ path }) => !mayMergeFile(project, job, path));
    if (uncovered !== undefined) {
      return `the settings do not say that the tests cover ${uncovered.path}`;
    }
    if (isSmall(size, limits)) {
      return undefined;
    }
    const limit = describeLimits(limits);
    return limit === undefined
      ? `a file that is not text was changed, so nobody can see what changed in it: ${size.binaryFiles.join(", ")}`
      : `the change is over the size limit of ${limit}`;
  };

  const mergeOnce = async (change: Change, number: number): Promise<MergeResult> => {
    const { job, commit } = change;
    const pr = await readMergeable(() => read(number, job), clock);
    if (typeof pr === "string") {
      return parked(pr);
    }
    if (pr.isOpen && pr.mergeable === null) {
      throw new TemporaryProblem("GitHub does not say yet whether the pull request has a conflict.");
    }
    if (pr.isMerged) {
      return finishMerged(change, pr, true);
    }
    if (!pr.isOpen) {
      return parked("a person closed the pull request", pr);
    }
    const reason = await whyNot(change, pr);
    if (reason !== undefined) {
      return parked(reason, pr);
    }
    let refusal = "";
    try {
      await github.merge({ number, commit, authorEmail, subject: safeTitle(job.title), body: messageFor(change, number) });
    } catch (error) {
      if (!(error instanceof GitHubRefusal)) {
        throw error;
      }
      refusal = error.message;
    }
    const after = await read(number, job);
    if (typeof after !== "string" && after.isMerged) {
      return finishMerged(change, after);
    }
    if (refusal !== "") {
      return parked(`GitHub refused the merge: ${refusal}`, pr);
    }
    throw new TemporaryProblem("GitHub does not show the merge yet.");
  };

  return {
    publish: (change, previousCommit, summary) => patiently(async () => {
      const { job } = change;
      const found = await github.find(branchOf(job.id));
      const ours = found.filter((pr) => strangeness(pr, job) === undefined);
      const existing = ours.find(({ isOpen }) => isOpen) ?? ours[0];
      if (existing === undefined && found.length > 0) {
        return parked(strangeness(found[0]!, job)!);
      }
      if (existing?.isMerged) {
        // Pushing now would bring back the deleted branch.
        return { status: "published", pullRequest: { number: existing.number, url: existing.url } };
      }
      if (existing !== undefined && !existing.isOpen) {
        return parked("a person closed the pull request", existing);
      }
      try {
        return await pushAndOpen(change, previousCommit, summary, existing);
      } catch (error) {
        if (error instanceof GitHubRefusal) {
          return parked(`GitHub refused the pull request: ${error.message}`, existing);
        }
        throw error;
      }
    }),

    async waitForChecks({ job, commit }, number) {
      const deadline = clock.now().getTime() + gateTimeLimitSeconds * 1_000;
      const decided = await decidedByPerson(job, number);
      if (decided !== undefined) {
        return decided;
      }
      const gate = await waitForGate(number, commit);
      if (!gate.passed) {
        // The gate may have gone quiet because a person merged or closed it meanwhile.
        const checks = { gate: gate.isFinal ? "no result in time" : "failed" };
        return (await decidedByPerson(job, number)) ?? { ...gate, checks };
      }
      const others = await waitForOthers(commit, deadline);
      return { ...others, checks: { gate: "passed", ...others.checks }, newIssues: gate.newIssues };
    },

    describe: ({ job, commit }, number, summary) => patiently(async () => {
      const pr = await read(number, job);
      const body = textFor(summary);
      if (typeof pr !== "string" && pr.isOpen && pr.headCommit === commit && pr.body !== body) {
        await github.describe(number, body);
      }
    }),

    merge: (change, number) => patiently(() => mergeOnce(change, number)),
  };
}
