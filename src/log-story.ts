import type { RebuildNews, SplitNews } from "./rebuild.ts";
import { amountOr, createTally, type Spent } from "./spending.ts";
import type { LoggedEntry } from "./step-log.ts";
import { count } from "./text.ts";

const MINUTE_MS = 60_000;
/** The heartbeat writes every 10 minutes, so a longer silence means that something was wrong. */
export const LONGEST_GAP_MS = 15 * MINUTE_MS;
const REJECTED = "rejected: ";
const STOPPED = "the shift stopped: ";

/** What sort of trouble it was, from which the report tells what it means for a person. */
export type TroubleKind =
  | "crash" | "stopped" | "cut short" | "timeout" | "fixer" | "scout" | "job" | "damaged" | "unfinished" | "recheck" | "report"
  | "worktree" | "no review" | "no brief" | "pause" | "gap" | "other";

/** Something that the log shows, with the time of its line. The text may hold someone else's words. */
export interface Event {
  time: string;
  kind: TroubleKind;
  text: string;
}

/** A part of the night, from one line of the log to another. */
export interface Span {
  kind: "job" | "pause" | "restart" | "gap";
  start: string;
  end: string;
  label: string;
}

export interface Rejection {
  jobId: string;
  attempt: number;
  by: "a rule in code" | "the Skeptic, an AI model";
  reason: string;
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

/** Each pause, from its own line to the next one that is no heartbeat. */
function pausesIn(entries: readonly LoggedEntry[]): { entry: LoggedEntry; end: LoggedEntry; isOpen: boolean }[] {
  const lines = entries.filter(({ event }) => event !== "heartbeat");
  return lines.flatMap((entry, index) => {
    const after = lines[index + 1];
    return entry.event === "paused" ? [{ entry, end: after ?? entries.at(-1)!, isOpen: after === undefined }] : [];
  });
}

function describePauses(entries: readonly LoggedEntry[]): Event[] {
  return pausesIn(entries).map(({ entry, end, isOpen }) => {
    const length = duration(timeOf(end) - timeOf(entry));
    const note = isOpen ? ", with no line after it" : "";
    return { time: entry.time, kind: "pause", text: `pause of ${length}${note} (${entry.jobId}, ${entry.step}): ${entry.detail ?? "no reason given"}` };
  });
}

/** The long silences. A restart already names its own gap. */
function gapsIn(entries: readonly LoggedEntry[]): { start: string; end: string; text: string }[] {
  return entries.flatMap((entry, index) => {
    const before = entries[index - 1];
    if (before === undefined || entry.event === "restarted") {
      return [];
    }
    const gap = timeOf(entry) - timeOf(before);
    return gap > LONGEST_GAP_MS ? [{ start: before.time, end: entry.time, text: `nothing was logged for ${duration(gap)}` }] : [];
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
  if (event === "unfinished") {
    return jobId === "shift" ? { kind: "cut short", text: `stopped by the end time or the cap: ${detail}` } : undefined;
  }
  if (event === "timeout") {
    return { kind: "timeout", text: `${jobId}: ${detail}` };
  }
  if (event !== "failed") {
    return undefined;
  }
  if (["shift", "foreman", "scout", "dependency-scout", "rebuild", "worktrees", "flaky-tests"].includes(jobId)) {
    return { kind: kindOfFailure(entry), text: jobId === "shift" || jobId === "worktrees" ? detail : `${jobId}: ${detail}` };
  }
  // The shift itself reports a job that stopped. These two agents fail without stopping one.
  const silent = ([["no review: ", "no review"], ["no brief", "no brief"]] as const).find(([start]) => detail.startsWith(start));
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
  const failures = entries.flatMap((entry) => {
    const failure = describeFailure(entry);
    return failure === undefined ? [] : [{ time: entry.time, ...failure }];
  });
  const gaps = gapsIn(entries).map(({ start, text }): Event => ({ time: start, kind: "gap", text }));
  return [...failures, ...badRunsIn(entries), ...describePauses(entries), ...gaps]
    .toSorted((one, other) => Date.parse(one.time) - Date.parse(other.time));
}

const isJobLine = ({ jobId, step, detail }: LoggedEntry): boolean => jobId === "shift" && step === "shift" && detail?.startsWith("job ") === true;

function jobSpans(entries: readonly LoggedEntry[]): Span[] {
  const spans: Span[] = [];
  let open: LoggedEntry | undefined;
  const close = (end: LoggedEntry, how: string): void => {
    if (open !== undefined) {
      spans.push({ kind: "job", start: open.time, end: end.time, label: `${open.detail!} (${how})` });
    }
    open = undefined;
  };
  entries.forEach((entry, index) => {
    if (entry.event === "restarted") {
      close(entries[index - 1] ?? entry, "cut off");
    } else if (isJobLine(entry) && entry.event === "started") {
      open = entry;
    } else if (isJobLine(entry)) {
      close(entry, entry.event);
    }
  });
  if (open !== undefined) {
    close(entries.at(-1)!, "no end in the log");
  }
  return spans;
}

/** The night in parts, by the time they started: the jobs, and when nothing went on. */
export function timelineIn(all: readonly LoggedEntry[]): Span[] {
  const entries = all.filter(({ jobId }) => jobId !== "reporter");
  const pauses = pausesIn(entries).map(({ entry, end }): Span => ({
    kind: "pause", start: entry.time, end: end.time, label: `pause: ${entry.detail ?? "no reason given"}`,
  }));
  const restarts = entries.filter(({ event }) => event === "restarted").map(({ time, data, detail }): Span => {
    const start = new Date(Date.parse(time) - (amountOr(data?.["goneMs"]) ?? 0)).toISOString();
    return { kind: "restart", start, end: time, label: detail ?? "started again" };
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
  let opinion: string | undefined;
  for (const { jobId, attempt, step, event, detail = "", data } of entries) {
    if (event === "started" && (step === "fix" || step === "skeptic")) {
      [tirion, npm, opinion] = [undefined, undefined, undefined];
    } else if (event === "tirion") {
      tirion = detail;
    } else if (event === "npm") {
      npm = detail;
    } else if (event === "reviewed") {
      opinion = detail === "reject" ? String(data?.["reason"] ?? "no reason given") : undefined;
    } else if (event === "finished" && detail.startsWith(REJECTED)) {
      const reason = detail.slice(REJECTED.length);
      if (step === "skeptic") {
        add({ jobId, attempt, by: opinion === undefined ? "a rule in code" : "the Skeptic, an AI model", reason: opinion ?? reason });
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
