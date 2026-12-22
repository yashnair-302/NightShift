/* Saved jobs and a fake GitHub for the tests of the rebuilds and of the groups. */
import path from "node:path";
import type { JobRecord } from "../src/checkpoint-store.ts";
import type { PullRequest } from "../src/github.ts";
import { initialState, type Job, type JobState, type PackageUpdate } from "../src/job.ts";
import { READY } from "../src/pull-requests.ts";
import { createRebuilds, type Found, type RebuildNews, type RebuildOptions, type SplitNews } from "../src/rebuild.ts";
import type { StepLogEntry } from "../src/step-log.ts";
import { fastClock } from "./fake-sonar.ts";
import { temporaryDirectory } from "./helpers.ts";

const PLACE = { githubRepo: "owner/target", baseBranch: "master" };

export const update = (to: string, name = "left-pad"): PackageUpdate =>
  ({ kind: "update", name, from: "1.0.0", to, range: "^1.0.0", level: "minor", vulnerability: null, releasedAt: null });
export const packageJob = (id: string, to: string, name?: string): Job =>
  ({ id, title: id, instructions: `Update to ${to}.`, mayMergeAlone: true, package: update(to, name) });
export const debtJob = (id: string, line = 1): Job =>
  ({ id, title: id, instructions: `Fix line ${line}.`, file: "a.ts", rule: "typescript:S1", issues: [{ line, message: "Prefer that." }], sonarType: "CODE_SMELL" });
export const lockfileJob = (id: string, name: string): Job =>
  ({ id, title: id, instructions: "npm does it.", package: { kind: "lockfile", packages: [{ name, severity: "high" }] } });

/** A finished job that passed everything and waits for a person, unless told otherwise. */
export function ready(job: Job, number: number, changes: Partial<JobState> = {}): JobState {
  const commit = `commit-${number}`;
  return {
    ...initialState(job), commit, resetTo: commit, baseCommit: "base-1", prNumber: number, prUrl: `url-${number}`, outcome: "parked", parkReason: READY, isFinal: true,
    checks: { tests: "passed", skeptic: "passed", gate: "passed", others: "there are none" }, ...changes,
  };
}
export const parkedWithout = (job: Job, reason = "both tries failed", baseCommit = "base-2"): JobState =>
  ({ ...initialState(job), baseCommit, outcome: "parked", parkReason: reason });

export const finished = (state: JobState): JobRecord =>
  ({ version: 1, job: state.job, checkpoint: { state: { nodes: { log: { content: state } } } } as unknown as JobRecord["checkpoint"] });
export const unfinished = (job: Job): JobRecord => ({ version: 1, job, checkpoint: null });
export const replacing = (job: Job, old: Job, number: number, baseCommit = "base-2"): Job =>
  ({ ...job, replaces: { jobId: old.id, number, url: `url-${number}`, baseCommit } });

export const found = (debt: Partial<NonNullable<Found["debt"]>> = {}, deps: Partial<NonNullable<Found["deps"]>> = {}): Found =>
  ({ debt: { jobs: [], skipped: [], risky: [], ...debt }, deps: { jobs: [], skipped: [], ...deps } });

export type Moment = "before comment" | "after comment" | "before close" | "after close";
export const MOMENTS: Moment[] = ["before comment", "after comment", "before close", "after close"];

interface Extra {
  damaged?: string[];
  /** The merge commits that each base commit holds. */
  merges?: Record<string, string[]>;
  options?: Partial<RebuildOptions>;
}

/** `pulls` says how each pull request differs from an open one without a conflict. */
export async function setUp(records: JobRecord[], pulls: Record<number, Partial<PullRequest>> = {}, { damaged = [], merges = {}, options = {} }: Extra = {}) {
  const root = await temporaryDirectory();
  const github = { pulls, comments: {} as Record<number, string[]>, reads: 0, dieAt: undefined as Moment | undefined, onComment: () => {}, failure: undefined as Error | undefined };
  const written: StepLogEntry[] = [];
  const clock = fastClock();
  let died = () => {};
  const death = new Promise<void>((resolve) => {
    died = resolve;
  });
  /** The process dies here: this call never comes back. */
  const reach = async (moment: Moment): Promise<void> => {
    if (github.dieAt === moment) {
      github.dieAt = undefined;
      died();
      await new Promise(() => {});
    }
  };
  const jobOf = (number: number): string => records.find(({ checkpoint }) => JSON.stringify(checkpoint).includes(`"prNumber":${number},`))?.job.id ?? "none";
  const file = path.join(root, "rebuilds.json");
  /** Each call is a new process. */
  const start = (more: Partial<RebuildOptions> = {}) => createRebuilds({
    checkpoints: { list: async () => [...records], damaged: async () => damaged.map((jobId) => ({ jobId, reason: "broken" })) },
    contains: async (commit, base) => merges[base]?.includes(commit) === true,
    github: {
      async read(number) {
        github.reads += 1;
        if (github.failure !== undefined) {
          throw github.failure;
        }
        return {
          number, url: `https://github.com/owner/target/pull/${number}`, isOpen: true, isMerged: false, isDraft: false, mergeable: true,
          baseRepo: "owner/target", baseBranch: "master", headRepo: "owner/target", headBranch: `nightshift/${jobOf(number)}`,
          headCommit: `commit-${number}`, mergeCommit: null, body: "", ...github.pulls[number],
        };
      },
      comments: async (number) => github.comments[number] ?? [],
      async comment(number, body) {
        await reach("before comment");
        github.comments[number] = [...(github.comments[number] ?? []), body];
        github.onComment();
        await reach("after comment");
      },
      async close(number) {
        await reach("before close");
        github.pulls[number] = { ...github.pulls[number], isOpen: false };
        await reach("after close");
      },
    },
    place: PLACE, patiently: (work) => work(), clock, log: { write: async (entry) => void written.push(entry) }, file, ...options, ...more,
  });
  const news = () => written.filter(({ event }) => event === "rebuild").map(({ data }) => data as unknown as RebuildNews);
  const splits = () => written.filter(({ event }) => event === "split").map(({ data }) => data as unknown as SplitNews);
  return { github, start, rebuilds: start(), news, splits, written, clock, death, records, file };
}

export const CONFLICT: Partial<PullRequest> = { mergeable: false };
