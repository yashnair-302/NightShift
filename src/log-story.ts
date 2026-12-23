import { isJobStep, isLimitPause, type LimitPause } from "./limit-pause.ts";
import type { RebuildNews, SplitNews } from "./rebuild.ts";
import { readRestart, type Restart } from "./restart.ts";
import { amountOr, createTally, type Spent } from "./spending.ts";
import type { LoggedEntry } from "./step-log.ts";
import { count, oneLine } from "./text.ts";

const MINUTE_MS = 60_000;
/** The heartbeat writes every minute, so a longer silence means that something was wrong. */
export const LONGEST_GAP_MS = 5 * MINUTE_MS;
/** The same for a log from before that, when it wrote every 10 minutes. */
const LONGEST_OLD_GAP_MS = 15 * MINUTE_MS;
const REJECTED = "rejected: ";
const NEEDS_PERSON = "needs a person: ";
const NO_REVIEW = "no review: ";
const NO_BRIEF = "no brief";
/** Long enough to recognise the cause in it. No page shows it as it is. */
const LONGEST_STEP_REASON = 1_500;
const STOPPED = "the shift stopped: ";

/** What sort of trouble it was, from which the report tells what it means for a person. */
export type TroubleKind =
  | "crash" | "stopped" | "cut short" | "timeout" | "fixer" | "scout" | "job" | "damaged" | "unfinished" | "recheck" | "report"
  | "worktree" | "no review" | "no brief" | "pause" | "gap" | "gave up" | "no task" | "other";

/** Something that the log shows, with the time of its line. The text may hold someone else's words. */
export interface Event {
  time: string;
  kind: TroubleKind;
  text: string;
  /** Absent in older logs and for everything that is no restart. */
  restart?: Restart;
  /** Only for a wait for the AI's usage limit. Absent in older saved facts. */
  limit?: LimitPause;
}

/** A part of the night, from one line of the log to another. */
export interface Span {
  kind: "job" | "pause" | "restart" | "gap";
  start: string;
  end: string;
  /** For a job, `jobOf` reads its id and its end from this. */
  label: string;
  /** Who started the shift again and why it had stopped. Absent in older logs. */
  restart?: Restart;
  /** Only for a wait for the AI's usage limit. Absent in older saved facts. */
  limit?: LimitPause;
  /** What the shift noted about the end of a job. Absent in older saved facts. */
  reason?: string;
  /** The important steps of a job in this part of the night. Absent in older saved facts. */
  steps?: StoryStep[];
}

export type StoryKind =
  | "started" | "went on" | "second try" | "changed" | "not changed" | "npm failed" | "late" | "tests passed" | "tests failed"
  | "approved" | "asks a person" | "rejected" | "forbidden" | "no review" | "opened" | "updated" | "not pushed"
  | "checks passed" | "checks failed" | "merged" | "parked" | "stopped";

export interface StoryStep {
  time: string;
  kind: StoryKind;
  /** Already on one line and cut. It may hold someone else's words. */
  reason?: string;
  /** The AI reviewer's sentence for someone who does not program. */
  simple?: string;
}

export interface Rejection {
  jobId: string;
  attempt: number;
  by: "a rule in code" | "the Skeptic, an AI model";
  reason: string;
  /** The AI reviewer's sentence for someone who does not program. */
  simple?: string;
}

export interface RoleUse {
  role: string;
  runs: number;
  inputTokens: number;
  outputTokens: number;
  /** Runs that gave no token counts. */
  runsWithoutTokens: number;
  spent: Spent;
}

export interface DebtCount {
  time: string;
  openIssues: number | null;
  vulnerablePackages: number | null;
}

const timeOf = ({ time }: LoggedEntry): number => Date.parse(time);

export function duration(ms: number): string {
  const minutes = Math.round(ms / MINUTE_MS);
  const hours = Math.floor(minutes / 60);
  return hours === 0 ? `${minutes} min` : `${hours} h ${minutes % 60} min`;
}

/** How long nothing ran before a restart: in seconds below two minutes, else in minutes. */
export const describeGone = (ms: number): string =>
  (ms < 2 * MINUTE_MS ? count(Math.round(ms / 1_000), "second") : count(Math.round(ms / MINUTE_MS), "minute"));

export function goneTime(entries: readonly LoggedEntry[]): number {
  return entries.filter(({ event }) => event === "restarted").reduce((sum, { data }) => sum + (amountOr(data?.["goneMs"]) ?? 0), 0);
}

/** The last line that the shift itself wrote. What the guard or a person noted after its end is no sign of life. */
export const lastSignIn = (entries: readonly LoggedEntry[]): string | undefined => entries.findLast((entry) => !isFromOutside(entry))?.time;

/** Lines that the guard, the app or a person wrote and not the shift itself. */
function isFromOutside({ event }: LoggedEntry): boolean {
  return event === "guard" || event === "setting";
}

const RUNS_UNTIL = "the shift runs until ";

/** What a restart line tells, with what the lines around it say about the work. */
function restartAt(entries: readonly LoggedEntry[], index: number): { restart?: Restart } {
  const { time, data } = entries[index]!;
  const known = readRestart(data);
  if (known === undefined) {
    return {};
  }
  const until = entries.find(({ detail }) => detail?.startsWith(RUNS_UNTIL) === true)?.detail?.slice(RUNS_UNTIL.length);
  const hadJob = entries.slice(0, index).findLast((entry) => isJobLine(entry) || entry.event === "restarted");
  const next = hadJob !== undefined && hadJob.event === "started" ? "job" : "work";
  const isOver = until !== undefined && Date.parse(until) <= Date.parse(time);
  const stoppedAt = new Date(Date.parse(time) - (amountOr(data?.["goneMs"]) ?? 0)).toISOString();
  return { restart: { ...known, stoppedAt, startedAt: time, to: isOver ? "close" : next } };
}

/** Each pause, from its own line to the next one that is no heartbeat. */
function pausesIn(entries: readonly LoggedEntry[]): { entry: LoggedEntry; end: LoggedEntry; isOpen: boolean }[] {
  const lines = entries.filter(({ event }) => event !== "heartbeat");
  return lines.flatMap((entry, index) => {
    const after = lines[index + 1];
    return entry.event === "paused" ? [{ entry, end: after ?? entries.at(-1)!, isOpen: after === undefined }] : [];
  });
}

/** What a wait for the usage limit was, or nothing for any other pause. */
function limitIn(entry: LoggedEntry, end: LoggedEntry, isOpen: boolean): { limit?: LimitPause } {
  if (!isLimitPause(entry.detail ?? "")) {
    return {};
  }
  const how = end.event === "resumed" ? "went on" : "cut off";
  return { limit: { from: entry.time, to: end.time, end: isOpen ? "open" : how, isJob: isJobStep(entry) } };
}

function describePauses(entries: readonly LoggedEntry[]): Event[] {
  return pausesIn(entries).map(({ entry, end, isOpen }) => {
    const length = duration(timeOf(end) - timeOf(entry));
    const note = isOpen ? ", with no line after it" : "";
    return { time: entry.time, kind: "pause", text: `pause of ${length}${note} (${entry.jobId}, ${entry.step}): ${entry.detail ?? "no reason given"}`, ...limitIn(entry, end, isOpen) };
  });
}

const isBeat = ({ event }: LoggedEntry): boolean => event === "heartbeat";
/** The heartbeats of every minute start with these words, and older ones do not. */
const isFrequent = (beat: LoggedEntry | undefined): boolean => beat?.detail?.startsWith("NightShift ") === true;

/** The long silences. A restart already names its own gap. */
function gapsIn(entries: readonly LoggedEntry[]): { start: string; end: string; text: string }[] {
  // A log may hold both kinds, if a newer version went on with the shift. Before the first one, that one counts.
  let isNew = isFrequent(entries.find(isBeat));
  return entries.flatMap((entry, index) => {
    const before = entries[index - 1];
    isNew = before !== undefined && isBeat(before) ? isFrequent(before) : isNew;
    if (before === undefined || entry.event === "restarted" || isFromOutside(entry)) {
      return [];
    }
    const gap = timeOf(entry) - timeOf(before);
    return gap > (isNew ? LONGEST_GAP_MS : LONGEST_OLD_GAP_MS) ? [{ start: before.time, end: entry.time, text: `nothing was logged for ${duration(gap)}` }] : [];
  });
}

/** How the shift's own failures start, as `shift.ts` and `cli.ts` write them. */
const SHIFT_FAILURES: [string, TroubleKind][] = [
  [STOPPED, "stopped"],
  ["job ", "job"],
  ["the debt scout", "scout"],
  ["the dependency scout", "scout"],
  ["fetching the base branch", "scout"],
  ["the pull request recheck", "recheck"],
  ["the report", "report"],
];

function kindOfFailure({ jobId, detail = "" }: LoggedEntry): TroubleKind {
  if (detail.includes("its saved state cannot be read")) {
    return "damaged";
  }
  if (jobId === "scout" || jobId === "dependency-scout") {
    return "scout";
  }
  if (jobId === "worktrees") {
    return "worktree";
  }
  return (jobId === "shift" ? SHIFT_FAILURES.find(([start]) => detail.startsWith(start))?.[1] : undefined) ?? "other";
}

function describeFailure(entry: LoggedEntry): Omit<Event, "time"> | undefined {
  const { jobId, step, event, detail = "no reason given" } = entry;
  if (event === "restarted") {
    return { kind: "crash", text: `crash or stop: ${detail}` };
  }
  if (event === "guard") {
    const kinds = new Map<unknown, TroubleKind>([["gave up", "gave up"], ["damaged", "gave up"], ["no task", "no task"]]);
    const kind = kinds.get(entry.data?.["is"]);
    return kind && { kind, text: detail };
  }
  if (event === "unfinished") {
    return jobId === "shift" ? { kind: "cut short", text: `stopped by the end time or the cap: ${detail}` } : undefined;
  }
  if (event === "timeout") {
    return { kind: "timeout", text: `${jobId}: ${detail}` };
  }
  if (event !== "failed") {
    return undefined;
  }
  if (["shift", "foreman", "scout", "dependency-scout", "rebuild", "worktrees", "flaky-tests", "approvals"].includes(jobId)) {
    return { kind: kindOfFailure(entry), text: jobId === "shift" || jobId === "worktrees" ? detail : `${jobId}: ${detail}` };
  }
  // The shift itself reports a job that stopped. These two agents fail without stopping one.
  const silent = ([[NO_REVIEW, "no review"], [NO_BRIEF, "no brief"]] as const).find(([start]) => detail.startsWith(start));
  return silent && { kind: silent[1], text: `${jobId}, ${step}: ${detail}` };
}

/** The Tirion runs that ended badly, which are no verdict about a change. */
function badRunsIn(entries: readonly LoggedEntry[]): Event[] {
  return entries.filter(({ event, detail }) => event === "tirion" && detail !== "success" && detail !== "temporary").map(({ time, jobId, attempt, detail, data }) => {
    const isTimeout = data?.["timedOut"] === true || data?.["exitCode"] === 143;
    const end = isTimeout ? "timeout" : `ended as "${detail ?? "unknown"}"`;
    return { time, kind: isTimeout ? "timeout" : "fixer", text: `${jobId}, try ${attempt}: the fixer's run: ${end}` };
  });
}

/** Everything that went wrong, oldest first. The reporter runs after the shift and is told about elsewhere. */
export function troublesIn(all: readonly LoggedEntry[]): Event[] {
  const entries = all.filter(({ jobId }) => jobId !== "reporter");
  const lastRestart = entries.findLastIndex(({ event }) => event === "restarted");
  const failures = entries.flatMap((entry, index): Event[] => {
    // Once the shift runs again, it does not matter any more that it could not start by itself.
    const isHistory = entry.event === "guard" && index < lastRestart;
    const failure = isHistory ? undefined : describeFailure(entry);
    return failure === undefined ? [] : [{ time: entry.time, ...failure, ...(entry.event === "restarted" ? restartAt(entries, index) : {}) }];
  });
  const gaps = gapsIn(entries).map(({ start, text }): Event => ({ time: start, kind: "gap", text }));
  return [...failures, ...badRunsIn(entries), ...describePauses(entries), ...gaps]
    .toSorted((one, other) => Date.parse(one.time) - Date.parse(other.time));
}

const isJobLine = ({ jobId, step, detail }: LoggedEntry): boolean => jobId === "shift" && step === "shift" && detail?.startsWith("job ") === true;

/** What earlier lines of a job say about a later one. */
interface Seen {
  hasStart: boolean;
  hasPull: boolean;
  npm?: string | undefined;
  opinion?: string | undefined;
}

type Told = Omit<StoryStep, "time">;

const simpleIn = ({ data }: Pick<LoggedEntry, "data">): { simple?: string } => {
  const simple = data?.["simple"];
  return typeof simple === "string" ? { simple } : {};
};

const REVIEWS = new Map<string, StoryKind>([["approve", "approved"], ["person", "asks a person"], ["reject", "rejected"]]);

function pushStep({ attempt, detail }: LoggedEntry, { hasStart, hasPull }: Seen): Told {
  if (detail !== undefined) {
    return { kind: "not pushed", reason: detail.startsWith(NEEDS_PERSON) ? detail.slice(NEEDS_PERSON.length) : detail };
  }
  // Without the start of the job in this log, nobody knows whether the first try was pushed too.
  return { kind: hasPull || (attempt > 1 && !hasStart) ? "updated" : "opened" };
}

function finishedStep(entry: LoggedEntry, seen: Seen): Told | undefined {
  const { step, detail } = entry;
  const reason = detail?.startsWith(REJECTED) === true ? detail.slice(REJECTED.length) : undefined;
  const either = (good: StoryKind, bad: StoryKind): Told => (reason === undefined ? { kind: good } : { kind: bad, reason });
  switch (step) {
    case "fix":
      return either("changed", seen.npm === reason ? "npm failed" : "not changed");
    case "tests":
      return either("tests passed", "tests failed");
    case "skeptic":
      // The review itself has a line of its own.
      return reason === undefined || seen.opinion === "reject" ? undefined : { kind: "forbidden", reason };
    case "push":
      return pushStep(entry, seen);
    case "babysit":
      return either("checks passed", "checks failed");
    case "merge":
      return detail === undefined ? { kind: "merged" } : undefined;
    case "park":
      return { kind: "parked" };
    default:
      return undefined;
  }
}

function startedStep({ step, attempt }: LoggedEntry): Told | undefined {
  if (step === "claim") {
    return { kind: "started" };
  }
  return step === "fix" && attempt > 1 ? { kind: "second try" } : undefined;
}

function failedStep(detail: string): Told | undefined {
  if (detail.startsWith(NO_BRIEF)) {
    return undefined;
  }
  return detail.startsWith(NO_REVIEW) ? { kind: "no review", reason: detail.slice(NO_REVIEW.length) } : { kind: "stopped", reason: detail };
}

/** The important step that a line of a job tells about, or undefined. */
function stepIn(entry: LoggedEntry, seen: Seen): Told | undefined {
  const { event, detail = "", data } = entry;
  switch (event) {
    case "started":
      return startedStep(entry);
    case "finished":
      return finishedStep(entry, seen);
    case "failed":
      return failedStep(detail);
    case "timeout":
      return { kind: "late", reason: detail };
    case "reviewed": {
      const kind = REVIEWS.get(detail);
      return kind && { kind, reason: String(data?.["reason"] ?? "no reason given"), ...simpleIn(entry) };
    }
    default:
      return undefined;
  }
}

function remember(seen: Seen, { step, event, detail }: LoggedEntry, kind: StoryKind | undefined): void {
  if (event === "started" && (step === "fix" || step === "skeptic")) {
    [seen.npm, seen.opinion] = [undefined, undefined];
  } else if (event === "npm") {
    seen.npm = detail;
  } else if (event === "reviewed") {
    seen.opinion = detail;
  }
  seen.hasStart ||= kind === "started";
  seen.hasPull ||= kind === "opened" || kind === "updated";
}

/** The important steps of a job between two lines of the log. The lines before them only help to understand these. */
function stepsIn(entries: readonly LoggedEntry[], from: number, to: number, jobId: string): StoryStep[] {
  const seen: Seen = { hasStart: false, hasPull: false };
  const steps: StoryStep[] = [];
  entries.slice(0, to + 1).forEach((entry, index) => {
    if (entry.jobId !== jobId) {
      return;
    }
    const told = stepIn(entry, seen);
    remember(seen, entry, told?.kind);
    if (index < from) {
      return;
    }
    if (steps.length === 0 && told?.kind !== "started") {
      steps.push({ time: entry.time, kind: "went on" });
    }
    if (told !== undefined) {
      steps.push({ time: entry.time, ...told, ...(told.reason === undefined ? {} : { reason: oneLine(told.reason, LONGEST_STEP_REASON) }) });
    }
  });
  return steps;
}

const JOB = "job ";

/** The job of a part of the night and how that part ended, also from older saved facts. */
export function jobOf({ label }: Span): { id: string; how: string } {
  const end = label.lastIndexOf(" (");
  return { id: label.slice(JOB.length, end), how: label.slice(end + 2, -1) };
}

function jobSpans(entries: readonly LoggedEntry[]): Span[] {
  const spans: Span[] = [];
  let open: number | undefined;
  const close = (to: number, how: string): void => {
    if (open !== undefined) {
      const [name, end] = [entries[open]!.detail!, entries[to]!];
      const reason = end.detail?.startsWith(`${name}: `) === true ? { reason: end.detail.slice(name.length + 2) } : {};
      spans.push({
        kind: "job", start: entries[open]!.time, end: end.time, label: `${name} (${how})`, ...reason, steps: stepsIn(entries, open, to, name.slice(JOB.length)),
      });
    }
    open = undefined;
  };
  entries.forEach((entry, index) => {
    if (entry.event === "restarted") {
      close(Math.max(0, index - 1), "cut off");
    } else if (isJobLine(entry) && entry.event === "started") {
      open = index;
    } else if (isJobLine(entry)) {
      close(index, entry.event);
    }
  });
  close(entries.length - 1, "no end in the log");
  return spans;
}

/** The night in parts, by the time they started: the jobs, and when nothing went on. */
export function timelineIn(all: readonly LoggedEntry[]): Span[] {
  const entries = all.filter(({ jobId, event }) => jobId !== "reporter" && event !== "guard");
  const pauses = pausesIn(entries).map(({ entry, end, isOpen }): Span => ({
    kind: "pause", start: entry.time, end: end.time, label: `pause: ${entry.detail ?? "no reason given"}`, ...limitIn(entry, end, isOpen),
  }));
  const restarts = entries.flatMap(({ event, time, data, detail }, index): Span[] => {
    const start = new Date(Date.parse(time) - (amountOr(data?.["goneMs"]) ?? 0)).toISOString();
    return event === "restarted" ? [{ kind: "restart", start, end: time, label: detail ?? "started again", ...restartAt(entries, index) }] : [];
  });
  const gaps = gapsIn(entries).map(({ start, end, text }): Span => ({ kind: "gap", start, end, label: text }));
  return [...jobSpans(entries), ...pauses, ...restarts, ...gaps].toSorted((one, other) => Date.parse(one.start) - Date.parse(other.start));
}

/** Why the shift stopped early, or undefined. A restart after it makes it history. */
export function stopReason(entries: readonly LoggedEntry[]): string | undefined {
  const last = entries.findLast(({ jobId, event, detail }) => jobId === "shift"
    && (event === "restarted" || (event === "failed" && detail?.startsWith(STOPPED) === true)));
  return last?.event === "failed" ? last.detail!.slice(STOPPED.length) : undefined;
}

export function rejectionsIn(entries: readonly LoggedEntry[]): Rejection[] {
  const found = new Map<string, Rejection>();
  const add = (rejection: Rejection): void => {
    // A step that ran again after a crash says the same once more.
    found.set(JSON.stringify([rejection.jobId, rejection.attempt, rejection.by]), rejection);
  };
  /** The latest line of each kind for the try that is going on; jobs run one at a time. */
  let tirion: string | undefined;
  let npm: string | undefined;
  let opinion: { reason: string; simple?: string } | undefined;
  for (const { jobId, attempt, step, event, detail = "", data } of entries) {
    if (event === "started" && (step === "fix" || step === "skeptic")) {
      [tirion, npm, opinion] = [undefined, undefined, undefined];
    } else if (event === "tirion") {
      tirion = detail;
    } else if (event === "npm") {
      npm = detail;
    } else if (event === "reviewed") {
      opinion = detail === "reject" ? { reason: String(data?.["reason"] ?? "no reason given"), ...simpleIn(data === undefined ? {} : { data }) } : undefined;
    } else if (event === "finished" && detail.startsWith(REJECTED)) {
      const reason = detail.slice(REJECTED.length);
      if (step === "skeptic") {
        add({ jobId, attempt, by: opinion === undefined ? "a rule in code" : "the Skeptic, an AI model", ...(opinion ?? { reason }) });
      } else if (step === "fix" && (tirion ?? "success") === "success" && npm !== reason) {
        add({ jobId, attempt, by: "a rule in code", reason });
      }
    }
  }
  return [...found.values()];
}

/** Tirion and Claude Code name the counts differently. */
function tokensOf(usage: unknown): { input: number; output: number } | undefined {
  const all = (usage ?? {}) as Record<string, unknown>;
  const fields = (all["turn"] ?? all) as Record<string, unknown>;
  const input = amountOr(fields["inputTokens"] ?? fields["input_tokens"] ?? all["input_tokens"]);
  const output = amountOr(fields["outputTokens"] ?? fields["output_tokens"] ?? all["output_tokens"]);
  return input === null || output === null ? undefined : { input, output };
}

export function spentIn(entries: readonly LoggedEntry[]): Spent {
  const tally = createTally();
  entries.forEach((entry) => tally.add(entry));
  return tally.spent(true);
}

export function useByRole(entries: readonly LoggedEntry[]): RoleUse[] {
  const roles = [...new Set(entries.filter(({ event }) => event === "asked").map(({ data }) => String(data?.["agent"])))];
  return roles.map((role) => {
    const own = entries.filter(({ event, data }) => event === "restarted" || data?.["agent"] === role);
    const ends = own.filter(({ data }) => data !== undefined && "estimatedUsd" in data);
    const tokens = ends.flatMap(({ data }) => tokensOf(data!["usage"]) ?? []);
    // One question can take more than one run of the model; its last line says how many.
    const runsOf = ({ data }: LoggedEntry): number => amountOr(data!["runs"]) ?? 1;
    const runs = own.filter(({ event }) => event === "asked").length + ends.reduce((sum, end) => sum + runsOf(end) - 1, 0);
    const runsWithTokens = ends.filter(({ data }) => tokensOf(data!["usage"]) !== undefined)
      .reduce((sum, end) => sum + runsOf(end) - (amountOr(end.data!["runsWithoutUsage"]) ?? 0), 0);
    return {
      role,
      runs,
      inputTokens: tokens.reduce((sum, { input }) => sum + input, 0),
      outputTokens: tokens.reduce((sum, { output }) => sum + output, 0),
      runsWithoutTokens: runs - runsWithTokens,
      spent: spentIn(own),
    };
  });
}

export function debtIn(entries: readonly LoggedEntry[], at: "start" | "end"): DebtCount | undefined {
  const entry = entries.findLast(({ event, data }) => event === "numbers" && data?.["at"] === at);
  return entry && {
    time: entry.time,
    openIssues: amountOr(entry.data!["openIssues"]),
    vulnerablePackages: amountOr(entry.data!["vulnerablePackages"]),
  };
}

/** The latest news about each group of updates that did not pass. */
export function splitsIn(entries: readonly LoggedEntry[]): SplitNews[] {
  const news = entries.filter(({ event }) => event === "split").map(({ data }) => data as unknown as SplitNews);
  return [...new Map(news.map((one) => [one.jobId, one])).values()];
}

/** The latest news about each conflicting or outdated pull request, by its number. */
export function rebuildsIn(entries: readonly LoggedEntry[]): RebuildNews[] {
  const news = entries.filter(({ event }) => event === "rebuild").map(({ data }) => data as unknown as RebuildNews);
  return [...new Map(news.map((one) => [one.number, one])).values()].toSorted((one, other) => one.number - other.number);
}

/** The latest commit of the base branch that the shift saw. */
export function baseIn(entries: readonly LoggedEntry[]): string | null {
  const bases = entries.map(({ event, data }) => (event === "numbers" || event === "finished" ? data?.["base"] : undefined));
  return bases.findLast((base): base is string => typeof base === "string") ?? null;
}

/** The time that the jobs took, with their pauses but without the time that nothing ran. */
export function jobTime(entries: readonly LoggedEntry[]): number {
  let start: number | undefined;
  let total = 0;
  entries.forEach((entry, index) => {
    if (start !== undefined && entry.event === "restarted") {
      total += timeOf(entries[index - 1] ?? entry) - start;
      start = undefined;
    }
    if (!isJobLine(entry)) {
      return;
    }
    if (entry.event === "started") {
      start = timeOf(entry);
    } else if (start !== undefined) {
      total += timeOf(entry) - start;
      start = undefined;
    }
  });
  return total;
}
