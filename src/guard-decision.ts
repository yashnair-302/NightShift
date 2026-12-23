/* What the guard does at each of its checks, once a minute. Only facts go in, so that every case can be tested. */
import type { GuardChecks, GuardRecord, ProcessMark } from "./guard-record.ts";

const MINUTE_MS = 60_000;
/** The heartbeat writes every minute, so this is far more than one that came late. */
export const LONGEST_SILENCE_MS = 25 * MINUTE_MS;
/** Checks that are further apart did not follow each other, for example because the laptop slept. */
export const LONGEST_CHECK_GAP_MS = 3 * MINUTE_MS;
/** A run that ends sooner than this counts as a crash in a row. */
export const SHORT_RUN_MS = 10 * MINUTE_MS;
/** How long a process that the guard started may take until it holds the lock. */
export const START_LIMIT_MS = 3 * MINUTE_MS;
/** After the end time the report is written without the internet once it has been away for this long. */
export const LONGEST_OFFLINE_MS = 60 * MINUTE_MS;
export const MOST_CRASHES = 6;
/** The waits in minutes after the first crash in a row, the second, and so on. */
const WAITS = [0, 5, 15, 30, 30];

/** Whether the shift could start now. `person`: only a person can put it right. `not yet`: Docker or the internet is away. */
export type Readiness = { is: "ready" } | { is: "not yet" } | { is: "person"; reason: string };

export interface GuardFacts {
  now: number;
  /** Undefined if `guard.json` is missing or damaged. */
  record: GuardRecord | undefined;
  isStoppedByPerson: boolean;
  isFinished: boolean;
  /** Whether the recorded process runs, told by its id, its start time and its command line. */
  isRunning: boolean;
  /** Whether any NightShift command holds the lock. */
  isLocked: boolean;
  /** The time of the newest line of the shift's log. */
  lastSign: string;
  /** When the laptop was started last. */
  bootedAt: number;
  checks: GuardChecks;
  /** Absent until the decision asks for it, because it takes some seconds to find out. */
  readiness?: Readiness;
}

export type GuardAction =
  | { do: "remove"; why: "damaged" | "stopped" | "finished" | "no task" }
  | { do: "nothing"; why: "running" | "locked" | "starting" | "waiting" | "not ready" }
  | { do: "stop" }
  /** Find out whether the shift could start, then decide again. */
  | { do: "look"; isClosing: boolean }
  | { do: "start"; isClosing: boolean }
  | { do: "give up"; why: "crashes" | "person"; reason: string };

export interface GuardDecision {
  action: GuardAction;
  /** What to remember for the next check. */
  checks: GuardChecks;
}

export const keyOf = ({ id, startedAt }: ProcessMark): string => `${id} ${startedAt}`;

const iso = (time: number): string => new Date(time).toISOString();

/** Counts the silence only from one check to the next one. After a gap or a new line it starts again. */
function countSilence({ now, checks, lastSign }: GuardFacts): number {
  const gap = checks.checkedAt === null ? Number.NaN : now - Date.parse(checks.checkedAt);
  const follows = gap >= 0 && gap <= LONGEST_CHECK_GAP_MS;
  return follows && checks.lastSign === lastSign ? checks.silentMs + gap : 0;
}

/** Counts the end of a process once. A restart of the laptop and a start that found something missing are no crashes. */
function countEnd({ now, bootedAt, lastSign }: GuardFacts, record: GuardRecord, checks: GuardChecks): GuardChecks {
  const key = keyOf(record.process);
  const isNew = checks.counted !== key;
  if (!isNew && checks.startedAt === null) {
    return checks;
  }
  const known = { ...checks, counted: key, startedAt: null };
  if (isNew && record.notReady === true) {
    return known;
  }
  const aliveAt = checks.alive === key && checks.aliveAt !== null ? Date.parse(checks.aliveAt) : 0;
  // A start that never got as far as the lock left no process behind that could be recorded.
  const lastAlive = isNew ? Math.max(Date.parse(lastSign), aliveAt) : Date.parse(checks.startedAt!);
  if (bootedAt > lastAlive) {
    return { ...known, waitUntil: null };
  }
  if (isNew && lastAlive - Date.parse(record.runSince) >= SHORT_RUN_MS) {
    return { ...known, crashes: 0, waitUntil: null };
  }
  const crashes = checks.crashes + 1;
  const wait = WAITS[crashes - 1] ?? 0;
  return { ...known, crashes, waitUntil: wait === 0 ? null : iso(now + wait * MINUTE_MS) };
}

/** For a shift whose process is gone: whether and how it starts again. */
function decideStart(facts: GuardFacts, record: GuardRecord, checks: GuardChecks): GuardDecision {
  const { now, readiness } = facts;
  const isClosing = now >= Date.parse(record.end);
  // What only a person can put right counts before any wait.
  if (readiness?.is === "person") {
    return { action: { do: "give up", why: "person", reason: readiness.reason }, checks };
  }
  if (checks.crashes >= MOST_CRASHES) {
    return { action: { do: "give up", why: "crashes", reason: `it stopped ${MOST_CRASHES} times in a row, each time within 10 minutes of its start` }, checks };
  }
  if (!isClosing && checks.waitUntil !== null && now < Date.parse(checks.waitUntil)) {
    return { action: { do: "nothing", why: "waiting" }, checks };
  }
  if (readiness === undefined) {
    return { action: { do: "look", isClosing }, checks };
  }
  if (readiness.is === "not yet") {
    const offlineSince = isClosing ? checks.offlineSince ?? iso(now) : null;
    if (offlineSince === null || now - Date.parse(offlineSince) < LONGEST_OFFLINE_MS) {
      return { action: { do: "nothing", why: "not ready" }, checks: { ...checks, offlineSince } };
    }
  }
  return { action: { do: "start", isClosing }, checks: { ...checks, waitUntil: null, startedAt: iso(now) } };
}

export function decide(facts: GuardFacts): GuardDecision {
  const { now, record, isStoppedByPerson, isFinished, isRunning, isLocked, lastSign } = facts;
  const silentMs = countSilence(facts);
  const checks: GuardChecks = { ...facts.checks, checkedAt: iso(now), lastSign, silentMs };
  if (record === undefined) {
    return { action: { do: "remove", why: "damaged" }, checks };
  }
  if (!record.hasTask) {
    return { action: { do: "remove", why: "no task" }, checks };
  }
  if (isStoppedByPerson) {
    return { action: { do: "remove", why: "stopped" }, checks };
  }
  const key = keyOf(record.process);
  if (isRunning) {
    // Also a finished shift goes on for a moment, because it still writes its report.
    return silentMs >= LONGEST_SILENCE_MS
      ? { action: { do: "stop" }, checks: { ...checks, hung: key } }
      : { action: { do: "nothing", why: "running" }, checks: { ...checks, alive: key, aliveAt: iso(now) } };
  }
  if (isFinished) {
    return { action: { do: "remove", why: "finished" }, checks };
  }
  if (isLocked) {
    // It may be the very process that was started, right before it is recorded.
    return { action: { do: "nothing", why: "locked" }, checks: { ...checks, startedAt: null } };
  }
  if (checks.startedAt !== null && checks.counted === key && now - Date.parse(checks.startedAt) < START_LIMIT_MS) {
    return { action: { do: "nothing", why: "starting" }, checks };
  }
  return decideStart(facts, record, countEnd(facts, record, checks));
}
