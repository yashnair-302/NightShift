import path from "node:path";
import { readText } from "./atomic-file.ts";
import { createFileCheckpointStore, type DamagedJob } from "./checkpoint-store.ts";
import { FLAKY_FILE, readFlakyState } from "./flaky-check.ts";
import { flakyFactsIn, type FlakyFacts } from "./flaky-story.ts";
import { plainOrder } from "./foreman.ts";
import type { Git } from "./git.ts";
import { guardNewsIn, type GuardNews } from "./guard-news.ts";
import { isGroup, PERSON_DECIDES, updatesOf, type FirstFailure, type Job, type JobState, type Review } from "./job.ts";
import {
  baseIn, debtIn, goneTime, jobOf, jobTime, lastSignIn, rebuildsIn, rejectionsIn, spentIn, splitsIn, stopReason, timelineIn, troublesIn, useByRole,
  type DebtCount, type Event, type Rejection, type RoleUse, type Span,
} from "./log-story.ts";
import { tryMerges, type MergeTry } from "./merge-order.ts";
import { readMerges, type Merge } from "./merged.ts";
import { checksOf, groupOf, hasMoved, readChange, reviewNow, type ChangeFacts, type Check, type Known, type PullGroup } from "./pull-facts.ts";
import type { PullRequestReport } from "./pull-request-watch.ts";
import { READY } from "./pull-requests.ts";
import { createFileQueue, type QueueEntry } from "./queue.ts";
import { othersPassed, type RebuildNews, type SplitNews } from "./rebuild.ts";
import { describeReview, reviewOf } from "./review.ts";
import type { Settings } from "./settings.ts";
import { SetupError } from "./setup-error.ts";
import { queueFileOf, readShift, type ShiftRecord } from "./shift-record.ts";
import { nameJob } from "./simple-words.ts";
import { ASSUMED_PART, type Spent } from "./spending.ts";
import { readLog, type LoggedEntry } from "./step-log.ts";
import { finalStateOf } from "./workflow.ts";

export const RECHECK_FILE = "pull-requests.json";

export interface ReportPlace {
  settings: Pick<Settings, "targetRepo" | "githubRepo" | "baseBranch" | "sonarProjectKey" | "maxMergeFiles" | "maxMergeLines">;
  stateFolder: string;
  runsFolder: string;
  git: Git;
  now?: () => Date;
}

export interface OpenPull {
  job: Job;
  number: number;
  /** Made by code from the fork's own address. */
  link: string;
  /** Why a person must look first. Empty means that it is ready to merge. */
  reasons: string[];
  isFromEarlierNight: boolean;
  /** Null if the pull request does not hold it, as far as is known. */
  commit: string | null;
  /** Another open pull request does the same work again, so this one's fixes must not count twice. */
  isRebuilt: boolean;
  group: PullGroup;
  /** Why nobody needs it any more, or null. */
  closeBecause: string | null;
  /** Tests, Skeptic, quality gate and conflict. */
  checks: Check[];
  /** Null if it is not known. */
  change: ChangeFacts | null;
  /** The Skeptic's review of exactly this commit, or null if there is none. */
  review: Review | null;
  firstFailure: FirstFailure | null;
}

/** Every part of the report that tells ready pull requests from the others asks this. */
export const isReady = ({ reasons }: OpenPull): boolean => reasons.length === 0;

export interface FinishedJob {
  state: JobState;
  link: string | null;
}

/**
 * Whether a job without a pull request waits for a person's decision. Any other parked one was only given up, and the
 * packages of a group get jobs of their own.
 */
export const needsDecision = ({ state }: FinishedJob): boolean => !isGroup(state.job) && state.parkReason?.startsWith(PERSON_DECIDES) === true;

export interface LeftOut {
  reason: string;
  names: string[];
  /** What each of them is in words for the pages, in the same order. Absent in older saved facts. */
  titles?: string[];
}

export interface ReportFacts {
  record: ShiftRecord;
  /** When these facts were collected. */
  seenAt: string;
  /** The target's project on SonarQube Cloud. */
  sonarLink: string;
  /** What this shift's files do not tell, in words. */
  notKnown: string[];
  timeline: Span[];
  /** The languages and package tools that the shift found, in words. Absent in older saved facts. */
  project?: { text: string; hasNpm: boolean };
  /** The jobs of the timeline that did not end in this shift. Absent in older saved facts. */
  unfinished?: Job[];
  /** The shift's own end, or null if none was recorded. */
  stoppedBecause: string | undefined;
  /** Why the shift does not start again by itself, if there is news about that. Absent in older saved facts. */
  guard?: GuardNews;
  lastSign: string;
  ranMs: number;
  /** The jobs that ended in this shift. */
  finished: FinishedJob[];
  open: OpenPull[];
  /** When the pull requests were checked again, or null. */
  recheckedAt: string | null;
  parked: FinishedJob[];
  /** Jobs that are held back, because their saved state cannot be read. */
  damaged: DamagedJob[];
  merged: FinishedJob[];
  /** The merges that the crew itself made. Absent in older saved facts. */
  merges?: Merge[];
  /** Pull requests of this shift that a person merged or closed. */
  decided: { job: Job; link: string; how: "merged" | "closed" }[];
  /** One for each open pull request that is not to be closed, in the order of `open`. */
  mergeOrder: MergeTry[];
  rejected: (Rejection & { title: string })[];
  secondTry: FinishedJob[];
  troubles: Event[];
  /** Null if it is not known. */
  leftOut: LeftOut[] | null;
  /** The groups of updates that did not pass, and why. */
  splits: (SplitNews & { link: string | null })[];
  /** What became of the conflicting and the outdated pull requests. */
  rebuilds: (RebuildNews & { title: string; link: string; newLink: string | null })[];
  flaky: FlakyFacts;
  debt: { start: DebtCount | undefined; end: DebtCount | undefined };
  roles: RoleUse[];
  spent: Spent;
  capReachedAt: string | null;
  /** Whether the cap was only reached with an assumed amount for the runs of unknown cost. */
  isCapAssumed: boolean;
  jobMs: number;
}

interface Recheck {
  time: string;
  pullRequests: PullRequestReport[];
}

export async function readJson(file: string): Promise<unknown> {
  const text = await readText(file);
  try {
    return text === undefined ? undefined : (JSON.parse(text) as unknown);
  } catch {
    return undefined;
  }
}

async function readRecheck(folder: string): Promise<Recheck | undefined> {
  const value = (await readJson(path.join(folder, RECHECK_FILE))) as Partial<Recheck> | null | undefined;
  return typeof value?.time === "string" && Array.isArray(value.pullRequests) ? (value as Recheck) : undefined;
}

/** Why the pull request itself is not ready, as the recheck found it. */
function recheckReasons(report: PullRequestReport | undefined, state: JobState): string[] {
  if (report === undefined) {
    return ["not rechecked at the end of the shift"];
  }
  if (report.state !== "open") {
    return [report.state === "unreadable" ? `it could not be read again: ${report.problem}` : `it is ${report.state}`];
  }
  const { hasConflict, headCommit, gate, gateReason, newIssues } = report;
  return [
    ...(hasConflict === true ? ["it has a conflict with the base branch"] : []),
    ...(hasConflict === null ? ["GitHub does not say yet whether it has a conflict"] : []),
    ...(headCommit === state.resetTo ? [] : [`it now holds commit ${headCommit}, which the crew did not check`]),
    ...(gate === "passed" ? [] : [`the quality gate: ${gate}${gateReason === null ? "" : `, ${gateReason}`}`]),
    ...((newIssues?.total ?? 0) === 0 ? [] : [`the gate passed, but it adds ${newIssues!.total} new SonarQube issues`]),
  ];
}

/** What the crew's own checks say about the commit that it pushed last. */
function checkReasons(state: JobState): string[] {
  const { checks, commit, resetTo, reviews } = state;
  if (commit !== resetTo) {
    return ["a second try was rejected before its push, so the pull request holds the first one"];
  }
  const review = reviewOf({ commit: resetTo, ...(reviews === undefined ? {} : { reviews }) });
  const others = checks.others ?? "no result";
  return [
    ...(checks.tests === "passed" ? [] : [`the tests: ${checks.tests ?? "no result"}`]),
    ...(checks.gate === "passed" ? [] : [`the quality gate during the job: ${checks.gate ?? "no result"}`]),
    ...(othersPassed(others) ? [] : [`the other GitHub checks: ${others}`]),
    ...(review === undefined ? ["the Skeptic has not reviewed exactly this commit"] : []),
    ...(review === undefined || review.verdict === "approve" ? [] : [`the Skeptic, an AI model, ${describeReview(review)}`]),
    ...(review?.facts ?? []),
  ];
}

function jobReasons(job: Job): string[] {
  const { risky, mayMergeAlone } = job;
  const isMajor = updatesOf(job).some(({ level }) => level === "major");
  if (isMajor || risky === true) {
    return [isMajor ? "it is a major update" : "the debt scout, an AI model, thought this fix risky"];
  }
  return mayMergeAlone === true ? [] : ["this kind of change always needs a person"];
}

function whyLookFirst(state: JobState, report: PullRequestReport | undefined): string[] {
  const reasons = [...new Set([...recheckReasons(report, state), ...checkReasons(state), ...jobReasons(state.job)])];
  const { parkReason } = state;
  // For example a draft, or a merge that GitHub refused.
  return reasons.length === 0 && parkReason !== null && parkReason !== READY ? [parkReason] : reasons;
}

/** Reasons that differ only in their details count as one. */
function groupOfReason(reason: string): string {
  const groups: [string, string][] = [
    ["the agent", "left out by the debt scout, an AI model"],
    ["held back by the foreman", "held back by the foreman, an AI model, for a job on the same file"],
    ["stopped: ", "stopped with an error"],
    ["its saved state cannot be read", "held back, because the saved state of the job cannot be read"],
  ];
  const known = groups.find(([start]) => reason.startsWith(start))?.[1];
  return known ?? (reason.includes("days old unless it fixes") ? "released too recently, or at an unknown time" : reason);
}

interface ScoutSkip { id?: unknown; name?: unknown; file?: unknown; rule?: unknown; reason?: unknown }

function nameOfSkip({ name, file, rule }: ScoutSkip): string {
  return typeof name === "string" ? name : `${String(rule)} in ${typeof file === "string" ? file : "the project"}`;
}

const titleOfSkip = ({ name, file }: ScoutSkip): string =>
  (typeof name === "string" ? `The package ${name}` : `What SonarQube found in ${typeof file === "string" ? file : "the project as a whole"}`);

async function findLeftOut(stateFolder: string, entries: readonly LoggedEntry[], queue: readonly QueueEntry[], start: string): Promise<LeftOut[]> {
  const found: { name: string; title: string; reason: string }[] = [];
  // A job of the queue is told about there, such as a risky fix that a person must merge.
  const known = new Set(queue.map(({ job }) => job.id));
  for (const [folder, step] of [["debt", "scout"], ["dependencies", "dependency-scout"]] as const) {
    // The list may be from an earlier night if this scout never finished.
    if (!entries.some((entry) => entry.step === step && entry.event === "finished")) {
      continue;
    }
    const list = (await readJson(path.join(stateFolder, "scouts", folder, "skipped.json"))) as { skipped?: unknown } | undefined;
    const skips = Array.isArray(list?.skipped) ? (list.skipped as ScoutSkip[]) : [];
    found.push(...skips.filter(({ id }) => !known.has(String(id))).map((skip) => ({ name: nameOfSkip(skip), title: titleOfSkip(skip), reason: String(skip.reason) })));
  }
  for (const { job, status, reason, updatedAt } of queue) {
    if (updatedAt >= start && (status === "skipped" || status === "queued")) {
      found.push({ name: job.id, title: nameJob(job), reason: status === "queued" ? "still in the queue when the shift ended" : reason ?? "no reason given" });
    }
  }
  // Work of finished jobs, as the latest plan decided. It is in no queue, so only the log knows.
  const latestPlan = entries.findLast(({ step, event, data }) => step === "queue" && event === "finished" && data !== undefined);
  const neverAgain = latestPlan?.data?.["neverAgain"];
  for (const { title, why } of Array.isArray(neverAgain) ? (neverAgain as Record<string, unknown>[]) : []) {
    found.push({ name: String(title), title: String(title), reason: String(why) });
  }
  const groups = new Map<string, { names: string[]; titles: string[] }>();
  for (const { name, title, reason } of found) {
    const group = groups.get(groupOfReason(reason)) ?? { names: [], titles: [] };
    group.names.push(name);
    group.titles.push(title);
    groups.set(groupOfReason(reason), group);
  }
  return [...groups].map(([reason, group]) => ({ reason, ...group })).toSorted((one, other) => other.names.length - one.names.length);
}

const passedAll = ({ attempt, commit, resetTo, checks }: JobState): boolean =>
  attempt > 1 && commit === resetTo && checks.tests === "passed" && checks.skeptic === "passed" && checks.gate === "passed" && checks.others !== "failed";

/** Jobs that were cut off without a line about it. */
function cutOffJobs(record: ShiftRecord, queue: readonly QueueEntry[], lastSign: string): Event[] {
  return record.finished ? [] : queue.filter(({ status }) => status === "running")
    .map(({ job }) => ({ time: lastSign, kind: "unfinished", text: `job ${job.id} is unfinished; it continues in the next shift` }));
}

/** The newest shift's record. */
export async function readLatest(stateFolder: string): Promise<ShiftRecord> {
  const record = await readShift(stateFolder);
  if (record === undefined) {
    throw new SetupError("There is no shift to report on yet.");
  }
  return record;
}

const workAgain = ({ replaces }: Job): string => (replaces?.because === undefined ? "does the same work again" : "updates to a newer version");

/** Why a conflicting or outdated pull request is not needed any more, or null. */
function whyClose(pull: OpenPull, open: readonly OpenPull[], rebuilds: readonly RebuildNews[]): string | null {
  const newer = open.find(({ job }) => job.replaces?.number === pull.number);
  if (newer !== undefined && isReady(newer)) {
    return `pull request ${newer.number} ${workAgain(newer.job)} and is ready to merge`;
  }
  return rebuilds.some(({ number, outcome }) => number === pull.number && outcome === "fixed")
    ? "it conflicts with the base branch, and the scouts no longer find its work there"
    : null;
}

const GROUP_ORDER: PullGroup[] = ["ready", "look", "not yet", "close"];

/** What the files of an earlier shift cannot tell, because they are about the newest one or gone. */
function findUnknown(isEarlier: boolean, entries: readonly LoggedEntry[], withoutState: number): string[] {
  return [
    ...(entries.length === 0 ? ["everything that its log would say, because the log is missing or empty"] : []),
    ...(isEarlier ? ["which work was left out, and which jobs were held back because their saved state could not be read"] : []),
    ...(withoutState === 0 ? [] : [`what became of ${withoutState} of its finished jobs, because their saved state is gone`]),
  ];
}

/**
 * Everything the report says, from the files on disk and the target's own git objects. It asks no model and no service.
 * `earlier` is the record of an earlier shift; what the state folder says only about the newest one is then not known.
 */
export async function collectFacts(place: ReportPlace, earlier?: ShiftRecord): Promise<ReportFacts> {
  const { settings, stateFolder, runsFolder, git, now = () => new Date() } = place;
  const record = earlier ?? (await readLatest(stateFolder));
  const folder = path.join(runsFolder, record.folder);
  const entries = await readLog(folder);
  const recheck = await readRecheck(folder);
  const queue = earlier === undefined
    ? await createFileQueue({ file: path.join(stateFolder, queueFileOf(record)), hasFinished: async () => false }).entries()
    : [];
  const checkpoints = createFileCheckpointStore(stateFolder);
  const records = await checkpoints.list();
  const titles = new Map(records.map(({ job }) => [job.id, job.title]));

  const linkTo = (number: number): string => `https://github.com/${settings.githubRepo}/pull/${number}`;
  const endedNow = new Set(entries.filter(({ step, event }) => step === "log" && event === "finished").map(({ jobId }) => jobId));
  // The state folder also holds the jobs of later shifts.
  const belongs = ({ job: { id } }: JobState): boolean =>
    earlier === undefined || endedNow.has(id) || recheck?.pullRequests.some(({ jobId }) => jobId === id) === true;
  const states = records.map(({ checkpoint }) => finalStateOf(checkpoint)).filter((state) => state !== undefined).filter(belongs);
  const finished = states.filter(({ job }) => endedNow.has(job.id))
    .map((state): FinishedJob => ({ state, link: state.prNumber === null ? null : linkTo(state.prNumber) }));

  const rebuilds = rebuildsIn(entries);
  const splits = splitsIn(entries);
  const closedByCrew = new Set([
    ...rebuilds.filter(({ outcome }) => outcome === "replaced").map(({ number }) => number),
    ...splits.filter(({ outcome }) => outcome === "split").map(({ number }) => number),
  ]);
  const open: OpenPull[] = [];
  const knownOf = new Map<OpenPull, Known>();
  const decided: ReportFacts["decided"] = [];
  for (const state of states) {
    const { job, prNumber: number, outcome } = state;
    if (number === null || outcome === "merged") {
      continue;
    }
    const report = recheck?.pullRequests.find(({ jobId, number: found }) => jobId === job.id && found === number);
    const link = linkTo(number);
    if (closedByCrew.has(number) && report?.state !== "open") {
      continue;
    }
    if (report?.state === "merged" || report?.state === "closed") {
      if (endedNow.has(job.id)) {
        decided.push({ job, link, how: report.state });
      }
      continue;
    }
    const known = { state, report };
    const pull: OpenPull = {
      job, number, link, reasons: whyLookFirst(state, report), isFromEarlierNight: !endedNow.has(job.id), commit: hasMoved(known) ? null : state.resetTo,
      isRebuilt: false, group: "look", closeBecause: null, checks: [], change: await readChange(git, settings.targetRepo, known, settings),
      review: reviewNow(known) ?? null, firstFailure: state.firstFailure ?? null,
    };
    open.push(pull);
    knownOf.set(pull, known);
  }
  for (const pull of open) {
    const newer = open.find(({ job }) => job.replaces?.number === pull.number);
    if (newer !== undefined) {
      pull.isRebuilt = true;
      pull.reasons.push(`pull request ${newer.number} ${workAgain(newer.job)}`);
    }
  }
  for (const pull of open) {
    pull.closeBecause = whyClose(pull, open, rebuilds);
    pull.group = groupOf(knownOf.get(pull)!, isReady(pull), pull.closeBecause);
  }
  const byJob = plainOrder(open.map(({ job }) => job)).map((job) => open.find((one) => one.job === job)!);
  // Else a ready one could be listed as conflicting with one that nobody should merge without a look.
  const ordered = GROUP_ORDER.flatMap((group) => byJob.filter((pull) => pull.group === group));
  const mergeOrder = await tryMerges(
    git, settings.targetRepo, baseIn(entries), ordered.filter(({ group }) => group !== "close").map(({ job, commit }) => ({ id: job.id, commit })),
  );
  ordered.forEach((pull, index) => {
    pull.checks = checksOf(knownOf.get(pull)!, mergeOrder[index]);
  });
  const lastSign = lastSignIn(entries.filter(({ jobId }) => jobId !== "reporter")) ?? record.start;
  const guard = guardNewsIn(entries);
  const project = entries.findLast(({ event }) => event === "project");
  const merged = finished.filter(({ state }) => state.outcome === "merged");
  const end = Date.parse(record.finishedAt ?? lastSign);
  const timeline = timelineIn(entries);
  const inTimeline = new Set(timeline.filter(({ kind }) => kind === "job").map((span) => jobOf(span).id));

  return {
    record,
    seenAt: now().toISOString(),
    sonarLink: `https://sonarcloud.io/project/overview?id=${encodeURIComponent(settings.sonarProjectKey)}`,
    notKnown: findUnknown(earlier !== undefined, entries, endedNow.size - finished.length),
    timeline,
    unfinished: records.map(({ job }) => job).filter(({ id }) => inTimeline.has(id) && !endedNow.has(id)),
    stoppedBecause: record.finished ? undefined : stopReason(entries),
    ...(guard === undefined ? {} : { guard }),
    ...(project?.detail === undefined ? {} : { project: { text: project.detail, hasNpm: project.data?.["hasNpm"] === true } }),
    lastSign,
    ranMs: Math.max(0, end - Date.parse(record.start) - goneTime(entries)),
    finished,
    open: ordered,
    recheckedAt: recheck?.time ?? null,
    parked: finished.filter(({ state }) => state.outcome === "parked" && state.prNumber === null),
    damaged: earlier === undefined ? await checkpoints.damaged() : [],
    merged,
    merges: await readMerges(git, settings.targetRepo, merged, entries),
    decided,
    mergeOrder,
    rejected: rejectionsIn(entries).map((rejection) => ({ ...rejection, title: titles.get(rejection.jobId) ?? rejection.jobId })),
    secondTry: finished.filter(({ state }) => state.firstFailure !== undefined && state.firstFailure !== null && passedAll(state)),
    troubles: [...troublesIn(entries), ...cutOffJobs(record, queue, lastSign)],
    leftOut: earlier === undefined ? await findLeftOut(stateFolder, entries, queue, record.start) : null,
    splits: splits.map((news) => ({ ...news, link: news.number === undefined ? null : linkTo(news.number) })),
    rebuilds: rebuilds.map((news) => ({
      ...news,
      title: titles.get(news.jobId) ?? news.jobId,
      link: linkTo(news.number),
      newLink: news.newNumber === undefined ? null : linkTo(news.newNumber),
    })),
    flaky: flakyFactsIn(entries, (await readFlakyState(path.join(stateFolder, FLAKY_FILE))).counts, record.finished),
    debt: { start: debtIn(entries, "start"), end: debtIn(entries, "end") },
    roles: useByRole(entries),
    spent: spentIn(entries),
    capReachedAt: entries.find(({ event }) => event === "cap")?.time ?? null,
    isCapAssumed: entries.find(({ event }) => event === "cap")?.detail?.includes(ASSUMED_PART) === true,
    jobMs: jobTime(entries),
  };
}
