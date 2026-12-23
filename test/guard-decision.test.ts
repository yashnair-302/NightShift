import { describe, expect, test } from "vitest";
import { decide, keyOf, type GuardAction, type GuardFacts, type Readiness } from "../src/guard-decision.ts";
import { NO_CHECKS, type GuardChecks, type GuardRecord } from "../src/guard-record.ts";

const START = Date.parse("2026-12-21T18:00:00Z");
const at = (minute: number): string => new Date(START + minute * 60_000).toISOString();
const END = 600;

const processOf = (id: number) => ({ id, startedAt: at(0), command: "node main.js shift" });
const recordOf = (changes: Partial<GuardRecord> = {}): GuardRecord => ({
  version: 1, node: "C:\\node.exe", script: "C:\\main.js", settingsFile: "C:\\settings.json", root: "C:\\root", end: at(END), shift: at(0), folder: "2026-12-21T18-00",
  process: processOf(1), runSince: at(0), restarts: 0, hasTask: true, hadToken: false,
  report: { targetRepo: "C:\\repo", githubRepo: "o/r", baseBranch: "main", sonarProjectKey: "k", gitExecutable: "C:\\git.exe", maxMergeFiles: null, maxMergeLines: null },
  ...changes,
});

/** The process is gone, 60 minutes after its start and one minute after its last line. */
const facts = (minute: number, changes: Partial<GuardFacts> = {}): GuardFacts => ({
  now: START + minute * 60_000, record: recordOf(), isStoppedByPerson: false, isFinished: false, isRunning: false, isLocked: false, lastSign: at(minute - 1),
  bootedAt: START - 60_000, checks: NO_CHECKS, ...changes,
});
const READY: Readiness = { is: "ready" };

describe("each row of the table", () => {
  const waiting = { ...NO_CHECKS, counted: keyOf(processOf(1)), crashes: 2, waitUntil: at(65) };
  test.each<[name: string, facts: GuardFacts, expected: GuardAction]>([
    ["a damaged or missing file starts nothing", facts(60, { record: undefined }), { do: "remove", why: "damaged" }],
    ["a shift without a task", facts(60, { record: recordOf({ hasTask: false }) }), { do: "remove", why: "no task" }],
    ["a person stopped it", facts(60, { isStoppedByPerson: true }), { do: "remove", why: "stopped" }],
    ["it is finished", facts(60, { isFinished: true }), { do: "remove", why: "finished" }],
    ["it is finished and still writes its report", facts(60, { isFinished: true, isRunning: true }), { do: "nothing", why: "running" }],
    ["it runs", facts(60, { isRunning: true, isLocked: true }), { do: "nothing", why: "running" }],
    ["another command holds the lock", facts(60, { isLocked: true }), { do: "nothing", why: "locked" }],
    ["it is gone, and nobody looked yet whether it can start", facts(60), { do: "look", isClosing: false }],
    ["it is gone", facts(60, { readiness: READY }), { do: "start", isClosing: false }],
    ["it is gone and the end time is over", facts(END, { readiness: READY }), { do: "start", isClosing: true }],
    ["Docker is missing", facts(60, { readiness: { is: "not yet" } }), { do: "nothing", why: "not ready" }],
    ["the sign-in expired", facts(60, { readiness: { is: "person", reason: "sign in" } }), { do: "give up", why: "person", reason: "sign in" }],
    ["it waits after a crash", facts(62, { checks: waiting }), { do: "nothing", why: "waiting" }],
    ["the end time comes during a wait", facts(62, { checks: waiting, record: recordOf({ end: at(61) }), readiness: READY }), { do: "start", isClosing: true }],
  ])("%s", (_name, given, expected) => {
    expect(decide(given).action).toEqual(expected);
  });
});

/** Checks a running shift whose log stays silent, at these minutes. */
function watch(minutes: readonly number[], lastSignAt: (minute: number) => number = () => 0) {
  let checks: GuardChecks = NO_CHECKS;
  return minutes.map((minute) => {
    const decision = decide(facts(minute, { isRunning: true, isLocked: true, lastSign: at(lastSignAt(minute)), checks }));
    checks = decision.checks;
    return decision.action.do;
  });
}
const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, index) => from + index);

describe("silence", () => {
  test("25 minutes without a line stop the process, and not one minute less", () => {
    const actions = watch(range(1, 26));
    expect(actions.slice(0, -1).every((one) => one === "nothing")).toBe(true);
    expect(actions.at(-1)).toBe("stop");
  });

  test("a new line starts the count again", () => {
    expect(watch(range(1, 40), (minute) => (minute < 20 ? 0 : 20))).not.toContain("stop");
  });

  test("a laptop that slept for hours does not make a shift look dead", () => {
    expect(watch([...range(1, 20), ...range(400, 424)])).not.toContain("stop");
    expect(watch([...range(1, 20), ...range(400, 425)]).at(-1)).toBe("stop");
  });

  test("a clock that was set back counts nothing", () => {
    expect(watch([...range(100, 120), ...range(50, 60)])).not.toContain("stop");
  });

  test("a stopped process starts again at once, and its end is no crash in a row", () => {
    const checks = { ...NO_CHECKS, checkedAt: at(59), lastSign: at(35), silentMs: 24 * 60_000, crashes: 3, alive: keyOf(processOf(1)), aliveAt: at(59) };
    const stop = decide(facts(60, { isRunning: true, isLocked: true, lastSign: at(35), checks }));
    expect(stop.action).toEqual({ do: "stop" });
    expect(stop.checks.hung).toBe(keyOf(processOf(1)));
    const next = decide(facts(60, { lastSign: at(35), checks: stop.checks, readiness: READY }));
    expect(next).toMatchObject({ action: { do: "start" }, checks: { crashes: 0 } });
  });
});

describe("crashes in a row", () => {
  test("the waits are none, 5, 15, 30 and 30 minutes, and the sixth crash ends it", () => {
    let checks: GuardChecks = NO_CHECKS;
    let minute = 10;
    const waits: number[] = [];
    for (let id = 1; id <= 6; id += 1) {
      // Each process ran for one minute.
      const record = recordOf({ process: processOf(id), runSince: at(minute - 1) });
      const died = minute;
      let decision = decide(facts(minute, { record, lastSign: at(died), checks, readiness: READY }));
      while (decision.action.do === "nothing") {
        minute += 1;
        decision = decide(facts(minute, { record, lastSign: at(died), checks: decision.checks, readiness: READY }));
      }
      checks = decision.checks;
      if (id === 6) {
        expect(decision.action).toMatchObject({ do: "give up", why: "crashes" });
      } else {
        expect(decision.action.do).toBe("start");
        waits.push(minute - died);
        minute += 2;
      }
    }
    expect(waits).toEqual([0, 5, 15, 30, 30]);
  });

  test("a run of more than 10 minutes starts the count again", () => {
    const checks = { ...NO_CHECKS, crashes: 4 };
    expect(decide(facts(60, { checks, lastSign: at(11) })).checks.crashes).toBe(0);
    expect(decide(facts(60, { checks, lastSign: at(9) })).checks.crashes).toBe(5);
    // The log was silent, but the guard saw the process alive.
    const seen = { ...checks, alive: keyOf(processOf(1)), aliveAt: at(12) };
    expect(decide(facts(60, { checks: seen, lastSign: at(1) })).checks.crashes).toBe(0);
  });

  test("the same end counts only once", () => {
    const first = decide(facts(5, { lastSign: at(4), readiness: { is: "not yet" } }));
    expect(first.checks.crashes).toBe(1);
    expect(decide(facts(6, { lastSign: at(4), checks: first.checks, readiness: { is: "not yet" } })).checks.crashes).toBe(1);
  });

  test("neither a restart of the laptop nor a start without Docker is a crash", () => {
    expect(decide(facts(5, { lastSign: at(3), bootedAt: START + 4 * 60_000 })).checks.crashes).toBe(0);
    expect(decide(facts(5, { lastSign: at(3), record: recordOf({ notReady: true }) })).checks.crashes).toBe(0);
  });

  test("a start that never took over the shift gets three minutes, then counts as a crash", () => {
    const checks = { ...NO_CHECKS, counted: keyOf(processOf(1)), startedAt: at(60) };
    expect(decide(facts(62, { checks, readiness: READY })).action).toEqual({ do: "nothing", why: "starting" });
    expect(decide(facts(63, { checks, readiness: READY })).checks.crashes).toBe(1);
    // The lock is held, so either it did take over or someone else is at work.
    expect(decide(facts(62, { checks, isLocked: true })).checks.startedAt).toBe(null);
  });
});

test("after the end time the internet may be away for an hour, then the report is written without it", () => {
  const first = decide(facts(END, { readiness: { is: "not yet" } }));
  expect(first.action).toEqual({ do: "nothing", why: "not ready" });
  expect(decide(facts(END + 59, { checks: first.checks, readiness: { is: "not yet" } })).action.do).toBe("nothing");
  expect(decide(facts(END + 60, { checks: first.checks, readiness: { is: "not yet" } })).action).toEqual({ do: "start", isClosing: true });
});
