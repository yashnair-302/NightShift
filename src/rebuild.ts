import { createHash } from "node:crypto";
import { readText, writeFileAtomic } from "./atomic-file.ts";
import type { CheckpointStore, DamagedJob, JobRecord } from "./checkpoint-store.ts";
import type { Clock } from "./clock.ts";
import type { DependencyScoutResult } from "./dependency-scout.ts";
import { GitHubRefusal, type GitHub, type PullRequest } from "./github.ts";
import { formGroups, groupJob, isDecided, isRejectedTwice, isSmallUpdate, versionsOf } from "./groups.ts";
import type { ApprovedPlan, Approvals, UndoneWork } from "./approvals.ts";
import { assertJobId, isGroup, isPair, packageKey, updatesOf, type EarlierTry, type Job, type JobState, type PackageUpdate, type ReplacedPull } from "./job.ts";
import { createPullList, type ListingGitHub, type PullList } from "./pull-list.ts";
import { readMergeable, readOwn, strangenessOf, type ExpectedPlace } from "./pull-requests.ts";
import { stepOf } from "./recipe-reader.ts";
import type { ScoutResult } from "./scout.ts";
import { SetupError } from "./setup-error.ts";
import { endsWork } from "./shift-over.ts";
import type { StepLog } from "./step-log.ts";
import type { Patiently } from "./temporary-problem.ts";
import { finalStateOf } from "./workflow.ts";

/** For the same work, counted from its latest merge on. A rebuild counts too. */
const MOST_JOBS = 3;
const LONGEST_ID = 100;
const HASH_LENGTH = 8;
/** A failure starts with what failed, and test output ends with why. */
const HINT_START = 500;
const HINT_END = 1_000;
const CLOSED_BY_PERSON = "a person closed its pull request, and a closed one stays closed";
const UNDONE_BY_PERSON = "a person undid this change, so it is only made again after a clear yes";
const LOGGED = { jobId: "rebuild", step: "rebuild", attempt: 1 } as const;

/** What the scouts found for one base commit. Undefined means that a scout has no result for it yet. */
export interface Found {
  debt: ScoutResult | undefined;
  deps: DependencyScoutResult | undefined;
}

/** What became of one conflicting or outdated pull request. The log keeps it for the report. */
export interface RebuildNews {
  /**
   * `planned`: a new job does its work again. `replaced`: the new pull request is good, so this one was closed.
   * `kept`: the new one is not good, so this one stays open. `fixed`: there is nothing left to do. `left`: no rebuild.
   */
  outcome: "planned" | "replaced" | "kept" | "fixed" | "left";
  number: number;
  /** The job that made it. */
  jobId: string;
  newJobId?: string;
  newNumber?: number;
  why?: string;
  /** Absent if it is about a conflict with the base branch. */
  because?: ReplacedPull["because"];
}

/** What became of a group of updates that did not pass. The log keeps it for the report. */
export interface SplitNews {
  /** `split`: each package gets a job of its own. `kept`: its pull request could not be closed, so it stays as it is. */
  outcome: "split" | "kept";
  jobId: string;
  title: string;
  packages: { name: string; from: string; to: string }[];
  why: string;
  /** Its pull request, if it had one. */
  number?: number;
}

/** Work that the scouts found, but that gets no job any more. */
export interface NeverAgain {
  id: string;
  title: string;
  why: string;
}

export interface RebuildPlan {
  /** The rebuilds that belong in the queue, the jobs that do the work of a finished job again, and the groups. */
  jobs: Job[];
  /** Jobs of the scouts whose work one of those does, or whose standing nobody knows, so that nothing is done twice. */
  covered: ReadonlySet<string>;
  neverAgain: NeverAgain[];
}

export interface Rebuilds {
  /** Looks at the crew's pull requests, once for each base commit unless something could not be decided yet. */
  plan(base: string, found: Found): Promise<RebuildPlan>;
  /**
   * Closes the pull requests whose replacement passed everything, and splits up the groups that did not pass. It is safe
   * to repeat at any time.
   */
  settle(): Promise<void>;
}

export interface RebuildOptions {
  checkpoints: Pick<CheckpointStore, "list" | "damaged">;
  github: Pick<GitHub, "read" | "comments" | "comment" | "close"> & ListingGitHub;
  place: ExpectedPlace;
  patiently: Patiently;
  clock: Clock;
  log: StepLog;
  /** Remembers which replaced pull requests need no look any more, and which groups were split up. */
  file: string;
  /** Whether a merge commit is in the history of a base commit. */
  contains: (commit: string, base: string) => Promise<boolean>;
  /** Whether small updates share one job. It only decides about new groups. */
  groupSmallUpdates?: boolean;
  /** Tells one shift from another, also after a restart: its start time. */
  shift?: string;
  /** The jobs of the queue, which still names the packages of a group whose own saved state cannot be read. */
  queuedJobs?: () => Promise<Job[]>;
  /** The solutions that a person approved for work that failed. */
  approvals?: Pick<Approvals, "plan" | "remake"> & Partial<Pick<Approvals, "undone">>;
}

/** What GitHub said about a pull request when this base commit was new. */
type Standing = { is: "open"; hasConflict: boolean | null; headCommit: string; url: string } | { is: "closed" } | { is: "merged"; commit: string | null };

export type Published = JobState & { prNumber: number };
/** A job and its rebuilds, the oldest first. */
export type Chain = JobRecord[];

/** The work that a row of jobs is about. A pair of packages stands for the update that needed the other one. */
export const problemOf = (chain: Chain): Job => (chain.findLast(({ job }) => !isPair(job)) ?? chain[0]!).job;

/** What `file` holds. */
interface Notes {
  /** Replaced pull requests that need no look any more. */
  settled: Set<number>;
  /** The latest jobs of the groups that were split up. */
  split: Set<string>;
  /** Group jobs that ended without a verdict about the change, and the shift that saw it first. */
  ended: Map<string, string>;
}

export function commentFor(number: number, because?: ReplacedPull["because"], hasMany = false): string {
  if (because === undefined) {
    return `Replaced by #${number}, because this one conflicted with the base branch.`;
  }
  return hasMany
    ? `Replaced by #${number}, which updates the same packages, at least one of them to a newer version.`
    : `Replaced by #${number}, which updates the same package to a newer version.`;
}

export const SPLIT_COMMENT = "Closed, because this group of updates was rejected on both tries. Each package gets a job of its own.";

/** `<first id>-r2` and so on. A first id that is too long is cut, and a hash keeps it apart from similar ones. */
export function rebuildId(firstId: string, number: number): string {
  const end = `-r${number}`;
  const hash = createHash("sha256").update(firstId).digest("hex").slice(0, HASH_LENGTH);
  const room = LONGEST_ID - end.length;
  const id = firstId.length <= room ? `${firstId}${end}` : `${firstId.slice(0, room - HASH_LENGTH - 1)}-${hash}${end}`;
  assertJobId(id);
  return id;
}

/** The id of the job whose work this one does again, for either reason. */
const earlierId = ({ replaces, repeats }: Job): string | undefined => replaces?.jobId ?? repeats?.jobId;
const numberIn = (id: string): number => Number(id.slice(id.lastIndexOf("-r") + 2));
const rebuildNumber = (job: Job): number => (earlierId(job) === undefined ? 1 : numberIn(job.id));

/** Whether a job of this chain is one of those whose saved state cannot be read, so that nobody knows how far it came. */
export function isBroken(chain: Chain, damaged: readonly DamagedJob[]): boolean {
  const first = chain[0]!.job;
  return damaged.some(({ jobId }) => {
    const number = numberIn(jobId);
    return chain.some(({ job }) => earlierId(job) === jobId) || (Number.isSafeInteger(number) && number > 1 && rebuildId(first.id, number) === jobId);
  });
}

/**
 * Whether two jobs are about the same file and rule or the same package; `exactly` also compares the new versions. For a
 * group, one package is enough.
 */
export function isSameWork(one: Job, other: Job, exactly: boolean): boolean {
  const [change, otherChange] = [one.package, other.package];
  if (change === undefined || otherChange === undefined) {
    return change === otherChange && one.file !== undefined && one.rule !== undefined && one.file === other.file && one.rule === other.rule;
  }
  const [updates, otherUpdates] = [updatesOf(one), updatesOf(other)];
  if (updates.length > 0 && otherUpdates.length > 0) {
    return updates.some((mine) => otherUpdates.some((update) => packageKey(update) === packageKey(mine) && (!exactly || update.to === mine.to)));
  }
  return change.kind === otherChange.kind && (!exactly || JSON.stringify(change) === JSON.stringify(otherChange));
}

/** The scouts' own jobs for the packages of a group. A major update never joins one. */
const membersIn = (group: Job, jobs: readonly Job[]): Job[] =>
  jobs.filter((job) => job.package?.kind === "update" && job.package.level !== "major" && isSameWork(group, job, false));

/** Whether a job updates a package of the other one to a newer version. */
export const isNewer = (job: Job, old: Job): boolean =>
  updatesOf(job).some((mine) => updatesOf(old).some((update) => packageKey(update) === packageKey(mine) && stepOf(update.to, mine.to) !== undefined));

/** Whether nothing is known now about any package of the place that an update is about. */
const isInPlace = ({ isWholePlace, place }: DependencyScoutResult["skipped"][number], update: PackageUpdate): boolean =>
  isWholePlace === true && update.place !== undefined && packageKey({ name: "", place: update.place }) === packageKey({ name: "", ...(place === undefined ? {} : { place }) });

/** The scouts' new job for the same work, that it is done already, why there is none, or that nobody knows yet. */
function findAgain(job: Job, { debt, deps }: Found): Job | "fixed" | "unknown" | { why: string } {
  const same = (other: Job): boolean => isSameWork(job, other, false);
  const { package: change, file, rule } = job;
  if (change !== undefined) {
    if (deps === undefined) {
      return "unknown";
    }
    const names = change.kind === "update" ? [packageKey(change)] : change.packages.map(({ name }) => name);
    const skipped = deps.skipped.find((one) => names.includes(packageKey(one)) || (change.kind === "update" && isInPlace(one, change)));
    const members = isGroup(job) ? membersIn(job, deps.jobs) : [];
    if (members.length > 0) {
      return groupJob(members);
    }
    return (isGroup(job) ? undefined : deps.jobs.find(same)) ?? (skipped === undefined ? "fixed" : { why: `the dependency scout skipped ${skipped.name}: ${skipped.reason}` });
  }
  if (file === undefined || rule === undefined) {
    return { why: "its job names no package and no file with a rule, so the scouts cannot find the same work again" };
  }
  if (debt === undefined) {
    return "unknown";
  }
  const skipped = debt.skipped.find((one) => one.file === file && one.rule === rule);
  return [...debt.jobs, ...debt.risky].find(same) ?? (skipped === undefined ? "fixed" : { why: `the debt scout skipped it: ${skipped.reason}` });
}

/** The scouts' jobs without the work that a person undid, and with a note on each newer version of such work. */
function leaveOutUndone({ debt, deps }: Found, undone: readonly UndoneWork[]): { found: Found; blocked: Job[]; marked: Job[] } {
  const isBlocked = (job: Job): boolean => undone.some((one) => isSameWork(one.job, job, true));
  const note = (job: Job): Job => {
    const old = undone.find((one) => isNewer(job, one.job));
    const version = updatesOf(old?.job ?? {}).find((one) => updatesOf(job).some((update) => packageKey(update) === packageKey(one)))?.to;
    return old === undefined || version === undefined ? job : { ...job, undone: { at: old.at, version } };
  };
  const jobs = (deps?.jobs ?? []).filter((job) => !isBlocked(job)).map(note);
  return {
    found: {
      debt: debt && { ...debt, jobs: debt.jobs.filter((job) => !isBlocked(job)), risky: debt.risky.filter((job) => !isBlocked(job)) },
      deps: deps && { ...deps, jobs },
    },
    blocked: [...(debt?.jobs ?? []), ...(debt?.risky ?? []), ...(deps?.jobs ?? [])].filter(isBlocked),
    marked: jobs.filter((job) => job.undone !== undefined),
  };
}

export function chainsOf(records: readonly JobRecord[]): Chain[] {
  const byId = new Map(records.map((record) => [record.job.id, record]));
  const firstOf = ({ job }: JobRecord): string => {
    let first = job;
    const seen = new Set<string>();
    for (let id = earlierId(first); id !== undefined && !seen.has(first.id); id = earlierId(first)) {
      seen.add(first.id);
      const earlier = byId.get(id);
      if (earlier === undefined) {
        break;
      }
      first = earlier.job;
    }
    return first.id;
  };
  const chains = new Map<string, Chain>();
  for (const record of records) {
    const first = firstOf(record);
    chains.set(first, [...(chains.get(first) ?? []), record]);
  }
  return [...chains.values()].map((chain) => chain.toSorted((one, other) => rebuildNumber(one.job) - rebuildNumber(other.job)));
}

const isPublished = (state: JobState | undefined): state is Published => typeof state?.prNumber === "number";
export const publishedIn = (chain: Chain): Published[] => chain.map(({ checkpoint }) => finalStateOf(checkpoint)).filter(isPublished);
const firstLine = (text: string | null): string => text?.split("\n")[0] ?? "no reason was saved";

/** How many jobs of a chain ended without a pull request since its latest one. */
const triesOf = (chain: Chain): number => chain.length - 1 - chain.findLastIndex(({ checkpoint }) => isPublished(finalStateOf(checkpoint)));

const shortHint = (text: string): string => (text.length <= HINT_START + HINT_END
  ? text
  : `${text.slice(0, HINT_START)}\n[${text.length - HINT_START - HINT_END} characters left out]\n${text.slice(-HINT_END)}`);

/** What the latest job of a chain with a second try learned from it, for the next one. */
export function hintFrom(chain: Chain): { earlierTry?: EarlierTry } {
  for (const { job, checkpoint } of chain.toReversed()) {
    const failure = finalStateOf(checkpoint)?.firstFailure;
    if (failure?.secondTry) {
      return { earlierTry: { jobId: job.id, reason: shortHint(failure.reason), secondTry: shortHint(failure.secondTry) } };
    }
  }
  return {};
}

/** The id of the next job of a chain. It stays the same until that job is saved, so a crash before that never leads to two. */
export function nextId(chain: Chain, records: readonly JobRecord[]): string {
  const taken = new Set(records.map(({ job }) => job.id));
  let number = rebuildNumber(chain.at(-1)!.job) + 1;
  while (taken.has(rebuildId(chain[0]!.job.id, number))) {
    number += 1;
  }
  return rebuildId(chain[0]!.job.id, number);
}

/** Whether the other GitHub checks of a finished job were fine, also if there were none. */
export const othersPassed = (others: string | undefined): boolean => others === "there are none" || others?.endsWith(" passed") === true;

/** Why a rebuild did not pass everything. One that only waits for a person to merge it did. */
export function whyNotGood({ commit, resetTo, prNumber, checks, parkReason }: JobState): string | undefined {
  const isGood = prNumber !== null && commit === resetTo && [checks.tests, checks.skeptic, checks.gate].every((check) => check === "passed")
    && othersPassed(checks.others);
  return isGood ? undefined : `the new job did not pass everything: ${firstLine(parkReason)}`;
}

function describeNews({ outcome, number, newJobId, newNumber, why, because }: RebuildNews): string {
  const trouble = because === undefined ? "conflicts with the base branch" : "is outdated, because there is a newer version,";
  const texts: Record<RebuildNews["outcome"], string> = {
    planned: because === undefined ? `${trouble}, so job ${newJobId} does its work again` : `${trouble} so job ${newJobId} updates to that one`,
    replaced: `was closed, because pull request ${newNumber} replaces it`,
    kept: `stays open, although job ${newJobId} did its work again: ${why}`,
    fixed: "conflicts with the base branch, but the scouts no longer find its work, so it can be closed",
    left: `${trouble} and is not rebuilt: ${why}`,
  };
  return `pull request ${number} ${texts[outcome]}`;
}

async function readNotes(file: string): Promise<Notes> {
  const text = await readText(file);
  try {
    const { settled, split, ended } = JSON.parse(text ?? "{}") as Record<string, unknown>;
    return {
      settled: new Set(Array.isArray(settled) ? settled.filter((number): number is number => Number.isSafeInteger(number)) : []),
      split: new Set(Array.isArray(split) ? split.filter((id): id is string => typeof id === "string") : []),
      ended: new Map(Object.entries(ended ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
    };
  } catch {
    // Without it, every replaced pull request and every group is only looked at once more.
    return { settled: new Set(), split: new Set(), ended: new Map() };
  }
}

const saveNotes = (file: string, { settled, split, ended }: Notes): Promise<void> => writeFileAtomic(file, `${JSON.stringify({
  version: 1, settled: [...settled], ...(split.size === 0 ? {} : { split: [...split] }), ...(ended.size === 0 ? {} : { ended: Object.fromEntries(ended) }),
})}\n`);

/**
 * Has work done again from the latest base commit, each time as a new job of its own: that of conflicting pull requests,
 * that of outdated ones, and that of finished jobs without one that is open, if the scouts find it again. It also forms the
 * groups of small updates and splits them up, because a package must never be in two of all these jobs.
 */
export function createRebuilds(options: RebuildOptions): Rebuilds {
  const { checkpoints, github, place, patiently, clock, log, file, contains, groupSmallUpdates = false, shift = "", queuedJobs = async () => [], approvals } = options;
  interface Look {
    base: string;
    jobs: Job[];
    /** By number. One that is not in here could not be read or is not the crew's own. */
    pulls: Map<number, Standing>;
    /** Their conflict or their work is not known yet, so the next scan looks again. */
    undecided: Job[];
    /** Which pull requests are merged or closed already, so that only the open ones are asked about one by one. */
    list: PullList;
  }
  let latest: Look | undefined;
  const told = new Map<number | string, string>();

  /** Each piece of news only once. */
  const tellOnce = async (about: number | string, event: "rebuild" | "split", detail: string, data: Record<string, unknown>): Promise<void> => {
    if (told.get(about) !== detail) {
      told.set(about, detail);
      await log.write({ ...LOGGED, event, detail, data });
    }
  };
  const tell = (news: RebuildNews): Promise<void> => tellOnce(news.number, "rebuild", describeNews(news), { ...news });
  const tellSplit = ({ job, prNumber }: JobState, outcome: SplitNews["outcome"], why: string): Promise<void> => {
    const packages = updatesOf(job).map(({ name, from, to }) => ({ name, from, to }));
    const news: SplitNews = { outcome, jobId: job.id, title: job.title, packages, why, ...(prNumber === null ? {} : { number: prNumber }) };
    const what = outcome === "split" ? "is split up into one job for each package" : "is not split up";
    return tellOnce(job.id, "split", `the group ${job.id} ${what}: ${why}`, { ...news });
  };
  const readPull = ({ job, prNumber }: Published) => patiently(() => readOwn(github, prNumber, job.id, place));
  const readWithConflict = (state: Published) => readMergeable(() => readPull(state), clock);

  /** One pull request or job that cannot be looked at must not stop the others. */
  const orLog = async (about: string, work: () => Promise<void>): Promise<boolean> => {
    try {
      await work();
      return true;
    } catch (error) {
      if (error instanceof SetupError || endsWork(error)) {
        throw error;
      }
      await log.write({ ...LOGGED, event: "failed", detail: `${about}: ${(error as Error).message}` });
      return false;
    }
  };

  /** A refusal by GitHub is news for the report, and the next call tries again. */
  const unlessRefused = (about: string, work: () => Promise<void>, tellRefusal: (message: string) => Promise<void>): Promise<boolean> => orLog(about, async () => {
    try {
      await work();
    } catch (error) {
      if (!(error instanceof GitHubRefusal)) {
        throw error;
      }
      await tellRefusal(error.message);
    }
  });

  const remember = (look: Look, pr: PullRequest): void => {
    const closed: Standing = pr.isMerged ? { is: "merged", commit: pr.mergeCommit } : { is: "closed" };
    const { url, headCommit, mergeable } = pr;
    look.pulls.set(pr.number, pr.isOpen ? { is: "open", hasConflict: mergeable === null ? null : !mergeable, headCommit, url } : closed);
  };

  /** A job outside the chain that already does exactly this work. */
  const findTwin = (source: Job, chain: Chain, records: readonly JobRecord[], planned: readonly Job[]): Job | undefined => {
    const others = records.filter((record) => !chain.includes(record)).filter(({ checkpoint }) => {
      const state = finalStateOf(checkpoint);
      return state === undefined || isPublished(state);
    });
    return [...others.map(({ job }) => job), ...planned].find((job) => isSameWork(job, source, true));
  };

  /** Only for the latest pull request of a chain, which is known to conflict. */
  const rebuild = async (state: Published, pr: PullRequest, chain: Chain, records: readonly JobRecord[], look: Look, found: Found): Promise<void> => {
    const about = { number: state.prNumber, jobId: state.job.id };
    if (pr.headCommit !== state.resetTo) {
      return tell({ ...about, outcome: "left", why: `a person pushed to it, so it was left alone; it holds commit ${pr.headCommit}` });
    }
    const later = chain.filter(({ job }) => rebuildNumber(job) > rebuildNumber(state.job));
    const tried = later.find(({ job, checkpoint }) => [job.replaces?.baseCommit, finalStateOf(checkpoint)?.baseCommit].includes(look.base));
    if (tried !== undefined) {
      const why = `job ${tried.job.id} already tried that on the same base commit: ${firstLine(finalStateOf(tried.checkpoint)?.parkReason ?? null)}`;
      return tell({ ...about, outcome: "left", why });
    }
    const source = approvals !== undefined && state.job.approved !== undefined ? await approvals.remake(state.job, look.base) : findAgain(state.job, found);
    // It was made from this very commit, so GitHub must know a newer one, which the next scan will see.
    if (source === "unknown" || state.baseCommit === look.base) {
      look.undecided.push(state.job);
      return undefined;
    }
    if (source === "fixed") {
      return tell({ ...about, outcome: "fixed" });
    }
    if ("why" in source) {
      return tell({ ...about, outcome: "left", why: source.why });
    }
    const twin = findTwin(source, chain, records, look.jobs);
    if (twin !== undefined) {
      return tell({ ...about, outcome: "left", why: `job ${twin.id} already does the same work` });
    }
    const id = nextId(chain, records);
    look.jobs.push({ ...source, id, replaces: { jobId: state.job.id, number: state.prNumber, url: pr.url, baseCommit: look.base }, ...hintFrom(chain) });
    return tell({ ...about, outcome: "planned", newJobId: id });
  };

  const lookAtChain = async (chain: Chain, records: readonly JobRecord[], look: Look, found: Found): Promise<void> => {
    const { job, checkpoint } = chain.at(-1)!;
    if (finalStateOf(checkpoint) === undefined) {
      // A rebuild that stopped with an error continues, as any other job that the scouts find again. See also `planRepeats`.
      if (job.replaces !== undefined) {
        look.jobs.push(job);
      }
      return;
    }
    const state = publishedIn(chain).at(-1);
    if (state === undefined || state.outcome === "merged") {
      return;
    }
    const closed = await look.list.findClosed(state.prNumber);
    const pr = closed === undefined ? await readWithConflict(state) : strangenessOf(closed, state.job.id, place) ?? closed;
    if (typeof pr === "string") {
      return;
    }
    remember(look, pr);
    if (!pr.isOpen || pr.mergeable === true) {
      return;
    }
    if (pr.mergeable === null) {
      look.undecided.push(state.job);
      return;
    }
    await rebuild(state, pr, chain, records, look, found);
  };

  const lookAtAll = async (base: string, found: Found, records: readonly JobRecord[], chains: readonly Chain[]): Promise<Look> => {
    const look: Look = { base, jobs: [], pulls: new Map(), undecided: [], list: createPullList(github) };
    const newestOf = (chain: Chain): number => publishedIn(chain).at(-1)?.prNumber ?? 0;
    // Of two pull requests for the same work, the newer one is rebuilt.
    for (const chain of chains.toSorted((one, other) => newestOf(other) - newestOf(one))) {
      const { job } = chain.at(-1)!;
      const about = newestOf(chain) === 0 ? `job ${job.id}` : `pull request ${newestOf(chain)}`;
      if (!(await orLog(about, () => lookAtChain(chain, records, look, found)))) {
        look.undecided.push(job);
      }
    }
    return look;
  };

  /** Whether an earlier pull request of a chain is still open, for example one that a person pushed to. */
  const hasOlderOpen = async (older: readonly Published[], look: Look): Promise<boolean> => {
    const { settled } = await readNotes(file);
    for (const state of older.filter(({ outcome, prNumber }) => outcome !== "merged" && !settled.has(prNumber))) {
      if (!look.pulls.has(state.prNumber)) {
        const pr = await readPull(state);
        if (typeof pr !== "string") {
          remember(look, pr);
        }
      }
      if ((look.pulls.get(state.prNumber) ?? { is: "open" }).is === "open") {
        return true;
      }
    }
    return false;
  };

  /** The scouts' job for a newer version than that of an open pull request. A group is made again as a whole. */
  const findNewer = (old: Job, { deps }: Found): Job | { why: string } | undefined => {
    const jobs = deps?.jobs ?? [];
    // A newer version of one package alone is not what a person approved, and the other one would be lost.
    if (isPair(old)) {
      return undefined;
    }
    if (!isGroup(old)) {
      return jobs.find((job) => job.package?.kind === "update" && isNewer(job, old));
    }
    const members = membersIn(old, jobs);
    if (!members.some((job) => isNewer(job, old))) {
      return undefined;
    }
    // Without this package, the new group would lose an update that the open one has.
    const missing = deps?.skipped.find(({ name }) => updatesOf(old).some((update) => update.name === name) && !members.some((job) => updatesOf(job)[0]!.name === name));
    return missing === undefined ? groupJob(members) : { why: `it waits, because the dependency scout skipped ${missing.name}: ${missing.reason}` };
  };

  /** Also of a pull request that is newer than the latest look at GitHub. Undefined if it is not the crew's own. */
  const standingNow = async (state: Published, look: Look): Promise<Standing | undefined> => {
    if (!look.pulls.has(state.prNumber)) {
      const pr = await readWithConflict(state);
      if (typeof pr !== "string") {
        remember(look, pr);
      }
    }
    return look.pulls.get(state.prNumber);
  };

  /** An open pull request without a conflict, for whose package there is a newer version now. */
  const replaceNewer = async (state: Published, chain: Chain, records: readonly JobRecord[], look: Look, found: Found, planned: readonly Job[]): Promise<Job | undefined> => {
    const source = findNewer(state.job, found);
    const standing = source && (await standingNow(state, look));
    // One with a conflict is rebuilt for that reason.
    if (source === undefined || standing?.is !== "open" || standing.hasConflict !== false) {
      return undefined;
    }
    const because = "newer version" as const;
    const about = { number: state.prNumber, jobId: state.job.id, because };
    const leave = async (why: string): Promise<undefined> => {
      await tell({ ...about, outcome: "left", why });
    };
    if (standing.headCommit !== state.resetTo) {
      return leave(`a person pushed to it, so it was left alone; it holds commit ${standing.headCommit}`);
    }
    if ("why" in source) {
      return leave(source.why);
    }
    // Closing the old one already told why these did not replace it.
    const same = chain.filter(({ job }) => rebuildNumber(job) > rebuildNumber(state.job) && versionsOf(job) === versionsOf(source));
    if (same.length >= MOST_JOBS || same.some(({ job, checkpoint: saved }) => [job.replaces?.baseCommit, finalStateOf(saved)?.baseCommit].includes(look.base))) {
      return undefined;
    }
    const twin = findTwin(source, chain, records, planned);
    if (twin !== undefined) {
      return leave(`job ${twin.id} already does the same work`);
    }
    const id = nextId(chain, records);
    await tell({ ...about, outcome: "planned", newJobId: id });
    return { ...source, id, replaces: { jobId: state.job.id, number: state.prNumber, url: standing.url, baseCommit: look.base, because }, ...hintFrom(chain) };
  };

  const planNewer = async (chain: Chain, records: readonly JobRecord[], look: Look, found: Found, planned: readonly Job[]): Promise<Job | undefined> => {
    const { job, checkpoint } = chain.at(-1)!;
    if (finalStateOf(checkpoint) === undefined) {
      // It was planned after the latest look at GitHub and stopped with an error, so it continues.
      return job.replaces === undefined ? undefined : job;
    }
    const state = publishedIn(chain).at(-1);
    return state === undefined || state.outcome === "merged" ? undefined : replaceNewer(state, chain, records, look, found, planned);
  };

  /**
   * Whether a chain whose jobs are all over may do its work again. Undefined means not now: a pull request is open, or
   * the base branch holds nothing new.
   */
  const mayRepeat = async (chain: Chain, last: JobState, look: Look): Promise<true | { never: string } | undefined> => {
    const published = publishedIn(chain);
    const newest = published.at(-1);
    if (newest !== undefined) {
      const standing: Standing | undefined = newest.outcome === "merged" ? { is: "merged", commit: newest.mergeCommit } : look.pulls.get(newest.prNumber);
      if (standing === undefined || standing.is === "open" || (await hasOlderOpen(published.slice(0, -1), look))) {
        return undefined;
      }
      if (standing.is === "closed") {
        return { never: CLOSED_BY_PERSON };
      }
      if (standing.commit === null || !(await contains(standing.commit, look.base))) {
        return undefined;
      }
    }
    if (last.prNumber === null && last.baseCommit === look.base) {
      return undefined;
    }
    // A merge did its work, so what is found after it is counted anew.
    return triesOf(chain) < MOST_JOBS ? true : { never: `${MOST_JOBS} jobs for this work ended without a pull request` };
  };

  interface Repeats {
    jobs: Job[];
    neverAgain: NeverAgain[];
    /** Their standing could not be found out now. */
    undecided: Job[];
    /** Groups whose packages get no other job now, in any version. */
    holding: Job[];
    /** Groups whose packages get no other job for exactly these versions. */
    over: Job[];
  }

  /** What the newest pull request of a group means for its packages: they wait, they are over in these versions, or they are free. */
  const standingOfGroup = async (published: readonly Published[], look: Look): Promise<"wait" | "over" | "free"> => {
    const newest = published.at(-1)!;
    const standing: Standing | undefined = newest.outcome === "merged" ? { is: "merged", commit: newest.mergeCommit } : look.pulls.get(newest.prNumber);
    if (standing === undefined || standing.is === "open" || (await hasOlderOpen(published.slice(0, -1), look))) {
      return "wait";
    }
    if (standing.is === "merged") {
      return standing.commit !== null && (await contains(standing.commit, look.base)) ? "free" : "wait";
    }
    // The crew may have closed it itself, which only `settle` can tell.
    return isRejectedTwice(newest) && !(await readNotes(file)).settled.has(newest.prNumber) ? "wait" : "over";
  };

  /** The latest job of a group's chain: it continues, waits, is tried again as a whole, or lets go of its packages. */
  const planGroup = async (chain: Chain, look: Look, found: Found, records: readonly JobRecord[], repeats: Repeats): Promise<void> => {
    const { job, checkpoint } = chain.at(-1)!;
    const last = finalStateOf(checkpoint);
    const published = publishedIn(chain);
    const newest = published.at(-1);
    if (last === undefined) {
      repeats.jobs.push(job);
    }
    const standing = last === undefined || newest === undefined ? "wait" : await standingOfGroup(published, look);
    if (standing === "wait") {
      repeats.holding.push(job, ...(newest === undefined ? [] : [newest.job]));
    }
    if (standing === "over" && newest !== undefined) {
      repeats.over.push(newest.job);
      if (found.deps?.jobs.some((one) => isSameWork(newest.job, one, true))) {
        repeats.neverAgain.push({ id: newest.job.id, title: newest.job.title, why: CLOSED_BY_PERSON });
      }
    }
    if (last !== undefined && newest === undefined) {
      await repeatGroup(chain, last, look, found, records, repeats);
    }
  };

  /** A group that ended without a pull request, for a reason that says nothing about it, gets a new job in a later shift. */
  const repeatGroup = async (chain: Chain, last: JobState, look: Look, found: Found, records: readonly JobRecord[], repeats: Repeats): Promise<void> => {
    const { id: jobId } = last.job;
    const ended = (await readNotes(file)).ended.get(jobId);
    if (isDecided(last) || triesOf(chain) >= MOST_JOBS || ended === undefined || ended === shift) {
      return;
    }
    const source = findAgain(last.job, found);
    if (typeof source !== "string" && !("why" in source) && findTwin(source, chain, records, [...look.jobs, ...repeats.jobs]) === undefined) {
      repeats.jobs.push({ ...source, id: nextId(chain, records), repeats: { jobId, baseCommit: look.base }, ...hintFrom(chain) });
    }
  };

  /**
   * Finished work that the scouts find again. It is decided anew for each plan, from the saved jobs alone apart from
   * GitHub's word: a job that is planned but not started gets the same id again, and a started one continues.
   */
  const planRepeats = async (look: Look, found: Found, records: readonly JobRecord[], chains: readonly Chain[], approved: ApprovedPlan): Promise<Repeats> => {
    const { debt, deps } = found;
    const scouted = [...(debt?.jobs ?? []), ...(debt?.risky ?? []), ...(deps?.jobs ?? [])];
    const repeats: Repeats = { jobs: [], neverAgain: [], undecided: [], holding: [], over: [] };
    /** While a pair is at work or its pull request is open, neither of its packages gets another job. */
    const holdPair = (chain: Chain, last: JobState | undefined): void => {
      const newest = publishedIn(chain).at(-1);
      const isOpen = newest !== undefined && newest.outcome !== "merged" && (look.pulls.get(newest.prNumber)?.is ?? "open") === "open";
      if (last === undefined || isOpen) {
        repeats.holding.push(chain.at(-1)!.job);
      }
    };
    const planOne = async (chain: Chain): Promise<void> => {
      const { job: latestJob, checkpoint } = chain.at(-1)!;
      const last = finalStateOf(checkpoint);
      if (isPair(latestJob)) {
        holdPair(chain, last);
        // Without the other package, the same update is known not to fit.
        if (last?.prNumber === null) {
          return;
        }
      }
      const job = last === undefined ? latestJob : problemOf(chain);
      if (last === undefined) {
        repeats.jobs.push(...(job.repeats === undefined ? [] : [job]));
        return;
      }
      const source = scouted.find((one) => isSameWork(one, job, true));
      const answer = source && (await mayRepeat(chain, last, look));
      if (source === undefined || answer === undefined) {
        return;
      }
      if (answer !== true) {
        repeats.neverAgain.push({ id: source.id, title: source.title, why: answer.never });
      } else if (findTwin(source, chain, records, [...look.jobs, ...repeats.jobs]) === undefined) {
        repeats.jobs.push({ ...source, id: nextId(chain, records), repeats: { jobId: latestJob.id, baseCommit: look.base }, ...hintFrom(chain) });
      }
    };
    const isTaken = (chain: Chain): boolean => chain.some(({ job }) =>
      approved.jobs.some(({ repeats: again }) => again?.jobId === job.id) || approved.holding.some(({ id }) => id === job.id));
    const planChain = async (chain: Chain): Promise<void> => {
      if (isTaken(chain)) {
        return;
      }
      const newer = look.jobs.some((job) => chain.some((record) => record.job.id === job.replaces?.jobId || record.job.id === job.id))
        ? undefined
        : await planNewer(chain, records, look, found, [...look.jobs, ...repeats.jobs]);
      if (newer !== undefined) {
        repeats.jobs.push(newer);
      }
      if (isGroup(chain.at(-1)!.job)) {
        await planGroup(chain, look, found, records, repeats);
      } else if (newer === undefined) {
        await planOne(chain);
      }
    };
    const newestOf = (chain: Chain): number => publishedIn(chain).at(-1)?.prNumber ?? 0;
    // Of two pull requests for the same package, the newer one is replaced first.
    for (const chain of chains.toSorted((one, other) => newestOf(other) - newestOf(one))) {
      const { job } = chain.at(-1)!;
      if (!(await orLog(`job ${job.id}`, () => planChain(chain)))) {
        repeats.undecided.push(job);
      }
    }
    return repeats;
  };

  /** The jobs that a person approved. One whose work another job already does waits. */
  const planApproved = async (look: Look, records: readonly JobRecord[], chains: readonly Chain[]): Promise<ApprovedPlan> => {
    const plan: ApprovedPlan = { jobs: [], holding: [], waiting: [] };
    await orLog("the approved solutions", async () => {
      const found = await approvals?.plan(look.base);
      const hasTwin = (job: Job): boolean => {
        const chain = chains.find((one) => one.some((record) => record.job.id === job.repeats?.jobId));
        if (job.approved?.solution.kind === "again") {
          // The merged job that did this work before is no twin, because a person undid it.
          return [...look.jobs, ...records.filter(({ checkpoint }) => finalStateOf(checkpoint) === undefined).map((record) => record.job)]
            .some((one) => one.id !== job.id && isSameWork(one, job, true));
        }
        return chain === undefined || findTwin(job, chain, records, look.jobs) !== undefined;
      };
      plan.jobs.push(...(found?.jobs ?? []).filter((job) => !hasTwin(job)));
      plan.holding.push(...(found?.holding ?? []));
    });
    return plan;
  };

  /** The scouts' small updates that no job ever did in this version, and whose package is in no job or open pull request now. */
  const freeForGroups = (jobs: readonly Job[], chains: readonly Chain[], look: Look, damaged: readonly DamagedJob[], split: ReadonlySet<string>): Job[] => {
    const isBusy = (chain: Chain): boolean => {
      const { job: last, checkpoint } = chain.at(-1)!;
      const newest = split.has(last.id) ? undefined : publishedIn(chain).at(-1);
      return finalStateOf(checkpoint) === undefined
        || (newest !== undefined && newest.outcome !== "merged" && (look.pulls.get(newest.prNumber)?.is ?? "open") === "open");
    };
    return jobs.filter((job) => isSmallUpdate(job) && !damaged.some(({ jobId }) => jobId === job.id)
      && !chains.some((chain) => chain.some((record) => isSameWork(record.job, job, true) || (isSameWork(record.job, job, false) && isBusy(chain)))));
  };

  /** Why the new pull request cannot replace another one now, whatever its job said. */
  const whyNotReady = async (state: JobState): Promise<string | undefined> => {
    const why = whyNotGood(state);
    if (why !== undefined || !isPublished(state)) {
      return why;
    }
    const pr = await readWithConflict(state);
    if (typeof pr === "string") {
      return pr;
    }
    if (pr.headCommit !== state.resetTo) {
      return `the new pull request ${pr.number} holds commit ${pr.headCommit}, which the crew did not check`;
    }
    if (pr.isMerged) {
      return undefined;
    }
    if (!pr.isOpen) {
      return `a person closed the new pull request ${pr.number}`;
    }
    if (pr.mergeable === null) {
      return `GitHub does not say yet whether the new pull request ${pr.number} has a conflict`;
    }
    return pr.mergeable ? undefined : `the new pull request ${pr.number} has a conflict too`;
  };

  const whyNotOurs = (pr: PullRequest | string, { resetTo }: Published): string | undefined => {
    if (typeof pr === "string") {
      return pr;
    }
    return pr.headCommit === resetTo ? undefined : `a person pushed to it; it holds commit ${pr.headCommit}`;
  };
  const hasComment = async ({ prNumber }: Published, text: string) => (await github.comments(prNumber)).some((comment) => comment.trim() === text);

  /**
   * Comments before it closes, so that a crash in between is finished by the next call, without a second comment. Says why
   * it did not close it, or whether it was the one that did.
   */
  const closeWith = async (old: Published, text: string): Promise<{ why: string } | "closed" | "was closed"> => {
    await patiently(async () => {
      // The answer to an earlier try may have been lost.
      if (!(await hasComment(old, text))) {
        await github.comment(old.prNumber, text);
      }
    });
    const again = await readPull(old);
    const why = whyNotOurs(again, old);
    if (why !== undefined) {
      return { why };
    }
    if (typeof again === "string" || !again.isOpen) {
      return "was closed";
    }
    await patiently(() => github.close(old.prNumber));
    return "closed";
  };

  const settleOne = async (old: Published, fresh: JobState, notes: Notes): Promise<void> => {
    const because = fresh.job.replaces?.because;
    const about = { number: old.prNumber, jobId: old.job.id, newJobId: fresh.job.id, ...(because === undefined ? {} : { because }) };
    const textFor = (number: number): string => commentFor(number, because, isGroup(fresh.job));
    const finish = async (): Promise<void> => {
      notes.settled.add(old.prNumber);
      await saveNotes(file, notes);
    };

    const pr = await readPull(old);
    if (typeof pr !== "string" && !pr.isOpen) {
      // A crash may have come right after the closing, before it was logged.
      const { prNumber } = fresh;
      if (!pr.isMerged && prNumber !== null && (await patiently(() => hasComment(old, textFor(prNumber))))) {
        await tell({ ...about, outcome: "replaced", newNumber: prNumber });
      }
      return finish();
    }
    const why = whyNotOurs(pr, old) ?? (await whyNotReady(fresh));
    if (why !== undefined || !isPublished(fresh)) {
      return tell({ ...about, outcome: "kept", why: why ?? "there is no new pull request" });
    }
    const done = await closeWith(old, textFor(fresh.prNumber));
    if (typeof done !== "string") {
      return tell({ ...about, outcome: "kept", why: done.why });
    }
    if (done === "closed") {
      await tell({ ...about, outcome: "replaced", newNumber: fresh.prNumber });
    }
    return finish();
  };

  /** Older pull requests of other chains for the same package, from before the crew replaced outdated ones. */
  const olderElsewhere = ({ job }: JobState, own: Chain, chains: readonly Chain[]): Published[] => (job.replaces?.because === undefined || isGroup(job)
    ? []
    : chains.filter((chain) => chain !== own).flatMap(publishedIn).filter((old) => old.job.package?.kind === "update" && isNewer(job, old.job)));

  /** Closes the pull request of a group that was rejected twice. Says why it could not, or whether the group may be split up now. */
  const closeGroup = async (state: Published, older: readonly Published[], notes: Notes): Promise<{ why: string } | boolean> => {
    for (const { prNumber, ...rest } of older.filter((one) => one.outcome !== "merged" && !notes.settled.has(one.prNumber))) {
      const pr = await readPull({ ...rest, prNumber });
      if (typeof pr === "string" || pr.isOpen) {
        // The pull request that this group should have replaced still holds the packages.
        return false;
      }
    }
    const pr = await readPull(state);
    if (typeof pr !== "string" && !pr.isOpen) {
      if (!pr.isMerged && (await patiently(() => hasComment(state, SPLIT_COMMENT)))) {
        return true;
      }
      // A person decided about it.
      notes.settled.add(state.prNumber);
      await saveNotes(file, notes);
      return false;
    }
    const why = whyNotOurs(pr, state);
    if (why !== undefined) {
      return { why };
    }
    const done = await closeWith(state, SPLIT_COMMENT);
    // If someone else was faster, the next call finds out who, and whether it was merged.
    return typeof done === "string" ? done === "closed" : done;
  };

  /**
   * Lets the packages of a group go that did not pass. Its pull request is closed first, and only then is the split noted,
   * which `plan` needs before it gives a package a job of its own. So a crash in between never leads to two open ones.
   */
  const settleGroup = async (chain: Chain, notes: Notes): Promise<void> => {
    const { job, checkpoint } = chain.at(-1)!;
    const last = finalStateOf(checkpoint);
    if (last === undefined || !isGroup(job) || notes.split.has(job.id)) {
      return;
    }
    const split = async (why: string): Promise<void> => {
      await tellSplit(last, "split", why);
      notes.split.add(job.id);
      await saveNotes(file, notes);
    };
    const published = publishedIn(chain);
    if (isPublished(last)) {
      if (!isRejectedTwice(last) || notes.settled.has(last.prNumber)) {
        return;
      }
      const done = await closeGroup(last, published.slice(0, -1), notes);
      if (typeof done !== "boolean") {
        await tellSplit(last, "kept", done.why);
      } else if (done) {
        await split(firstLine(last.parkReason));
      }
    } else if (published.length > 0) {
      // An earlier pull request of the group has the last word.
      return;
    } else if (isDecided(last)) {
      await split(firstLine(last.parkReason));
    } else if (triesOf(chain) >= MOST_JOBS) {
      await split(`${MOST_JOBS} jobs for this group ended without a pull request, the last one with: ${firstLine(last.parkReason)}`);
    } else if (!notes.ended.has(job.id)) {
      notes.ended.set(job.id, shift);
      await saveNotes(file, notes);
    }
  };

  return {
    async plan(base, given) {
      // Without this answer nothing may be planned, because a change that a person undid could be made again.
      const undone = (await approvals?.undone?.(base)) ?? [];
      const { found, blocked, marked } = leaveOutUndone(given, undone);
      const { split } = await readNotes(file);
      const damaged = await checkpoints.damaged();
      const all = chainsOf(await checkpoints.list());
      // The packages of a group that was split up are free, so it says nothing about them any more.
      const chains = all.filter((chain) => !chain.some(({ job }) => split.has(job.id)));
      const records = chains.flat();
      const broken = chains.filter((chain) => isBroken(chain, damaged));
      const whole = chains.filter((chain) => !broken.includes(chain));
      if (latest?.base !== base || latest.undecided.length > 0) {
        latest = await lookAtAll(base, found, records, whole);
      }
      const approved = await planApproved(latest, records, whole);
      const repeats = await planRepeats(latest, found, records, whole, approved);
      // The queue holds a job back whose saved state cannot be read, and so keeps naming its packages.
      const unreadable = (await queuedJobs()).filter((job) => isGroup(job) && damaged.some(({ jobId }) => jobId === job.id));
      const jobs = [...new Map([...approved.jobs, ...latest.jobs, ...repeats.jobs, ...unreadable].map((job) => [job.id, job])).values()];
      const earlier = records.map(({ job }) => job).filter((job) => earlierId(job) !== undefined && !isGroup(job) && !isPair(job));
      const again = [...earlier, ...jobs, ...repeats.over];
      const pairs = approved.jobs.filter(isPair);
      const unsure = [...latest.undecided, ...repeats.undecided, ...repeats.holding, ...approved.holding, ...pairs, ...unreadable, ...broken.flatMap((chain) => chain.map(({ job }) => job))];
      const isCovered = (job: Job): boolean => again.some((one) => one.id !== job.id && isSameWork(one, job, true))
        || unsure.some((one) => isSameWork(one, job, false));
      const scouted = [...(found.debt?.jobs ?? []), ...(found.debt?.risky ?? []), ...(found.deps?.jobs ?? [])];
      if (groupSmallUpdates) {
        const free = (found.deps?.jobs ?? []).filter((job) => !isCovered(job));
        const groups = formGroups(freeForGroups(free, all, latest, damaged, split));
        jobs.push(...groups);
        again.push(...groups);
      }
      const covered = new Set([...blocked, ...scouted.filter(isCovered)].map(({ id }) => id));
      // The scouts' own jobs do not know that a person undid an earlier version, so these take their place.
      const noted = marked.filter(({ id }) => !covered.has(id) && !jobs.some((job) => job.id === id));
      return {
        jobs: [...jobs, ...noted], covered: new Set([...covered, ...noted.map(({ id }) => id)]),
        neverAgain: [...repeats.neverAgain, ...blocked.map(({ id, title }) => ({ id, title, why: UNDONE_BY_PERSON }))],
      };
    },

    async settle() {
      const notes = await readNotes(file);
      const chains = chainsOf(await checkpoints.list());
      for (const chain of chains) {
        const fresh = chain.filter(({ job }) => job.replaces !== undefined).map(({ checkpoint }) => finalStateOf(checkpoint)).findLast((state) => state !== undefined);
        if (fresh === undefined) {
          continue;
        }
        const isOlder = ({ job, prNumber, outcome }: Published): boolean =>
          rebuildNumber(job) < rebuildNumber(fresh.job) && outcome !== "merged" && !notes.settled.has(prNumber);
        const elsewhere = olderElsewhere(fresh, chain, chains).filter(({ prNumber, outcome }) => outcome !== "merged" && !notes.settled.has(prNumber));
        for (const old of [...publishedIn(chain).filter(isOlder), ...elsewhere]) {
          await unlessRefused(`pull request ${old.prNumber}`, () => settleOne(old, fresh, notes), (message) => tell({
            number: old.prNumber, jobId: old.job.id, newJobId: fresh.job.id, outcome: "kept", why: `GitHub refused to close it: ${message}`,
            ...(fresh.job.replaces?.because === undefined ? {} : { because: fresh.job.replaces.because }),
          }));
        }
      }
      for (const chain of chains) {
        const { job, checkpoint } = chain.at(-1)!;
        await unlessRefused(`job ${job.id}`, () => settleGroup(chain, notes), (message) =>
          tellSplit(finalStateOf(checkpoint)!, "kept", `GitHub refused to close its pull request: ${message}`));
      }
    },
  };
}
