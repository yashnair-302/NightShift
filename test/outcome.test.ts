import { describe, expect, test } from "vitest";
import { classify, findUsageLimit, lastLines, parseReport, type TirionRun } from "../src/outcome.ts";
import { readReset } from "../src/reset-time.ts";

const now = new Date(2026, 11, 21, 22, 0, 0);
const later = (ms: number): Date => new Date(now.getTime() + ms);
const HOUR = 3_600_000;
const MINUTE = 60_000;

const findResetTime = (text: string, at: Date): Date | undefined => {
  const reset = readReset(text, at);
  return reset !== undefined && "at" in reset ? reset.at : undefined;
};

function outcomeOf(run: Partial<TirionRun>, report: Record<string, unknown> = {}) {
  return classify({ exitCode: 1, stdout: "", stderr: "", timedOut: false, durationMs: 1, ...run }, report, now);
}

test.each([
  [0, "success"], [1, "bad"], [2, "setup"], [3, "setup"], [9, "bad"], [75, "temporary"], [130, "bad"], [143, "bad"],
])("exit code %i without a message is %s", (exitCode, kind) => {
  expect(outcomeOf({ exitCode })).toMatchObject({ kind });
});

test("a run we had to stop is a bad attempt, whatever its exit code", () => {
  expect(outcomeOf({ exitCode: 0, timedOut: true })).toMatchObject({ kind: "bad" });
});

test.each([
  "Your Claude plan's limit is reached \u00b7 try again once it resets",
  "claude-plan is out of quota",
  "Usage limit reached",
  "Fable's weekly limit reached",
  "quota exhausted; the stated reset (2026-12-21 21:00) has passed",
])("the usage limit message %j is temporary, with no reset time", (stderr) => {
  const outcome = outcomeOf({ stderr });
  expect(outcome).toMatchObject({ kind: "temporary", reason: expect.stringContaining(stderr) });
  expect(outcome).not.toHaveProperty("resumeAt");
});

test("a usage limit in the report gives its reset time, plus a minute", () => {
  const error = "quota exhausted; resets in 4h 16m (2026-12-22 02:16)";
  expect(outcomeOf({}, { error })).toMatchObject({
    kind: "temporary", resumeAt: later(4 * HOUR + 17 * MINUTE),
  });
});

test.each([
  ["resets in 2d 3h", later(51 * HOUR)],
  ["resets in 45 minutes", later(45 * MINUTE)],
  ["resets in 1 d, 2 hours,3M 4s", later(26 * HOUR + 3 * MINUTE + 4_000)],
  ["resets in 010m then 5h", later(10 * MINUTE)],
  ["resets on 2026-12-22 01:30", new Date(2026, 11, 22, 1, 30)],
  ["it resets soon\nand Resets, or resets, on 2026-12-22T01:30 or 2026-12-23 01:30", new Date(2026, 11, 22, 1, 30)],
  ["resets soon\n2026-12-22 01:30", undefined],
  ["resets at 11:30pm", new Date(2026, 11, 21, 23, 30)],
  ["resets 3am", new Date(2026, 11, 22, 3, 0)],
  ["resets on 2026-12-20 01:30", undefined],
  ["resets soon", undefined],
])("the reset time of %j", (text, expected) => {
  expect(findResetTime(text, now)).toEqual(expected);
});

describe("the real messages of Claude Code", () => {
  // 3:10 PM in India.
  const seen = new Date("2026-12-23T09:40:00Z");
  const limitAt = (text: string, at = seen) => findUsageLimit(text, at);

  test.each([
    ["You've hit your 5-hour limit · resets 5:50pm (Asia/Kolkata)", "2026-12-23T12:21:00.000Z"],
    ["You've hit your 5-hour limit · resets 1pm (Asia/Kolkata)", "2026-12-23T07:31:00.000Z"],
    ["You've hit your 5-hour limit · resets 12am (Asia/Kolkata)", "2026-12-23T18:31:00.000Z"],
    ["You've hit your 5-hour limit · resets 12pm (Asia/Kolkata)", "2026-12-23T06:31:00.000Z"],
    ["You’ve hit your 5-hour limit · resets 5:50pm (Asia/Kolkata)", "2026-12-23T12:21:00.000Z"],
    ["Error: request failed\nYou've hit your 5-hour limit · resets 5:50pm (Asia/Kolkata)\nrun ended (code 1)", "2026-12-23T12:21:00.000Z"],
    ["You've hit your weekly limit · resets Dec 26, 5pm (Asia/Kolkata)", "2026-12-26T11:31:00.000Z"],
    ["You've hit your weekly limit · resets Jan 2 at 5pm (Asia/Kolkata)", "2027-01-02T11:31:00.000Z"],
    ["You've hit your session limit · resets 1:20 pm (Europe/Berlin)", "2026-12-23T12:21:00.000Z"],
    ["You've hit your 5-hour plan limit · resets 7am (America/New_York)", "2026-12-23T12:01:00.000Z"],
  ])("%s", (text, expected) => {
    // Early enough on that day for the reset to lie ahead, as it does in every real message.
    const at = new Date(Math.min(seen.getTime(), Date.parse(expected) - 2 * HOUR));
    expect(limitAt(text, at)).toEqual({ resumeAt: new Date(expected) });
    expect(outcomeOf({ stderr: text })).toMatchObject({ kind: "temporary" });
  });

  test("a time after midnight is the next day's", () => {
    const lateEvening = new Date("2026-12-23T17:30:00Z");
    expect(limitAt("You've hit your 5-hour limit · resets 3:30am (Asia/Kolkata)", lateEvening)).toEqual({ resumeAt: new Date("2026-12-23T22:01:00Z") });
  });

  test("a reset time that was just reached is never tomorrow's, also right after midnight", () => {
    const soon = { mostWaitMs: 5 * MINUTE };
    expect(limitAt("You've hit your 5-hour limit · resets 5:50pm (Asia/Kolkata)", new Date("2026-12-23T12:21:00Z"))).toEqual(soon);
    expect(limitAt("You've hit your 5-hour limit · resets 11:58pm (Asia/Kolkata)", new Date("2026-12-23T18:32:00Z"))).toEqual(soon);
    expect(limitAt("You've hit your 5-hour limit · resets 12am (Asia/Kolkata)", new Date("2026-12-23T18:31:00Z"))).toEqual(soon);
    expect(limitAt("You've hit your weekly limit · resets Dec 26, 5pm (Asia/Kolkata)", new Date("2026-12-26T11:31:00Z"))).toEqual(soon);
  });

  test("an unknown time zone or no time means the usual wait", () => {
    expect(limitAt("You've hit your 5-hour limit · resets 5:50pm (Mars/Olympus)")).toEqual({});
    expect(limitAt("You've hit your 5-hour limit · resets 13pm (Asia/Kolkata)")).toEqual({});
    expect(limitAt("You've hit your limit")).toEqual({});
  });

  test("a change to summer time in the other zone is counted", () => {
    expect(limitAt("You've hit your 5-hour limit · resets 4am (Europe/Berlin)", new Date("2026-03-29T00:30:00Z"))).toEqual({ resumeAt: new Date("2026-03-29T02:01:00Z") });
  });

  test("other words are no limit, and long input stays fast", () => {
    expect(limitAt("it hit your one two three four five limit")).toBeUndefined();
    const start = performance.now();
    expect(limitAt(`hit your ${"a-".repeat(100_000)}`)).toBeUndefined();
    expect(limitAt(`hit your limit ${"resets (".repeat(100_000)}`)).toEqual({});
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});

const LONG = 100_000;

test.each<[string, string, Date | undefined]>([
  ["digits without a unit", `resets in ${"1".repeat(LONG)}`, undefined],
  ["a unit, then digits without one", `resets in 1h ${"1".repeat(LONG)}`, later(HOUR)],
  ["zeros before the number", `resets in ${"0".repeat(LONG)}2h`, later(2 * HOUR)],
  ["many units", `resets in ${"1s ".repeat(LONG)}`, later(LONG * 1_000)],
  ["spaces without a unit", `resets in 1${" ".repeat(LONG)}`, undefined],
  ["spaces before a unit", `resets in 1${" ".repeat(LONG)}h`, later(HOUR)],
  ["the word resets again and again", "resets ".repeat(LONG), undefined],
  ["many half dates", `resets ${"2026-12-22 ".repeat(LONG)}`, undefined],
])("the reset time is found quickly in long input: %s", (_name, text, expected) => {
  const start = performance.now();
  expect(findResetTime(text, now)).toEqual(expected);
  expect(performance.now() - start).toBeLessThan(1_000);
});

test.each([
  ["Claude Code isn't signed in \u00b7 sign in with `claude auth login`", "setup"],
  ["Claude Code is signed in with an API key, not a Claude plan", "setup"],
  ["claude-plan doesn't serve claude-sonnet-5-5", "setup"],
  ["spawn C:\\none\\tirion.exe ENOENT", "setup"],
  ["claude-plan is at capacity \u00b7 try again in a moment", "temporary"],
  ["warning: the run stopped at its step limit", "bad"],
])("exit code 1 with %j is %s", (stderr, kind) => {
  expect(outcomeOf({ stderr })).toMatchObject({ kind });
});

const UNDEFINED_PROFILE = 'Build Provider profile "claude_code" is not defined in the admitted settings';

test.each([
  UNDEFINED_PROFILE,
  "C:\\Tirion\\config\\user-settings.toml: expected string",
  'roles.build = "work" names no stored model config (defined: none are defined)',
  "model_profiles.work resolves to no provider",
  'Build uses "work", which isn\'t set up',
  "TIRION_TOOL_CHOICE must be auto, required, or none",
])("the configuration error %j is a setup problem, on stderr or in the report", (message) => {
  const setup = { kind: "setup", reason: expect.stringContaining("exited with code 1") };
  expect(outcomeOf({ stderr: `error: ${message}\n` })).toMatchObject(setup);
  expect(outcomeOf({}, { error: message, model_steps: 0 })).toMatchObject(setup);
  expect(outcomeOf({}, { error: { kind: "state", message } })).toMatchObject(setup);
});

test("configuration wording after the model has worked is only a bad attempt", () => {
  expect(outcomeOf({ stderr: UNDEFINED_PROFILE }, { model_steps: 3 })).toMatchObject({ kind: "bad" });
});

test("the model's own answer cannot pass for a usage limit", () => {
  const report = { final_text: "usage limit reached", exit_classification: "incomplete", outcome: { reason: "step_limit" } };
  expect(outcomeOf({}, report)).toMatchObject({ kind: "bad", reason: expect.stringContaining("(incomplete)") });
});

test("output that is not a JSON object is an empty report", () => {
  expect(parseReport("not JSON")).toEqual({});
  expect(parseReport("null")).toEqual({});
  expect(lastLines(Array.from({ length: 12 }, (_, index) => `line ${index}`).join("\n"))).toMatch(/^line 2\n/);
});
