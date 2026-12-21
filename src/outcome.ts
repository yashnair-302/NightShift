import { stripVTControlCharacters } from "node:util";

/** What one Tirion run left behind. */
export interface TirionRun {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** We had to stop it, because its own time limit did not. */
  timedOut: boolean;
  durationMs: number;
}

export type Outcome =
  | { kind: "success" }
  /** Uses up the attempt. */
  | { kind: "bad"; reason: string }
  /** Does not use up the attempt; `resumeAt` is set when the message names a reset time. */
  | { kind: "temporary"; reason: string; resumeAt?: Date }
  /** Stops the crew. */
  | { kind: "setup"; reason: string };

export type TirionReport = Record<string, unknown>;

const TAIL_LINES = 10;
const TAIL_CHARACTERS = 2_000;
const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };
/** Reset times are rounded, so a retry waits a little longer. */
const RESET_MARGIN_MS = 60_000;

const USAGE_LIMIT = [
  /quota exhausted/i,
  /out of quota/i,
  /(usage|session|weekly|5-hour|five-hour|plan's|plan’s) limit (is |was |has been )?reached/i,
  /hit your (\w+ )?limit/i,
];
const SERVICE_TROUBLE = [
  /service didn['’]t take the request/i,
  /is at capacity/i,
  /had a server error/i,
  /couldn['’]t reach /i,
];
const SETUP_TROUBLE = [
  /not signed in/i,
  /isn['’]t signed in/i,
  /sign-in has expired/i,
  /claude auth (login|status)/i,
  /not a Claude plan/i,
  /is signed in to another Claude account/i,
  /couldn['’]t find the model/i,
  /doesn['’]t (serve|offer the service) /i,
  /can['’]t start Claude Code/i,
  /^spawn .*(ENOENT|EACCES|EPERM|UNKNOWN)/i,
];

/** The first was seen in a real run; the others come from Tirion's documentation. */
const CONFIGURATION_TROUBLE = [
  /is not defined in the admitted settings/i,
  /config[_ ]set\b/i,
  /settings\.toml/i,
  /names no stored model config/i,
  /resolves to no (provider|model)/i,
  /, which isn['’]t set up/i,
  /\bTIRION_[A-Z_]+ must be /,
];

const matches = (patterns: readonly RegExp[], text: string): boolean => patterns.some((pattern) => pattern.test(text));

export const isSetupTrouble = (text: string): boolean => matches(SETUP_TROUBLE, text.trim());
export const isServiceTrouble = (text: string): boolean => matches(SERVICE_TROUBLE, text);

export function lastLines(text: string, mostLines = TAIL_LINES, mostCharacters = TAIL_CHARACTERS): string {
  const lines = stripVTControlCharacters(text).trim().split(/\r?\n/);
  return lines.slice(-mostLines).join("\n").slice(-mostCharacters);
}

/** The result object Tirion prints, or an empty one if it printed none. */
export function parseReport(stdout: string): TirionReport {
  try {
    const report: unknown = JSON.parse(stdout);
    return typeof report === "object" && report !== null ? (report as TirionReport) : {};
  } catch {
    return {};
  }
}

/** Adds up a text such as "4h 16m", in which every number is followed by its unit. */
function durationMs(text: string): number {
  const counts = text.match(/\d+/g) ?? [];
  const units = [...text.matchAll(/\d\s*([dhms])/gi)].map(([, unit]) => UNIT_MS[unit!.toLowerCase()] ?? 0);
  return units.reduce((sum, unitMs, index) => sum + Number(counts[index]) * unitMs, 0);
}

/** The first date and time that follows "resets" on the same line. */
function findResetDate(text: string): RegExpExecArray | null {
  for (const line of text.split("\n")) {
    const start = line.search(/resets/i);
    const found = start === -1 ? null : /(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d)/i.exec(line.slice(start));
    if (found !== null) {
      return found;
    }
  }
  return null;
}

/** "resets in 4h 16m" is preferred, then a local "(2026-10-11 15:42)", then "resets at 3:30pm". */
export function findResetTime(text: string, now: Date): Date | undefined {
  const duration = /resets in ((?:\d+\s*(?:d|h|m|s)[a-z]*[\s,]*)+)/i.exec(text)?.[1];
  if (duration !== undefined) {
    return new Date(now.getTime() + durationMs(duration));
  }
  const local = findResetDate(text);
  if (local !== null) {
    const date = new Date(`${local[1]}T${local[2]}:00`);
    return Number.isNaN(date.getTime()) || date <= now ? undefined : date;
  }
  const clock = /resets (?:at )?(1[0-2]|[1-9])(?::([0-5]\d))?\s*([ap])m/i.exec(text);
  if (clock === null) {
    return undefined;
  }
  const date = new Date(now);
  date.setHours((Number(clock[1]) % 12) + (clock[3]!.toLowerCase() === "p" ? 12 : 0), Number(clock[2] ?? 0), 0, 0);
  if (date <= now) {
    date.setDate(date.getDate() + 1);
  }
  return date;
}

/**
 * Recognises a usage limit. The words come from Tirion's documentation and have not been seen in a real run,
 * so compare them with the logged `stderr` once one happens, and correct them here.
 */
export function findUsageLimit(text: string, now: Date): { resumeAt?: Date } | undefined {
  if (!matches(USAGE_LIMIT, text)) {
    return undefined;
  }
  const reset = findResetTime(text, now);
  return reset === undefined ? {} : { resumeAt: new Date(reset.getTime() + RESET_MARGIN_MS) };
}

/** Wrong settings stop Tirion before the model does anything, so later text that only looks similar is ignored. */
function isConfigurationTrouble(report: TirionReport, errorText: string): boolean {
  const steps = report["model_steps"];
  return !(typeof steps === "number" && steps > 0) && matches(CONFIGURATION_TROUBLE, errorText);
}

function failureReason(run: TirionRun, report: TirionReport, errorText: string): string {
  const classification = report["exit_classification"];
  const label = typeof classification === "string" ? ` (${classification})` : "";
  return `Tirion exited with code ${run.exitCode}${label}: ${lastLines(errorText) || "it gave no reason"}`;
}

/** Decides what a finished run means for the job. The model's own answer is never read, only errors are. */
export function classify(run: TirionRun, report: TirionReport, now: Date): Outcome {
  if (run.timedOut) {
    return { kind: "bad", reason: "Tirion ran past its time limit and was stopped" };
  }
  if (run.exitCode === 0) {
    return { kind: "success" };
  }
  const details = [report["error"], report["outcome"]].filter((value) => value !== undefined && value !== null);
  const errorText = stripVTControlCharacters(
    [...details.map((value) => (typeof value === "string" ? value : JSON.stringify(value))), run.stderr].join("\n"),
  );
  const reason = failureReason(run, report, errorText);
  if (run.exitCode === 2 || run.exitCode === 3) {
    return { kind: "setup", reason };
  }
  const limit = findUsageLimit(errorText, now);
  if (limit !== undefined) {
    return { kind: "temporary", reason, ...limit };
  }
  if (run.exitCode === 75) {
    return { kind: "temporary", reason };
  }
  if (run.exitCode === 143) {
    return { kind: "bad", reason: "Tirion reached its time limit" };
  }
  if (isSetupTrouble(errorText)) {
    return { kind: "setup", reason };
  }
  if (isServiceTrouble(errorText)) {
    return { kind: "temporary", reason };
  }
  return { kind: isConfigurationTrouble(report, errorText) ? "setup" : "bad", reason };
}
