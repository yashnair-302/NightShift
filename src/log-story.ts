import type { RebuildNews } from "./rebuild.ts";
import { amountOr, createTally, type Spent } from "./spending.ts";
import type { LoggedEntry } from "./step-log.ts";
import { count } from "./text.ts";

const MINUTE_MS = 60_000;
const LONGEST_GAP_MS = 15 * MINUTE_MS;
const REJECTED = "rejected: ";
const STOPPED = "the shift stopped: ";

/** Something that the log shows, with the time of its line. The text may hold someone else's words. */
export interface Event {
  time: string;
  text: string;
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

/** How each pause went, from its own line to the next one that is no heartbeat. */
function pausesIn(entries: readonly LoggedEntry[]): Event[] {
  const lines = entries.filter(({ event }) => event !== "heartbeat");
  return lines.flatMap((entry, index) => {
    if (entry.event !== "paused") {
      return [];
    }
    const after = lines[index + 1];
    const end = after ?? entries.at(-1)!;
    const length = duration(timeOf(end) - timeOf(entry));
    const isOpen = after === undefined ? ", with no line after it" : "";
    return [{ time: entry.time, text: `pause of ${length}${isOpen} (${entry.jobId}, ${entry.step}): ${entry.detail ?? "no reason given"}` }];
  });
}

/** A restart already names its own gap. */
function gapsIn(entries: readonly LoggedEntry[]): Event[] {
  return entries.flatMap((entry, index) => {
    const before = entries[index - 1];
    if (before === undefined || entry.event === "restarted") {
      return [];
    }
    const gap = timeOf(entry) - timeOf(before);
    return gap > LONGEST_GAP_MS ? [{ time: before.time, text: `nothing was logged for ${duration(gap)}` }] : [];
  });
}

function describeFailure({ jobId, step, event, detail = "no reason given" }: LoggedEntry): string | undefined {
  if (event === "restarted") {
    return `crash or stop: ${detail}`;
  }
  if (event === "unfinished") {
    return jobId === "shift" ? `stopped by the end time or the cap: ${detail}` : undefined;
  }
  if (event === "timeout") {
    return `${jobId}: ${detail}`;
  }
  if (event !== "failed") {
    return undefined;
  }
  if (["shift", "foreman", "scout", "dependency-scout", "rebuild", "flaky-tests"].includes(jobId)) {
    return jobId === "shift" ? detail : `${jobId}: ${detail}`;
  }
  // The shift itself reports a job that stopped. These two agents fail without stopping one.
  return detail.startsWith("no review: ") || detail.startsWith("no brief") ? `${jobId}, ${step}: ${detail}` : undefined;
}

/** The Tirion runs that ended badly, which are no verdict about a change. */
function badRunsIn(entries: readonly LoggedEntry[]): Event[] {
  return entries.filter(({ event, detail }) => event === "tirion" && detail !== "success" && detail !== "temporary").map(({ time, jobId, attempt, detail, data }) => {
    const end = data?.["timedOut"] === true || data?.["exitCode"] === 143 ? "timeout" : `ended as "${detail ?? "unknown"}"`;
    return { time, text: `${jobId}, try ${attempt}: the fixer's run: ${end}` };
  });
}

/** Everything that went wrong, oldest first. The reporter runs after the shift and is told about elsewhere. */
export function troublesIn(all: readonly LoggedEntry[]): Event[] {
  const entries = all.filter(({ jobId }) => jobId !== "reporter");
  const failures = entries.flatMap((entry) => {
    const text = describeFailure(entry);
    return text === undefined ? [] : [{ time: entry.time, text }];
  });
  return [...failures, ...badRunsIn(entries), ...pausesIn(entries), ...gapsIn(entries)]
    .toSorted((one, other) => Date.parse(one.time) - Date.parse(other.time));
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

/** The latest news about each conflicting pull request, by its number. */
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
    if (entry.jobId !== "shift" || entry.step !== "shift" || entry.detail?.startsWith("job ") !== true) {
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
