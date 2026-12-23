/*
 * The solutions for what the crew could not solve: which ones are open, what a person chose, which jobs an approval becomes, and
 * the marks for the reports. Nothing in here talks to a person or to a model. The approve command only asks and prints.
 */
import { findCause, isUnsolved } from "./cause.ts";
import type { CheckpointStore, JobRecord } from "./checkpoint-store.ts";
import type { Choices, SavedChoice } from "./choices.ts";
import { approvedUpdateJob, levelOf, newRangeOf, parseVersion, updateJobId } from "./dependency-scout.ts";
import { plainOrder } from "./foreman.ts";
import { GitHubRefusal, type PullRequest } from "./github.ts";
import { groupJob } from "./groups.ts";
import { isGroup, isPair, updatesOf, type Job, type JobState, type PackageUpdate } from "./job.ts";
import { readMarks, saveMarks, type Marks, type ProblemMark, type PullMark, type UndoneQuestion } from "./marks.ts";
import { askAgain, tellProblem, tellSolution } from "./not-solved.ts";
import { chainsOf, hintFrom, isBroken, isNewer, isSameWork, nextId, problemOf, publishedIn, type Chain, type Published } from "./rebuild.ts";
import { describeChange } from "./sentences.ts";
import { nameJob } from "./simple-words.ts";
import { isSameSolution, solutionKey, type Again, type Approved, type Solution } from "./solution.ts";
import type { Look, Release, Standing } from "./still-there.ts";
import type { StepLog } from "./step-log.ts";
import { isCommitId, type BaseChange } from "./undone.ts";
import { finalStateOf } from "./workflow.ts";

const LOGGED = { jobId: "approvals", step: "approvals", attempt: 1 } as const;

/** What a person can answer. Only the first two are an approval. */
export type Choice = "now" | "next" | "later" | "no";

/** A solution that waits for an answer, or one whose approval was not used yet. */
export interface OpenSolution {
  key: string;
  /** The saved result of the job that failed. */
  state: JobState;
  solution: Solution;
  /** False if nobody could check now whether the problem is still there. */
  isSure: boolean;
  /** Open pull requests of other people that change the same package. */
  pulls: number[];
  /** An earlier answer that is not used yet. */
  chosen: "now" | "next" | undefined;
  base: string | null;
  /** The version in the lockfile of the other package that an update needs. */
  installed?: string;
  /** Set for a change that worked and that a person undid. It is no failure, so it has words of its own. */
  undone?: Omit<UndoneQuestion, "key" | "advice">;
}

/** A merged change that a person undid, for one piece of work: a package, or the issues of one rule in one file. */
export interface UndoneWork {
  job: Job;
  at: string;
}

interface FoundUndone extends UndoneWork {
  key: string;
  /** The job that was merged. It can hold more packages than this one. */
  state: JobState;
  solution: Again;
  isSure: boolean;
  /** The commit of the merge. */
  commit: string;
}

/** A question that waits for a person, from the saved files alone. */
export interface KnownCard {
  /** The key of the answer. */
  key: string;
  /** Every job of the row, so that a page of any shift finds it. */
  jobIds: string[];
  title: string;
  problem: string;
  suggestion: string;
  risk: string;
  advice: "choose" | "approved";
  /** Set for a change that a person undid: its address on GitHub. */
  undone?: string;
}

export interface Listing {
  open: OpenSolution[];
  /** Jobs whose problem was solved by someone else since the last check. */
  solved: Job[];
  /** Saved answers that cannot be read, so that they count as none. */
  damaged: number;
}

/** Why an approved solution is not started now. */
export type Waiting = "solved" | "not known" | "pull request" | "changed";

export interface ApprovedPlan {
  jobs: Job[];
  /** Work whose approval waits, so that no other job does it meanwhile. */
  holding: Job[];
  waiting: { key: string; job: Job; why: Waiting }[];
}

export interface PlanLimits {
  /** Takes only the solutions that a person chose for now. */
  onlyNow?: boolean;
  /** Leaves an answer that was given after this for the next shift. */
  before?: Date;
}

export interface Approvals {
  /** Every open solution, checked on the newest base commit. */
  list(): Promise<Listing>;
  /** The open solutions as the newest marks know them. It asks no service. */
  known(): Promise<KnownCard[]>;
  /** Saves an answer. "later" takes back an earlier one. */
  save(open: OpenSolution, choice: Choice, despite?: readonly number[]): Promise<void>;
  /** The jobs that the saved approvals become on this base commit, or on the newest one. */
  plan(base: string | undefined, limits?: PlanLimits): Promise<ApprovedPlan>;
  /** Looks again right before a planned job starts: the job from the newest base commit, or why it must not start. */
  confirm(job: Job, limits?: PlanLimits): Promise<Job | Waiting>;
  /** The work of an approved job once more, whose pull request conflicts. The approval still holds, because the solution is the same. */
  remake(job: Job, base: string): Promise<Job | "fixed" | "unknown" | { why: string }>;
  /** Work that a person undid on this base commit, which nothing may do again by itself. */
  undone(base: string): Promise<UndoneWork[]>;
  /** Checks everything that the reports name, and saves the marks. */
  refresh(seen?: SeenPulls): Promise<Marks>;
}

/** Pull requests that only the saved facts of earlier shifts name, and which one replaced which. */
export interface SeenPulls {
  numbers: readonly number[];
  replaced: ReadonlyMap<number, number>;
}

export interface ApprovalsOptions {
  checkpoints: Pick<CheckpointStore, "list" | "damaged">;
  choices: Choices;
  stateFolder: string;
  /** The fork, as `owner/name`, for the links. */
  githubRepo: string;
  /** The usual time limit of the tests. */
  testTimeLimitSeconds: number;
  /** A new look at the newest base commit, or at the given one. */
  look: (base?: string) => Look;
  now: () => Date;
  log: StepLog;
}

type Resolved = { solution: Solution; said?: NonNullable<Approved["said"]> } | "none" | "retry" | "not known";

/** What is known about one row of jobs for the same work. */
interface Assessed {
  chain: Chain;
  /** The work that failed. A pair of packages stands for the update that needed the other one. */
  problem: Job;
  mark: ProblemMark;
  state?: JobState;
  said?: NonNullable<Approved["said"]>;
  key?: string;
}

const latestState = (chain: Chain): JobState | undefined => finalStateOf(chain.at(-1)!.checkpoint);

/** Whether a job of this row already used the solution. More time is given only once, whatever the settings say now. */
const wasUsed = (chain: Chain, solution: Solution): boolean => chain.some(({ job: { approved } }) => approved !== undefined
  && (isSameSolution(approved.solution, solution) || (approved.solution.kind === "time" && solution.kind === "time")));

const namesOf = (problem: Job, solution: Solution | undefined): string[] =>
  (solution?.kind === "together" ? solution.packages.map(({ name }) => name) : updatesOf(problem).map(({ name }) => name));

function markOf({ isMerged, isOpen }: PullRequest, by: number | undefined): PullMark {
  if (isMerged || isOpen) {
    return { is: isMerged ? "merged" : "open" };
  }
  return by === undefined ? { is: "closed" } : { is: "replaced", by };
}

/** The newest release of the oldest major version that fits. */
function newestFitting(releases: readonly Release[], installed: string, least: string): Release | undefined {
  const major = parseVersion(least)!.numbers[0];
  const fitting = releases.filter(({ version }) => parseVersion(version)?.numbers[0] === major
    && levelOf(version, least) === undefined && levelOf(installed, version) !== undefined);
  return fitting.reduce<Release | undefined>((best, one) => (best === undefined || levelOf(best.version, one.version) !== undefined ? one : best), undefined);
}

/** The pieces of work of a merged job. The packages of a group are asked about one by one, but a pair only fits together. */
function worksOf(job: Job): { job: Job; name?: string }[] {
  if (!isGroup(job)) {
    return [{ job }];
  }
  return updatesOf(job).map((update) => ({
    name: update.name,
    job: approvedUpdateJob(update) ?? { id: updateJobId(update.name, update.to, update.place), title: `Update ${update.name} from ${update.from} to ${update.to}`, instructions: "", package: update },
  }));
}

/** The merge commits of the crew's own jobs by the number of the pull request, and what to call a change on the base branch. */
function readMergesOf(published: readonly Published[]): { commitOf: ReadonlyMap<number, string>; nameOf: (change: BaseChange) => string } {
  const names = new Map(published.map(({ job, prNumber }) => [prNumber, nameJob(job)]));
  const commitOf = new Map<number, string>();
  const byCommit = new Map<string, number>();
  for (const { mergeCommit, prNumber } of published) {
    if (isCommitId(mergeCommit)) {
      commitOf.set(prNumber, mergeCommit);
      byCommit.set(mergeCommit, prNumber);
    }
  }
  const nameOf = ({ commit, number }: BaseChange): string => {
    const own = byCommit.get(commit) ?? number;
    return own === undefined ? "A change without a pull request" : names.get(own) ?? `Pull request ${own}`;
  };
  return { commitOf, nameOf };
}

export function createApprovals(options: ApprovalsOptions): Approvals {
  const { checkpoints, choices, stateFolder, githubRepo, testTimeLimitSeconds, look: newLook, now, log } = options;
  /** The two updates of a pair. A version that a person already approved stays, as long as it still fits. */
  const resolvePair = async (update: PackageUpdate, { name, least }: { name: string; least: string }, look: Look, approved: Solution | undefined): Promise<Resolved> => {
    const [one, other] = [await look.direct(update.name), await look.direct(name)];
    if (one?.installed === undefined || other?.installed === undefined) {
      return "none";
    }
    const level = levelOf(one.installed, update.to);
    if (levelOf(other.installed, least) === undefined) {
      return "retry";
    }
    if (level === undefined || newRangeOf(one.range, update.to) === undefined || newRangeOf(other.range, least) === undefined) {
      return "none";
    }
    const releases = await look.releases(name);
    const chosen = approved?.kind === "together" ? approved.packages.find((one_) => one_.name === name)?.to : undefined;
    const best = newestFitting(releases.filter(({ version }) => version === chosen), other.installed, least) ?? newestFitting(releases, other.installed, least);
    if (best === undefined) {
      return "none";
    }
    return {
      solution: {
        kind: "together", packages: [
          { name: update.name, from: one.installed, to: update.to, level },
          { name, from: other.installed, to: best.version, level: levelOf(other.installed, best.version)! },
        ],
      },
    };
  };

  const resolve = async (state: JobState, look: Look, approved: Solution | undefined): Promise<Resolved> => {
    const { suggestion } = findCause(state, testTimeLimitSeconds);
    // The other solutions are for the update alone, which is known not to fit without the other package.
    if (suggestion === undefined || isPair(state.job)) {
      return "none";
    }
    if (suggestion.kind === "rule") {
      const { rule, said } = suggestion;
      return { solution: { kind: "rule", rule }, ...(said === undefined ? {} : { said }) };
    }
    if (suggestion.kind === "time") {
      return { solution: suggestion };
    }
    const { package: change } = state.job;
    try {
      return change?.kind === "update" ? await resolvePair(change, suggestion.needed, look, approved) : "none";
    } catch {
      return "not known";
    }
  };

  /** What the newest pull request of a row says about it, or undefined if the last job counts. */
  const markFromPull = async (chain: Chain, look: Look): Promise<ProblemMark | undefined> => {
    const newest = publishedIn(chain).at(-1);
    if (newest === undefined) {
      return undefined;
    }
    let isMerged = newest.outcome === "merged";
    if (!isMerged) {
      try {
        const pr = await look.pull(newest.prNumber);
        if (!pr.isMerged) {
          return pr.isOpen ? { is: "pull", pull: newest.prNumber, advice: "none" } : { is: "closed", advice: "none" };
        }
        isMerged = true;
      } catch {
        return { is: "not known", advice: "none" };
      }
    }
    // A merge did that work, so only a job after it can have a problem of its own.
    return latestState(chain)?.prNumber === null ? undefined : { is: "not known", advice: "none" };
  };

  /** The solution of a row whose last job failed. `isLast` marks one that is only the last known, because npm did not answer now. */
  const findSolution = async (
    chain: Chain, state: JobState, look: Look, saved: readonly SavedChoice[], before: ProblemMark | undefined,
  ): Promise<{ solution: Solution; said?: NonNullable<Approved["said"]> | undefined; isLast: boolean } | "none" | "retry" | "not known"> => {
    const pending = saved.find(({ jobId, choice }) => jobId === state.job.id && choice !== "no");
    const resolved = await resolve(state, look, pending?.solution);
    const last = resolved === "not known" ? before?.solution : undefined;
    if (typeof resolved === "string" && last === undefined) {
      return resolved;
    }
    // It can still be shown and chosen. It is worked out again before it starts.
    const found = typeof resolved === "string" ? { solution: last!, isLast: true } : { ...resolved, isLast: false };
    return wasUsed(chain, found.solution) ? "none" : found;
  };

  /** The lockfile's version of the other package that this failed update needs, if npm named one. */
  const findInstalled = async (state: JobState, look: Look): Promise<{ installed?: string }> => {
    const { suggestion } = findCause(state, testTimeLimitSeconds);
    if (suggestion?.kind !== "together") {
      return {};
    }
    const locked = (await look.direct(suggestion.needed.name).catch(() => undefined))?.locked;
    return locked === undefined || levelOf(locked, suggestion.needed.least) === undefined ? {} : { installed: locked };
  };

  /** What a saved answer means for the solution. A "no" holds only for the same base commit. */
  const adviceFrom = async (answer: SavedChoice | undefined, look: Look): Promise<"approved" | "refused" | "choose"> => {
    if (answer === undefined) {
      return "choose";
    }
    if (answer.choice !== "no") {
      return "approved";
    }
    const base = await look.base().catch(() => undefined);
    return base === undefined || answer.base === base ? "refused" : "choose";
  };

  const assess = async (chain: Chain, chains: readonly Chain[], look: Look, saved: readonly SavedChoice[], before: ProblemMark | undefined): Promise<Assessed> => {
    const problem = problemOf(chain);
    const state = latestState(chain);
    const about = { chain, problem, ...(state === undefined ? {} : { state }) };
    const standing = await look.standing(problem);
    if (standing === "solved") {
      return { ...about, mark: { is: "solved", advice: "none" } };
    }
    if (state === undefined) {
      return { ...about, mark: { is: "working", advice: "none" } };
    }
    const fromPull = await markFromPull(chain, look);
    if (fromPull !== undefined) {
      return { ...about, mark: fromPull };
    }
    if (chains.some((other) => other !== chain && isNewer(problemOf(other), problem))) {
      return { ...about, mark: { is: "newer", advice: "none" } };
    }
    const failed = { ...(state.job.approved === undefined ? {} : { hasFailed: true as const }), ...(await findInstalled(state, look)) };
    const found = await findSolution(chain, state, look, saved, before);
    if (typeof found === "string") {
      return { ...about, mark: { is: standing, advice: found, ...failed } };
    }
    const { solution, said, isLast } = found;
    const key = solutionKey(state.job.id, solution);
    const advice = await adviceFrom(saved.find((one) => one.key === key), look);
    return { ...about, key, ...(said === undefined ? {} : { said }), mark: { is: isLast ? "not known" : standing, advice, solution, ...failed } };
  };

  /** The rows with work that ended without a pull request, and all others. A job that nobody can read may belong to a row, which is then left alone. */
  const readChains = async (): Promise<{ records: JobRecord[]; chains: Chain[]; unsolved: Chain[] }> => {
    const records = await checkpoints.list();
    const damaged = await checkpoints.damaged();
    const chains = chainsOf(records);
    const hasProblem = (chain: Chain): boolean => chain.some(({ checkpoint }) => {
      const state = finalStateOf(checkpoint);
      return state !== undefined && isUnsolved(state);
    });
    return { records, chains, unsolved: chains.filter((chain) => hasProblem(chain) && !isBroken(chain, damaged)) };
  };

  const endAnswers = async (jobId: string, saved: readonly SavedChoice[]): Promise<void> => {
    for (const { key } of saved.filter((one) => one.jobId === jobId)) {
      await choices.remove(key);
    }
  };

  const workOf = async (problem: Job, solution: Solution, look: Look): Promise<Job | undefined> => {
    const { package: change } = problem;
    if (solution.kind === "together") {
      const members = await Promise.all(solution.packages.map(async ({ name, to }) => {
        const found = await look.direct(name);
        const level = found?.installed === undefined ? undefined : levelOf(found.installed, to);
        const releases = await look.releases(name).catch(() => []);
        const own = updatesOf(problem).find((update) => update.name === name);
        return found?.installed === undefined || level === undefined ? undefined : approvedUpdateJob({
          kind: "update", name, from: found.installed, to, range: found.range, level, vulnerability: own?.vulnerability ?? null,
          releasedAt: own?.releasedAt ?? releases.find(({ version }) => version === to)?.releasedAt ?? null,
        });
      }));
      return members.every((one) => one !== undefined) ? groupJob(members) : undefined;
    }
    if (change?.kind === "update" && change.place !== undefined) {
      return approvedUpdateJob(change);
    }
    if (change?.kind === "update") {
      const found = await look.direct(change.name);
      const level = found?.installed === undefined ? undefined : levelOf(found.installed, change.to);
      return found?.installed === undefined || level === undefined ? undefined : approvedUpdateJob({ ...change, from: found.installed, range: found.range, level });
    }
    if (change !== undefined) {
      const { id, title, instructions } = problem;
      return { id, title, instructions, package: change };
    }
    const job = await look.debtJob(problem);
    return job && { ...job, ...(problem.risky === true ? { risky: true } : {}) };
  };

  /** Whether a new pull request of a person changes the same package, or nobody can say. */
  const whyPeople = async (problem: Job, choice: SavedChoice, look: Look): Promise<Waiting | undefined> => {
    const names = namesOf(problem, choice.solution);
    try {
      return (await look.pullsOfPeople(names)).every((number) => choice.despite.includes(number)) ? undefined : "pull request";
    } catch {
      return "not known";
    }
  };

  const tryJob = async ({ chain, problem, state, said, key }: Assessed, choice: SavedChoice, records: readonly JobRecord[], look: Look): Promise<Job | Waiting> => {
    const why = await whyPeople(problem, choice, look);
    if (why !== undefined) {
      return why;
    }
    const work = await workOf(problem, choice.solution, look).catch(() => undefined);
    if (work === undefined || key === undefined || state === undefined) {
      return "not known";
    }
    const approved: Approved = { key, solution: choice.solution, ...(said === undefined ? {} : { said }) };
    return { ...work, mayMergeAlone: false, id: nextId(chain, records), repeats: { jobId: state.job.id, baseCommit: await look.base() }, ...hintFrom(chain), approved };
  };

  /** The commit of a merge, whoever merged it, or nothing if there is none or nobody can say. */
  const mergeCommitOf = async ({ outcome, mergeCommit, prNumber }: Published, marks: Marks | undefined, look: Look): Promise<string | null | undefined> => {
    if (outcome === "merged") {
      return mergeCommit;
    }
    const known = marks?.pulls[prNumber]?.commit;
    return known ?? look.pull(prNumber).then((pr) => (pr.isMerged ? pr.mergeCommit : null), () => undefined);
  };

  /** Every merge of the crew's work that a person undid, the newest first. A later merge of the same work has the last word. */
  const findUndone = async (chains: readonly Chain[], look: Look): Promise<FoundUndone[]> => {
    const history = await look.history();
    const marks = await readMarks(stateFolder);
    const found: FoundUndone[] = [];
    const seen: Job[] = [];
    for (const state of chains.flatMap(publishedIn).toSorted((one, other) => other.prNumber - one.prNumber)) {
      const commit = await mergeCommitOf(state, marks, look);
      if (!isCommitId(commit)) {
        continue;
      }
      const undo = await history.undoOf(commit, state.prNumber);
      for (const { job, name } of worksOf(state.job).filter((work) => !seen.some((one) => isSameWork(one, work.job, true)))) {
        seen.push(job);
        if (undo !== undefined) {
          const solution: Again = { kind: "again", undo: undo.commit, at: undo.at, ...(name === undefined ? {} : { package: name }) };
          found.push({ job, at: undo.at, key: solutionKey(state.job.id, solution), state, solution, isSure: undo.isSure, commit });
        }
      }
    }
    return found;
  };

  /** The undone work that could be done again now and that nobody has decided about for good. */
  const openUndone = async (
    chains: readonly Chain[], records: readonly JobRecord[], look: Look, saved: readonly SavedChoice[],
  ): Promise<{ one: FoundUndone; standing: Standing; choice: SavedChoice["choice"] | undefined }[]> => {
    const open: { one: FoundUndone; standing: Standing; choice: SavedChoice["choice"] | undefined }[] = [];
    for (const one of await findUndone(chains, look)) {
      const choice = saved.find(({ key }) => key === one.key)?.choice;
      // A yes counts once, a no for good, and a newer version is work of its own.
      const isOver = choice === "no" || records.some(({ job }) => job.approved?.key === one.key) || chains.some((chain) => isNewer(problemOf(chain), one.job));
      const standing = isOver ? "solved" : await look.standing(one.job);
      if (standing !== "solved") {
        open.push({ one, standing, choice });
      }
    }
    return open;
  };

  const questionOf = ({ job, at, isSure, commit }: FoundUndone): Omit<UndoneQuestion, "key" | "advice"> =>
    ({ title: nameJob(job), what: describeChange(job).what, link: `https://github.com/${githubRepo}/commit/${commit}`, at, isSure });

  /** The job that makes an undone change once more, or why there is none now. */
  const planAgain = async (choice: SavedChoice, found: FoundUndone | undefined, chains: readonly Chain[], records: readonly JobRecord[], look: Look): Promise<Job | Waiting> => {
    const standing = found === undefined ? undefined : await look.standing(found.job);
    if (found === undefined || standing === "solved") {
      await choices.remove(choice.key);
      return found === undefined ? "changed" : "solved";
    }
    const why = standing === "there" ? await whyPeople(found.job, choice, look) : "not known";
    if (why !== undefined) {
      return why;
    }
    const { solution: before } = found.state.job.approved ?? {};
    const work = await workOf(found.job, isPair(found.state.job) && before !== undefined ? before : choice.solution, look).catch(() => undefined);
    if (work === undefined) {
      return "not known";
    }
    const chain = chains.find((one) => one.some(({ job }) => !isGroup(job) && isSameWork(job, found.job, true)));
    const place = chain === undefined
      ? { id: work.id }
      : { id: nextId(chain, records), repeats: { jobId: chain.at(-1)!.job.id, baseCommit: await look.base() } };
    return { ...work, mayMergeAlone: false, ...place, approved: { key: choice.key, solution: choice.solution } };
  };

  /** The job of an approval, or why there is none now. An approval that no longer fits anything ends here. */
  const planOne = async (choice: SavedChoice, assessed: Assessed, records: readonly JobRecord[], look: Look): Promise<Job | Waiting> => {
    const { mark, key } = assessed;
    if (mark.is !== "solved" && (mark.is === "not known" || mark.advice === "not known")) {
      return "not known";
    }
    if (mark.is === "solved" || key !== choice.key) {
      await choices.remove(choice.key);
      return mark.is === "solved" ? "solved" : "changed";
    }
    return tryJob(assessed, choice, records, look);
  };

  const isDue = ({ choice, at }: SavedChoice, { onlyNow = false, before }: PlanLimits): boolean => {
    const isWanted = onlyNow ? choice === "now" : choice !== "no";
    return isWanted && (before === undefined || Date.parse(at) <= before.getTime());
  };

  const plan = async (base: string | undefined, limits: PlanLimits = {}): Promise<ApprovedPlan> => {
    const { choices: saved } = await choices.read();
    const pending = saved.filter((choice) => isDue(choice, limits));
    const result: ApprovedPlan = { jobs: [], holding: [], waiting: [] };
    if (pending.length === 0) {
      return result;
    }
    const { records, chains, unsolved } = await readChains();
    const look = newLook(base);
    const marks = await readMarks(stateFolder);
    const isAgain = ({ solution }: SavedChoice): boolean => solution.kind === "again";
    const undone = pending.some(isAgain) ? await findUndone(chains, look).catch(() => undefined) : [];
    for (const choice of pending.filter(isAgain)) {
      if (records.some(({ job }) => job.approved?.key === choice.key)) {
        await choices.remove(choice.key);
        continue;
      }
      const found = undone?.find(({ key }) => key === choice.key);
      const job = undone === undefined ? "not known" : await planAgain(choice, found, chains, records, look);
      if (typeof job !== "string") {
        result.jobs.push(job);
        continue;
      }
      const problem = found?.job ?? records.find((record) => record.job.id === choice.jobId)?.job;
      if (problem !== undefined) {
        result.waiting.push({ key: choice.key, job: problem, why: job });
        result.holding.push(...(job === "solved" || job === "changed" ? [] : [problem]));
      }
    }
    for (const choice of pending.filter((one) => !isAgain(one))) {
      const chain = unsolved.find((one) => one.at(-1)!.job.id === choice.jobId);
      if (chain === undefined) {
        // Its job is saved already, or its work is in another row, so the approval is used up.
        if (records.some(({ job }) => job.approved?.key === choice.key)) {
          await choices.remove(choice.key);
        }
        continue;
      }
      const assessed = await assess(chain, chains, look, saved, marks?.problems[choice.jobId]);
      const { problem } = assessed;
      const job = await planOne(choice, assessed, records, look);
      if (typeof job !== "string") {
        result.jobs.push(job);
        continue;
      }
      result.waiting.push({ key: choice.key, job: problem, why: job });
      // The approval still stands, so nothing else may do the work meanwhile.
      result.holding.push(...(job === "solved" || job === "changed" ? [] : [problem]));
    }
    return { ...result, jobs: plainOrder(result.jobs) };
  };

  const remake: Approvals["remake"] = async (job, base) => {
    const { chains } = await readChains();
    const chain = chains.find((one) => one.some((record) => record.job.id === job.id));
    const { approved } = job;
    if (chain === undefined || approved === undefined) {
      return "unknown";
    }
    const look = newLook(base);
    const problem = problemOf(chain);
    const standing = await look.standing(problem);
    if (standing !== "there") {
      return standing === "solved" ? "fixed" : "unknown";
    }
    try {
      const work = await workOf(problem, approved.solution, look);
      return work === undefined ? { why: "the approved solution does not fit the project any more" } : { ...work, mayMergeAlone: false, approved, ...(job.undone === undefined ? {} : { undone: job.undone }) };
    } catch {
      return "unknown";
    }
  };

  /** Whether a merge was undone since then, and which later merges changed the same files. What cannot be read now stays as it was. */
  const markMerge = async (number: number, commit: string | null | undefined, last: PullMark | undefined, look: Look, nameOf: (change: BaseChange) => string): Promise<PullMark> => {
    const merged = { is: "merged", ...(isCommitId(commit) ? { commit } : {}) } as const;
    if (merged.commit === undefined) {
      return merged;
    }
    try {
      const history = await look.history();
      const undo = await history.undoOf(merged.commit, number);
      const later = [...new Set((await history.laterThan(merged.commit)).map(nameOf))];
      return { ...merged, ...(undo?.isSure === true ? { undone: undo.at } : {}), ...(later.length === 0 ? {} : { later }) };
    } catch {
      return { ...merged, ...(last?.undone === undefined ? {} : { undone: last.undone }), ...(last?.later === undefined ? {} : { later: last.later }) };
    }
  };

  /** What became of each pull request. Once GitHub does not answer, the others are not asked about, and the last answers stay. */
  const markPulls = async (chains: readonly Chain[], seen: SeenPulls, earlier: Marks | undefined, look: Look): Promise<{ pulls: Marks["pulls"]; isReached: boolean }> => {
    const published = chains.flatMap(publishedIn);
    const replaced = new Map([...seen.replaced, ...published.flatMap(({ job, prNumber }): [number, number][] => (job.replaces === undefined ? [] : [[job.replaces.number, prNumber]]))]);
    const numbers = [...new Set([...published.map(({ prNumber }) => prNumber), ...seen.numbers, ...Object.keys(earlier?.pulls ?? {}).map(Number)])];
    const pulls: Marks["pulls"] = {};
    let isReached = true;
    const { commitOf, nameOf } = readMergesOf(published);
    for (const number of numbers.toSorted((one, other) => one - other)) {
      const last = earlier?.pulls[number];
      // GitHub never takes a merge back. Only a later change can undo it.
      const isMerged = last?.is === "merged" || commitOf.has(number);
      const merge = last?.commit ?? commitOf.get(number);
      let mark: PullMark | undefined;
      try {
        const pr = isReached && merge === undefined ? await look.pull(number) : undefined;
        mark = isMerged || pr?.isMerged === true
          ? await markMerge(number, merge ?? pr?.mergeCommit, last, look, nameOf)
          : pr && markOf(pr, replaced.get(number));
      } catch (error) {
        isReached = error instanceof GitHubRefusal;
      }
      const known = mark ?? (last && { ...last, isOld: true as const });
      if (known !== undefined) {
        pulls[number] = known;
      }
    }
    return { pulls, isReached };
  };

  /** What is not known now keeps its last mark, but never the last word about what a person chose. */
  const keepLast = ({ mark, key }: Assessed, last: ProblemMark | undefined): ProblemMark => {
    if (mark.is !== "not known" || last === undefined || last.is === "not known") {
      return mark;
    }
    return { ...last, ...(key === undefined ? {} : { advice: mark.advice }), isOld: true };
  };

  return {
    async list() {
      const { records, chains, unsolved } = await readChains();
      const { choices: saved, damaged } = await choices.read();
      const marks = await readMarks(stateFolder);
      const look = newLook();
      const base = await look.base().catch(() => marks?.base ?? null);
      const result: Listing = { open: [], solved: [], damaged };
      for (const chain of unsolved) {
        const { id } = chain.at(-1)!.job;
        const last = marks?.problems[id];
        const assessed = await assess(chain, chains, look, saved, last);
        const { mark, problem, state, key } = assessed;
        if (mark.is === "solved") {
          await endAnswers(id, saved);
          result.solved.push(...(last?.is === "solved" ? [] : [problem]));
        } else if ((mark.advice === "choose" || mark.advice === "approved") && mark.solution !== undefined && key !== undefined && state !== undefined) {
          const { solution } = mark;
          const pulls = await look.pullsOfPeople(namesOf(problem, solution)).catch(() => undefined);
          const chosen = saved.find((one) => one.key === key)?.choice;
          result.open.push({
            key, state, solution, isSure: mark.is === "there" && pulls !== undefined, pulls: pulls ?? [], chosen: chosen === "no" ? undefined : chosen, base,
            ...(mark.installed === undefined ? {} : { installed: mark.installed }),
          });
        }
      }
      for (const { one, standing, choice } of await openUndone(chains, records, look, saved).catch(() => [])) {
        const pulls = await look.pullsOfPeople(namesOf(one.job, one.solution)).catch(() => undefined);
        result.open.push({
          key: one.key, state: one.state, solution: one.solution, isSure: standing === "there" && pulls !== undefined, pulls: pulls ?? [],
          chosen: choice === "no" ? undefined : choice, base, undone: questionOf(one),
        });
      }
      return result;
    },

    async known() {
      const marks = await readMarks(stateFolder);
      const { chains, unsolved } = await readChains();
      const { choices: saved } = await choices.read();
      const problems = unsolved.flatMap((chain): KnownCard[] => {
        const { id } = chain.at(-1)!.job;
        const [mark, state] = [marks?.problems[id], latestState(chain)];
        if (state === undefined || mark?.solution === undefined || (mark.advice !== "choose" && mark.advice !== "approved") || (mark.is !== "there" && mark.is !== "not known")) {
          return [];
        }
        const key = solutionKey(id, mark.solution);
        // An answer that was just given is newer than the marks.
        const answer = saved.find((one) => one.key === key)?.choice;
        return answer === "no" ? [] : [{
          key, jobIds: chain.map(({ job }) => job.id), title: nameJob(state.job), problem: tellProblem(state, mark.installed), ...tellSolution(mark.solution), advice: answer === undefined ? "choose" : "approved",
        }];
      });
      const undone = (marks?.undone ?? []).flatMap((one): KnownCard[] => {
        const answer = saved.find(({ key }) => key === one.key)?.choice;
        const { risk } = tellSolution({ kind: "again", undo: "", at: one.at });
        const isUsed = chains.some((chain) => chain.some(({ job }) => job.approved?.key === one.key));
        return answer === "no" || isUsed ? [] : [{
          key: one.key, jobIds: [], title: one.title, problem: askAgain(one, one.isSure), suggestion: `What it changes: ${one.what}`, risk, advice: answer === undefined ? "choose" : "approved", undone: one.link,
        }];
      });
      return [...problems, ...undone];
    },

    async save({ key, state, solution, base }, choice, despite = []) {
      const about = { key, jobId: state.job.id, solution };
      if (choice === "later") {
        await choices.remove(key);
      } else {
        await choices.save({ version: 1, ...about, choice, base, despite: [...despite], at: now().toISOString() });
      }
      await log.write({ ...LOGGED, event: "approved", detail: `a person answered "${choice}" to the solution for job ${state.job.id}`, data: { ...about, choice } });
    },

    plan,

    async confirm(job, limits) {
      if (job.replaces !== undefined) {
        const look = newLook();
        const base = await look.base().catch(() => undefined);
        const again = base === undefined ? "unknown" : await remake({ ...job, id: job.replaces.jobId }, base);
        if (typeof again === "string") {
          return again === "fixed" ? "solved" : "not known";
        }
        return "why" in again ? "changed" : job;
      }
      const { jobs, waiting } = await plan(undefined, limits);
      return jobs.find((one) => one.id === job.id && one.approved?.key === job.approved?.key) ?? waiting.find(({ key }) => key === job.approved?.key)?.why ?? "changed";
    },

    remake,

    undone: async (base) => findUndone((await readChains()).chains, newLook(base)),

    async refresh(seen) {
      const { records, chains, unsolved } = await readChains();
      const { choices: saved } = await choices.read();
      const earlier = await readMarks(stateFolder);
      const look = newLook();
      const base = await look.base().catch(() => undefined);
      const { pulls, isReached } = await markPulls(chains, seen ?? { numbers: [], replaced: new Map() }, earlier, look);
      const problems: Marks["problems"] = { ...earlier?.problems };
      for (const chain of unsolved) {
        const { id } = chain.at(-1)!.job;
        const mark = keepLast(await assess(chain, chains, look, saved, earlier?.problems[id]), earlier?.problems[id]);
        if (mark.is === "solved" && mark.isOld !== true) {
          await endAnswers(id, saved);
        }
        for (const { job } of chain) {
          problems[job.id] = mark;
        }
      }
      const undone = await openUndone(chains, records, look, saved).then(
        (open) => open.map(({ one, choice }): UndoneQuestion => ({ key: one.key, ...questionOf(one), advice: choice === undefined ? "choose" : "approved" })),
        () => earlier?.undone ?? [],
      );
      const triedAt = now().toISOString();
      const isChecked = base !== undefined && isReached;
      const marks: Marks = {
        version: 1, checkedAt: isChecked ? triedAt : earlier?.checkedAt ?? null, triedAt, base: base ?? earlier?.base ?? null, pulls, problems, ...(undone.length === 0 ? {} : { undone }),
      };
      await saveMarks(stateFolder, marks);
      return marks;
    },
  };
}
