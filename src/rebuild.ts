import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "./atomic-file.ts";
import type { CheckpointStore, JobRecord } from "./checkpoint-store.ts";
import type { Clock } from "./clock.ts";
import type { DependencyScoutResult } from "./dependency-scout.ts";
import { GitHubRefusal, type GitHub, type PullRequest } from "./github.ts";
import { assertJobId, type Job, type JobState } from "./job.ts";
import { unlessMissing } from "./paths.ts";
import { readMergeable, readOwn, type ExpectedPlace } from "./pull-requests.ts";
import type { ScoutResult } from "./scout.ts";
import { SetupError } from "./setup-error.ts";
import { endsWork } from "./shift-over.ts";
import type { StepLog } from "./step-log.ts";
import type { Patiently } from "./temporary-problem.ts";
import { finalStateOf } from "./workflow.ts";

const LONGEST_ID = 100;
const HASH_LENGTH = 8;
const LOGGED = { jobId: "rebuild", step: "rebuild", attempt: 1 } as const;

/** What the scouts found for one base commit. Undefined means that a scout has no result for it yet. */
export interface Found {
  debt: ScoutResult | undefined;
  deps: DependencyScoutResult | undefined;
}

/** What became of one conflicting pull request. The log keeps it for the report. */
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
}

export interface RebuildPlan {
  /** The rebuilds that belong in the queue. */
  jobs: Job[];
  /** Jobs of the scouts whose work a rebuild does, so that nothing is done twice. */
  covered: ReadonlySet<string>;
}

export interface Rebuilds {
  /** Looks at the crew's pull requests, once for each base commit unless something could not be decided yet. */
  plan(base: string, found: Found): Promise<RebuildPlan>;
  /** Closes the pull requests whose replacement passed everything. It is safe to repeat at any time. */
  settle(): Promise<void>;
}

export interface RebuildOptions {
  checkpoints: Pick<CheckpointStore, "list">;
  github: Pick<GitHub, "read" | "comments" | "comment" | "close">;
  place: ExpectedPlace;
  patiently: Patiently;
  clock: Clock;
  log: StepLog;
  /** Remembers which replaced pull requests need no look any more. */
  file: string;
}

type Published = JobState & { prNumber: number };
/** A job and its rebuilds, the oldest first. */
type Chain = JobRecord[];

export const commentFor = (number: number): string => `Replaced by #${number}, because this one conflicted with the base branch.`;

/** `<first id>-r2` and so on. A first id that is too long is cut, and a hash keeps it apart from similar ones. */
export function rebuildId(firstId: string, number: number): string {
  const end = `-r${number}`;
  const hash = createHash("sha256").update(firstId).digest("hex").slice(0, HASH_LENGTH);
  const room = LONGEST_ID - end.length;
  const id = firstId.length <= room ? `${firstId}${end}` : `${firstId.slice(0, room - HASH_LENGTH - 1)}-${hash}${end}`;
  assertJobId(id);
  return id;
}

const rebuildNumber = ({ id, replaces }: Job): number => (replaces === undefined ? 1 : Number(id.slice(id.lastIndexOf("-r") + 2)));

/** Whether two jobs are about the same file and rule or the same package; `exactly` also compares the new versions. */
export function isSameWork(one: Job, other: Job, exactly: boolean): boolean {
  const [change, otherChange] = [one.package, other.package];
  if (change === undefined || otherChange === undefined) {
    return change === otherChange && one.file !== undefined && one.rule !== undefined && one.file === other.file && one.rule === other.rule;
  }
  if (change.kind === "update" && otherChange.kind === "update") {
    return change.name === otherChange.name && (!exactly || change.to === otherChange.to);
  }
  return change.kind === otherChange.kind && (!exactly || JSON.stringify(change) === JSON.stringify(otherChange));
}

/** The scouts' new job for the same work, that it is done already, why there is none, or that nobody knows yet. */
function findAgain(job: Job, { debt, deps }: Found): Job | "fixed" | "unknown" | { why: string } {
  const same = (other: Job): boolean => isSameWork(job, other, false);
  const { package: change, file, rule } = job;
  if (change !== undefined) {
    if (deps === undefined) {
      return "unknown";
    }
    const names = change.kind === "update" ? [change.name] : change.packages.map(({ name }) => name);
    const skipped = deps.skipped.find(({ name }) => names.includes(name));
    return deps.jobs.find(same) ?? (skipped === undefined ? "fixed" : { why: `the dependency scout skipped ${skipped.name}: ${skipped.reason}` });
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

function chainsOf(records: readonly JobRecord[]): Chain[] {
  const byId = new Map(records.map((record) => [record.job.id, record]));
  const firstOf = ({ job }: JobRecord): string => {
    let first = job;
    const seen = new Set<string>();
    while (first.replaces !== undefined && !seen.has(first.id)) {
      seen.add(first.id);
      const earlier = byId.get(first.replaces.jobId);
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
const publishedIn = (chain: Chain): Published[] => chain.map(({ checkpoint }) => finalStateOf(checkpoint)).filter(isPublished);
const firstLine = (text: string | null): string => text?.split("\n")[0] ?? "no reason was saved";

/** Whether the other GitHub checks of a finished job were fine, also if there were none. */
export const othersPassed = (others: string | undefined): boolean => others === "there are none" || others?.endsWith(" passed") === true;

/** Why a rebuild did not pass everything. One that only waits for a person to merge it did. */
function whyNotGood({ commit, resetTo, prNumber, checks, parkReason }: JobState): string | undefined {
  const isGood = prNumber !== null && commit === resetTo && [checks.tests, checks.skeptic, checks.gate].every((check) => check === "passed")
    && othersPassed(checks.others);
  return isGood ? undefined : `the new job did not pass everything: ${firstLine(parkReason)}`;
}

function describeNews({ outcome, number, newJobId, newNumber, why }: RebuildNews): string {
  const texts: Record<RebuildNews["outcome"], string> = {
    planned: `conflicts with the base branch, so job ${newJobId} does its work again`,
    replaced: `was closed, because pull request ${newNumber} replaces it`,
    kept: `stays open, although job ${newJobId} did its work again: ${why}`,
    fixed: "conflicts with the base branch, but the scouts no longer find its work, so it can be closed",
    left: `conflicts with the base branch and is not rebuilt: ${why}`,
  };
  return `pull request ${number} ${texts[outcome]}`;
}

async function readSettled(file: string): Promise<Set<number>> {
  const text = await unlessMissing(readFile(file, "utf8"));
  try {
    const { settled } = JSON.parse(text ?? "{}") as { settled?: unknown };
    return new Set(Array.isArray(settled) ? settled.filter((number): number is number => Number.isSafeInteger(number)) : []);
  } catch {
    // Without it, every replaced pull request is only looked at once more.
    return new Set();
  }
}

/** Has the work of conflicting pull requests done again from the latest base commit, each as a new job of its own. */
export function createRebuilds({ checkpoints, github, place, patiently, clock, log, file }: RebuildOptions): Rebuilds {
  interface Look {
    base: string;
    jobs: Job[];
    /** Their conflict or their work is not known yet, so the next scan looks again. */
    undecided: Job[];
  }
  let latest: Look | undefined;
  const told = new Map<number, string>();

  const tell = async (news: RebuildNews): Promise<void> => {
    const detail = describeNews(news);
    if (told.get(news.number) !== detail) {
      told.set(news.number, detail);
      await log.write({ ...LOGGED, event: "rebuild", detail, data: { ...news } });
    }
  };
  const readPull = ({ job, prNumber }: Published) => patiently(() => readOwn(github, prNumber, job.id, place));
  const readWithConflict = (state: Published) => readMergeable(() => readPull(state), clock);

  /** One pull request that cannot be read must not stop the others. */
  const orLog = async (number: number, work: () => Promise<void>): Promise<boolean> => {
    try {
      await work();
      return true;
    } catch (error) {
      if (error instanceof SetupError || endsWork(error)) {
        throw error;
      }
      await log.write({ ...LOGGED, event: "failed", detail: `pull request ${number}: ${(error as Error).message}` });
      return false;
    }
  };

  /** A job outside the chain that already does exactly this work. */
  const findTwin = (source: Job, chain: Chain, records: readonly JobRecord[], planned: readonly Job[]): Job | undefined => {
    const others = records.filter((record) => !chain.includes(record)).filter(({ checkpoint }) => {
      const state = finalStateOf(checkpoint);
      return state === undefined || isPublished(state);
    });
    return [...others.map(({ job }) => job), ...planned].find((job) => isSameWork(job, source, true));
  };

  const nextId = (chain: Chain, records: readonly JobRecord[]): string => {
    const taken = new Set(records.map(({ job }) => job.id));
    let number = rebuildNumber(chain.at(-1)!.job) + 1;
    while (taken.has(rebuildId(chain[0]!.job.id, number))) {
      number += 1;
    }
    return rebuildId(chain[0]!.job.id, number);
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
    const source = findAgain(state.job, found);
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
    look.jobs.push({ ...source, id, replaces: { jobId: state.job.id, number: state.prNumber, url: pr.url, baseCommit: look.base } });
    return tell({ ...about, outcome: "planned", newJobId: id });
  };

  const lookAtChain = async (chain: Chain, records: readonly JobRecord[], look: Look, found: Found): Promise<void> => {
    const { job, checkpoint } = chain.at(-1)!;
    if (finalStateOf(checkpoint) === undefined) {
      // A rebuild that stopped with an error continues, as any other job that the scouts find again.
      if (job.replaces !== undefined) {
        look.jobs.push(job);
      }
      return;
    }
    const state = publishedIn(chain).at(-1);
    if (state === undefined || state.outcome === "merged") {
      return;
    }
    const isKnown = await orLog(state.prNumber, async () => {
      const pr = await readWithConflict(state);
      if (typeof pr === "string" || !pr.isOpen || pr.mergeable === true) {
        return;
      }
      if (pr.mergeable === null) {
        look.undecided.push(state.job);
        return;
      }
      await rebuild(state, pr, chain, records, look, found);
    });
    if (!isKnown) {
      look.undecided.push(state.job);
    }
  };

  const lookAtAll = async (base: string, found: Found, records: readonly JobRecord[]): Promise<Look> => {
    const look: Look = { base, jobs: [], undecided: [] };
    const newestOf = (chain: Chain): number => publishedIn(chain).at(-1)?.prNumber ?? 0;
    // Of two pull requests for the same work, the newer one is rebuilt.
    for (const chain of chainsOf(records).toSorted((one, other) => newestOf(other) - newestOf(one))) {
      await lookAtChain(chain, records, look, found);
    }
    return look;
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

  /** Comments before it closes, so that a crash in between is finished by the next call, without a second comment. */
  const settleOne = async (old: Published, fresh: JobState, settled: Set<number>): Promise<void> => {
    const about = { number: old.prNumber, jobId: old.job.id, newJobId: fresh.job.id };
    const finish = async (): Promise<void> => {
      settled.add(old.prNumber);
      await writeFileAtomic(file, `${JSON.stringify({ version: 1, settled: [...settled] })}\n`);
    };
    const whyNotOurs = (pr: PullRequest | string): string | undefined => {
      if (typeof pr === "string") {
        return pr;
      }
      return pr.headCommit === old.resetTo ? undefined : `a person pushed to it; it holds commit ${pr.headCommit}`;
    };
    const hasComment = async (text: string) => (await github.comments(old.prNumber)).some((comment) => comment.trim() === text);

    const pr = await readPull(old);
    if (typeof pr !== "string" && !pr.isOpen) {
      // A crash may have come right after the closing, before it was logged.
      const { prNumber } = fresh;
      if (!pr.isMerged && prNumber !== null && (await patiently(() => hasComment(commentFor(prNumber))))) {
        await tell({ ...about, outcome: "replaced", newNumber: prNumber });
      }
      return finish();
    }
    const why = whyNotOurs(pr) ?? (await whyNotReady(fresh));
    if (why !== undefined || !isPublished(fresh)) {
      return tell({ ...about, outcome: "kept", why: why ?? "there is no new pull request" });
    }
    const text = commentFor(fresh.prNumber);
    await patiently(async () => {
      // The answer to an earlier try may have been lost.
      if (!(await hasComment(text))) {
        await github.comment(old.prNumber, text);
      }
    });
    const again = await readPull(old);
    const whyNow = whyNotOurs(again);
    if (whyNow !== undefined) {
      return tell({ ...about, outcome: "kept", why: whyNow });
    }
    if (typeof again !== "string" && again.isOpen) {
      await patiently(() => github.close(old.prNumber));
      await tell({ ...about, outcome: "replaced", newNumber: fresh.prNumber });
    }
    return finish();
  };

  return {
    async plan(base, found) {
      const records = await checkpoints.list();
      if (latest?.base !== base || latest.undecided.length > 0) {
        latest = await lookAtAll(base, found, records);
      }
      const { jobs, undecided } = latest;
      const rebuilds = [...records.map(({ job }) => job).filter(({ replaces }) => replaces !== undefined), ...jobs];
      const isCovered = (job: Job): boolean => rebuilds.some((one) => one.id !== job.id && isSameWork(one, job, true))
        || undecided.some((one) => isSameWork(one, job, false));
      const scouted = [...(found.debt?.jobs ?? []), ...(found.debt?.risky ?? []), ...(found.deps?.jobs ?? [])];
      return { jobs, covered: new Set(scouted.filter(isCovered).map(({ id }) => id)) };
    },

    async settle() {
      const settled = await readSettled(file);
      for (const chain of chainsOf(await checkpoints.list())) {
        const fresh = chain.filter(({ job }) => job.replaces !== undefined).map(({ checkpoint }) => finalStateOf(checkpoint)).findLast((state) => state !== undefined);
        if (fresh === undefined) {
          continue;
        }
        const isOlder = ({ job, prNumber, outcome }: Published): boolean =>
          rebuildNumber(job) < rebuildNumber(fresh.job) && outcome !== "merged" && !settled.has(prNumber);
        for (const old of publishedIn(chain).filter(isOlder)) {
          await orLog(old.prNumber, async () => {
            try {
              await settleOne(old, fresh, settled);
            } catch (error) {
              if (!(error instanceof GitHubRefusal)) {
                throw error;
              }
              await tell({ number: old.prNumber, jobId: old.job.id, newJobId: fresh.job.id, outcome: "kept", why: `GitHub refused to close it: ${error.message}` });
            }
          });
        }
      }
    },
  };
}
