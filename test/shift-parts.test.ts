import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { createAgent, type AgentOptions, type AskAgent } from "../src/agent.ts";
import { createFixer } from "../src/fixer.ts";
import { HEARTBEAT_MS, startHeartbeat, systemTimer } from "../src/heartbeat.ts";
import { spokenClock } from "../src/local-time.ts";
import { useByRole } from "../src/log-story.ts";
import { createPublicText } from "../src/public-text.ts";
import { rememberAnswers, rememberForAnHour, withoutAges } from "../src/remembered.ts";
import { debtJobId, scout } from "../src/scout.ts";
import { CapReached, pauseUntil, ShiftOver } from "../src/shift-over.ts";
import { finishShift, folderName, openShift, readShift } from "../src/shift-record.ts";
import { createShiftWatch } from "../src/shift-watch.ts";
import type { SonarClient } from "../src/sonar.ts";
import { createTally, describeSpent, dollars, whyCapped } from "../src/spending.ts";
import { createFileStepLog, readLog, type StepLogEntry } from "../src/step-log.ts";
import { createPatience, TemporaryProblem } from "../src/temporary-problem.ts";
import type { TirionTask } from "../src/tirion.ts";
import { askUntilUsable } from "../src/usable-answer.ts";
import { fastClock } from "./fake-sonar.ts";
import { readLines, temporaryDirectory } from "./helpers.ts";

const HOUR = 60 * 60_000;
const START = new Date("2026-12-21T18:00:00Z");
const later = (ms: number): Date => new Date(START.getTime() + ms);
const line = (changes: Partial<StepLogEntry>): StepLogEntry => ({ jobId: "job-1", step: "fix", attempt: 1, event: "started", ...changes });
const total = (slept: readonly number[]): number => slept.reduce((sum, ms) => sum + ms, 0);

describe("the public log", () => {
  test.each([
    ["back slashes", String.raw`in C:\Users\Sam\x`, String.raw`in ~\x`],
    ["doubled back slashes", String.raw`in C:\\Users\\Sam\\x`, String.raw`in ~\\x`],
    ["slashes", "in c:/users/sam/x", "in ~/x"],
    ["doubled slashes", "in C://Users//Sam//x", "in ~//x"],
    ["Git Bash", "in /c/Users/Sam/x", "in ~/x"],
    ["the folder alone", String.raw`"C:\Users\Sam"`, '"~"'],
    ["another user", String.raw`C:\Users\Samuel\x`, String.raw`C:\Users\Samuel\x`],
  ])("hides the home folder with %s", (_name, text, expected) => {
    expect(createPublicText(String.raw`C:\Users\Sam`)(text)).toBe(expected);
  });

  test("hides a home folder without a drive, and leaves a root folder alone", () => {
    expect(createPublicText("/home/sam")("at /home/sam/x and /home/samuel")).toBe("at ~/x and /home/samuel");
    expect(createPublicText("/")("/a/b")).toBe("/a/b");
  });

  test("a written line holds neither the home folder nor a token", async () => {
    vi.stubEnv("SONAR_TOKEN", "a-secret-token");
    onTestFinished(() => void vi.unstubAllEnvs());
    const directory = await temporaryDirectory();
    await createFileStepLog(directory).write(line({ detail: `${path.join(homedir(), "x")} a-secret-token` }));
    const text = await readFile(path.join(directory, "steps.jsonl"), "utf8");
    expect(text).not.toContain(JSON.stringify(homedir()).slice(1, -1));
    expect(text).not.toContain("a-secret-token");
    expect(text).toContain("[removed]");
  });

  test("a last line that was cut in half is left out, and the next line is whole", async () => {
    const directory = await temporaryDirectory();
    const file = path.join(directory, "steps.jsonl");
    await createFileStepLog(directory).write(line({}));
    await appendFile(file, '{"time":"2026-12-21T18:00:00.000Z","jobId":"jo');
    expect(await readLog(directory)).toHaveLength(1);

    const log = createFileStepLog(directory);
    await Promise.all([log.write(line({ event: "finished" })), log.write(line({ event: "heartbeat" }))]);
    expect((await readLog(directory)).map(({ event }) => event)).toEqual(["started", "finished", "heartbeat"]);
    expect(await readLines(file)).toHaveLength(4);
    expect(await readLog(path.join(directory, "none"))).toEqual([]);
  });
});

describe("the shift's record", () => {
  async function setUp() {
    const root = await temporaryDirectory();
    const place = { stateFolder: path.join(root, "state"), runsFolder: path.join(root, "runs") };
    return { place, open: (until: Date, now: Date) => openShift({ ...place, until, now }) };
  }

  test("the same end time continues an unfinished shift with its log, and another one starts a new shift", async () => {
    const { open } = await setUp();
    const first = await open(later(HOUR), START);
    expect(first).toMatchObject({ earlier: [], goneMs: null, record: { finished: false, finishedAt: null, folder: folderName(START) } });
    expect(first.record.folder).toMatch(/^\d{4}-\d\d-\d\dT\d\d-\d\d$/);
    await createFileStepLog(first.folder, () => later(60_000)).write(line({}));

    const again = await open(later(HOUR), later(180_000));
    expect(again).toMatchObject({ record: first.record, folder: first.folder, goneMs: 120_000, earlier: [{ event: "started" }] });

    const other = await open(later(2 * HOUR), START);
    expect(other.goneMs).toBeNull();
    expect(other.record.folder).toBe(`${folderName(START)}-2`);
  });

  test("a finished shift is never continued", async () => {
    const { open, place } = await setUp();
    const { record } = await open(later(HOUR), START);
    await finishShift(place.stateFolder, record, later(HOUR));
    expect(await readShift(place.stateFolder)).toMatchObject({ finished: true, finishedAt: later(HOUR).toISOString() });
    expect((await open(later(HOUR), later(60_000))).goneMs).toBeNull();
  });

  test.each(["{", "null", '{"version":1,"folder":"../escape"}'])("a shift file with %s is refused", async (contents) => {
    const { place } = await setUp();
    await mkdir(place.stateFolder);
    await writeFile(path.join(place.stateFolder, "shift.json"), contents);
    await expect(readShift(place.stateFolder)).rejects.toThrow("not a version 1 shift");
  });
});

describe("the spending", () => {
  test("adds up failed runs too, and counts runs without a cost instead of guessing", () => {
    const tally = createTally();
    const asked = () => tally.add({ event: "asked", data: {} });
    asked();
    tally.add({ event: "agent", data: { estimatedUsd: 0.1 } });
    asked();
    tally.add({ event: "tirion", data: { estimatedUsd: 0.2 } });
    expect(tally.spent()).toEqual({ usd: 0.3, unknownRuns: 0 });
    asked();
    tally.add({ event: "agent", data: { estimatedUsd: null } });
    asked();
    expect(tally.spent()).toEqual({ usd: 0.3, unknownRuns: 1 });
    expect(tally.spent(true)).toEqual({ usd: 0.3, unknownRuns: 2 });
    // The run that a crash cut off cost something that nobody knows.
    tally.add({ event: "restarted" });
    expect(tally.spent()).toEqual({ usd: 0.3, unknownRuns: 2 });
    expect(describeSpent(tally.spent())).toBe("about $0.30, plus 2 runs with cost unknown (an estimate at list prices)");
    expect(describeSpent({ usd: 1, unknownRuns: 1 })).toContain("1 run with cost unknown");
  });

  test.each([
    [0, "$0.00", "about $0.00"], [0.000001, "under $0.01", "under $0.01"], [0.0049, "under $0.01", "under $0.01"],
    [0.0051, "$0.01", "about $0.01"], [0.25, "$0.25", "about $0.25"],
  ])("shows %d dollars as %s", (usd, amount, sum) => {
    expect(dollars(usd)).toBe(amount);
    expect(describeSpent({ usd, unknownRuns: 0 })).toBe(`${sum} (an estimate at list prices)`);
  });

  test("assumes the average of the same agent's known runs for one without a cost, or a careful fixed amount", () => {
    const tally = createTally();
    const run = (agent: string, estimatedUsd: number | null, more: object = {}) => {
      tally.add({ event: "asked", data: { agent } });
      tally.add({ event: "agent", data: { agent, estimatedUsd, ...more } });
    };
    run("fixer", null);
    run("skeptic", null);
    expect(tally.assumedUsd()).toBeCloseTo(0.25);
    run("fixer", 0.4);
    run("fixer", 0.8);
    expect(tally.assumedUsd()).toBeCloseTo(0.65);
    // Two runs behind one question, of which one gave its cost.
    run("skeptic", 0.1, { runs: 2, runsWithoutCost: 1 });
    expect(tally.assumedUsd()).toBeCloseTo(0.6 + 0.2);
    // A crash cut this one off.
    tally.add({ event: "asked", data: { agent: "fixer" } });
    tally.add({ event: "restarted" });
    expect(tally.assumedUsd()).toBeCloseTo(1.2 + 0.2);
    expect(tally.spent()).toEqual({ usd: 1.3, unknownRuns: 4 });
  });

  test("reaches the cap with an assumed part, and says so only if that part mattered", () => {
    expect(whyCapped({ usd: 0.5, unknownRuns: 1 }, 0.4, 1)).toBeUndefined();
    expect(whyCapped({ usd: 0.8, unknownRuns: 1 }, 0.2, 1)).toBe(
      "the models cost about $0.80, plus 1 run with cost unknown (an estimate at list prices), and with $0.20 for the runs with cost unknown, which reaches the cap of $1.00; a part of that is assumed",
    );
    expect(whyCapped({ usd: 1, unknownRuns: 1 }, 0.2, 1)).not.toContain("assumed");
  });

  test("goes on from the log of before a restart", async () => {
    const written: StepLogEntry[] = [];
    const earlier = [{ ...line({ event: "agent", data: { estimatedUsd: 2 } }), time: START.toISOString() }];
    const watch = createShiftWatch({ write: async (entry) => void written.push(entry) }, earlier);
    await watch.log.write(line({ event: "tirion", data: { estimatedUsd: 1 } }));
    expect(watch.spent()).toEqual({ usd: 3, unknownRuns: 0 });
    expect(written).toHaveLength(1);
  });
});

test("the watch says what is going on now", async () => {
  const watch = createShiftWatch({ write: async () => {} });
  const after = async (changes: Partial<StepLogEntry>) => {
    await watch.log.write(line(changes));
    return watch.doing();
  };
  expect(watch.doing()).toBe("NightShift has been starting for 0 seconds.");
  let now = START;
  const waiting = createShiftWatch({ write: async () => {} }, [], () => now);
  await waiting.log.write(line({ step: "tests", event: "paused", data: { waitsFor: "Docker or the container", since: START.toISOString() } }));
  now = later(12 * 60_000);
  expect(waiting.doing()).toBe("NightShift has been waiting until Docker or the container answers again for 12 minutes.");
  expect(await after({})).toBe('NightShift has been making the change for one piece of work for 0 seconds.');
  const until = later(HOUR).toISOString();
  const paused = await after({ event: "paused", detail: "Claude usage limit reached.", data: { until } });
  expect(paused).toBe(`NightShift has been waiting for 0 seconds, until ${spokenClock(until)}. The AI's usage limit was reached.`);
  expect(await after({ jobId: "shift", step: "shift", event: "heartbeat" })).toBe(paused);
  expect(await after({ jobId: "shift", step: "shift", event: "waiting", data: { until: "later" } })).toContain("waiting for new work for 0 seconds, because there is nothing to do.");
  expect(await after({ jobId: "shift", step: "shift", event: "cap" })).toContain("because its spending limit is reached");
  expect(await after({ jobId: "shift", step: "shift" })).toContain("choosing what to do next");
  expect(await after({ jobId: "shift", step: "shift", event: "finished", detail: "2 jobs ran, 0 merged" })).toContain("writing the report");
  expect(await after({ jobId: "scout", step: "scout" })).toContain("looking for problems in the code that it can solve");
});

test("the watch says for how long a step goes on, also after a pause in it", async () => {
  let now = START;
  const watch = createShiftWatch({ write: async () => {} }, [], () => now);
  const doing = () => watch.doing((id) => (id === "job-1" ? "Update a from 1.0.0 to 1.1.0" : undefined));
  await watch.log.write(line({ attempt: 2 }));
  now = later(4 * 60_000);
  await watch.log.write(line({ attempt: 2, event: "asked" }));
  expect(doing()).toBe('NightShift has been making the change for "Update a from 1.0.0 to 1.1.0" (second try) for 4 minutes.');
  await watch.log.write(line({ attempt: 2, event: "paused", detail: "Claude usage limit reached." }));
  now = later(7 * 60_000);
  expect(doing()).toContain("NightShift has been waiting for 3 minutes.");
  await watch.log.write(line({ attempt: 2, event: "resumed" }));
  expect(doing()).toContain("for 7 minutes.");
  await watch.log.write(line({ step: "tests" }));
  expect(doing()).toContain("testing the change for");
  expect(doing()).toContain("for 0 seconds.");
});

describe("the heartbeat", () => {
  test("does not start a second beat while the first one is still written, and waits for it at the end", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    let started = 0;
    let finish = (): void => {};
    const stop = startHeartbeat(() => {
      started += 1;
      return new Promise((resolve) => { finish = resolve; });
    }, systemTimer);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS * 5);
    expect(started).toBe(1);
    finish();
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
    expect(started).toBe(2);
    let hasStopped = false;
    const stopping = stop().then(() => { hasStopped = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(hasStopped).toBe(false);
    finish();
    await stopping;
  });

  test("beats every minute, also after a failed beat, and stops", async () => {
    expect(HEARTBEAT_MS).toBe(60_000);
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    let beats = 0;
    const stop = startHeartbeat(async () => {
      beats += 1;
      if (beats === 1) {
        throw new Error("the disk is full");
      }
    }, systemTimer);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS * 3);
    expect(beats).toBe(3);
    await stop();
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS * 3);
    expect(beats).toBe(3);
  });
});

describe("a pause", () => {
  test("ends at its reset time before the end time, and else at the end time", async () => {
    const clock = fastClock(START.getTime());
    await pauseUntil(later(HOUR), clock, later(2 * HOUR));
    expect(clock.now()).toEqual(later(HOUR));
    await expect(pauseUntil(later(5 * HOUR), clock, later(2 * HOUR))).rejects.toThrow(ShiftOver);
    expect(clock.now()).toEqual(later(2 * HOUR));
    await expect(pauseUntil(later(5 * HOUR), clock, later(HOUR))).rejects.toThrow(ShiftOver);
    expect(clock.now()).toEqual(later(2 * HOUR));
    await pauseUntil(later(5 * HOUR), clock);
    expect(clock.now()).toEqual(later(5 * HOUR));
  });

  test("of a service ends at the end time too", async () => {
    const clock = fastClock(START.getTime());
    const work = async () => {
      throw new TemporaryProblem("GitHub's limit", later(5 * HOUR));
    };
    await expect(createPatience(clock, later(HOUR))(work)).rejects.toThrow(ShiftOver);
    expect(clock.now()).toEqual(later(HOUR));
  });
});

describe("an agent", () => {
  async function agentWith(results: (string | Error)[], changes: Partial<AgentOptions> = {}, costOfRun: (run: number) => number | null = () => 0.5) {
    const clock = fastClock(START.getTime());
    const written: StepLogEntry[] = [];
    const generate = vi.fn(async () => {
      const result = results.shift()!;
      if (result instanceof Error) {
        throw result;
      }
      return { content: result, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
    });
    const ask = createAgent({
      id: "a", name: "A", instructions: "Be brief.", provider: { id: "m", supports: ["text"], generate, lastCostUsd: () => costOfRun(generate.mock.calls.length) },
      log: { write: async (entry) => void written.push(entry) }, waitSeconds: 600, clock, ...changes,
    });
    return { clock, written, generate, ask: () => ask("Question", { jobId: "scout", step: "scout", attempt: 1 }) };
  }
  const limit = (ms: number) => new TemporaryProblem("usage limit reached", later(ms));

  test("waits for a limit that resets before the end time, and logs the cost of each run", async () => {
    const { ask, clock, written } = await agentWith([limit(HOUR), "Answer"], { endsAt: later(2 * HOUR) });
    expect(await ask()).toBe("Answer");
    expect(clock.now()).toEqual(later(HOUR));
    expect(written.map(({ event }) => event)).toEqual(["asked", "agent", "paused", "resumed", "asked", "agent"]);
    expect(written[1]).toMatchObject({ detail: "no answer: usage limit reached", data: { agent: "a", estimatedUsd: 0.5 } });
    expect(written[5]).toMatchObject({ detail: "answered", data: { estimatedUsd: 0.5 } });
  });

  test.each<[string, (number | null)[], string | Error, object, object]>([
    ["adds up both", [0.25, 0.5], "Answer", { usd: 0.75, unknownRuns: 0 }, { inputTokens: 2, outputTokens: 2, runsWithoutTokens: 0 }],
    ["counts one without a cost", [null, 0.5], "Answer", { usd: 0.5, unknownRuns: 1 }, { inputTokens: 2, runsWithoutTokens: 0 }],
    ["counts two without a cost", [null, null], "Answer", { usd: 0, unknownRuns: 2 }, { inputTokens: 2, runsWithoutTokens: 0 }],
    ["keeps the first when the second fails", [0.25, 0.5], new Error("strange"), { usd: 0.75, unknownRuns: 0 }, { inputTokens: 1, runsWithoutTokens: 1 }],
  ])("that Omega asks again after an empty answer %s", async (_name, costs, second, spent, tokens) => {
    const { ask, generate, written } = await agentWith(["", second], {}, (run) => costs[run - 1]!);
    await (second instanceof Error ? expect(ask()).rejects.toThrow("strange") : expect(ask()).resolves.toBe(second));
    expect(generate).toHaveBeenCalledTimes(2);
    expect(written.map(({ event }) => event)).toEqual(["asked", "agent"]);

    const tally = createTally();
    written.forEach((entry) => tally.add(entry));
    expect(tally.spent()).toEqual(spent);
    const logged = written.map((entry) => ({ ...entry, time: START.toISOString() }));
    expect(useByRole(logged)).toMatchObject([{ role: "a", runs: 2, spent, ...tokens }]);
  });

  test("ends with the shift at a limit that resets after the end time", async () => {
    const { ask, clock, written, generate } = await agentWith([limit(100 * HOUR)], { endsAt: later(2 * HOUR) });
    await expect(ask()).rejects.toThrow(ShiftOver);
    expect(total(clock.slept)).toBe(2 * HOUR);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(written.at(-1)).toMatchObject({ event: "paused", data: { until: later(100 * HOUR).toISOString() } });
  });

  test("is not asked at the cap", async () => {
    const { ask, generate, written } = await agentWith(["Answer"], {
      beforeAsking: () => {
        throw new CapReached("the cap is reached");
      },
    });
    await expect(ask()).rejects.toThrow(CapReached);
    expect(generate).not.toHaveBeenCalled();
    expect(written).toEqual([]);
  });
});

describe("Tirion at a usage limit", () => {
  const job = { id: "job-1", title: "Fix one thing", instructions: "Fix it." };

  async function fixerWith(resets: string) {
    const root = await temporaryDirectory();
    const clock = fastClock(START.getTime());
    const written: StepLogEntry[] = [];
    const results = [
      { exitCode: 1, stdout: '{"usage":{"turn":{"estimated_usd_micros":250000}}}', stderr: `quota exhausted; resets in ${resets}` },
      { exitCode: 0, stdout: "{}", stderr: "" },
    ];
    const runTirion = vi.fn(async (_task: TirionTask) => ({ timedOut: false, durationMs: 1, ...results.shift()! }));
    const worktree = { path: root, reset: async () => {}, commit: async () => ({ status: "committed" as const, commit: "new", files: ["a.txt"] }) };
    const fixerUntil = (endsAt: Date) => createFixer({
      worktrees: { prepare: async () => ({ path: root, baseCommit: "base" }), open: async () => worktree },
      runTirion, log: { write: async (entry) => void written.push(entry) }, stateFolder: path.join(root, "fixer"), waitSeconds: 600, clock, endsAt,
    });
    const request = { job, attempt: 1, worktreePath: root, resetTo: "base", feedback: null };
    return { clock, written, runTirion, fix: (endsAt: Date) => fixerUntil(endsAt).fix(request) };
  }

  test("waits when it resets before the end time, and the failed run's cost counts", async () => {
    const { fix, clock, written, runTirion } = await fixerWith("1h");
    expect(await fix(later(2 * HOUR))).toMatchObject({ status: "committed" });
    expect(clock.now()).toEqual(later(HOUR + 60_000));
    expect(written.filter(({ event }) => event === "tirion").map(({ data }) => data?.["estimatedUsd"])).toEqual([0.25, null]);
    expect(runTirion.mock.calls[0]![0].text).toContain("There is no shell");
  });

  test("ends with the shift when it resets later, and the next shift goes on with the same try", async () => {
    const { fix, clock, written, runTirion } = await fixerWith("5h");
    await expect(fix(later(2 * HOUR))).rejects.toThrow(ShiftOver);
    expect(clock.now()).toEqual(later(2 * HOUR));
    expect(runTirion).toHaveBeenCalledTimes(1);
    expect(await fix(later(24 * HOUR))).toMatchObject({ status: "committed" });
    expect(clock.now()).toEqual(later(5 * HOUR + 60_000));
    expect(written.every(({ attempt }) => attempt === 1)).toBe(true);
  });
});

describe("what is remembered", () => {
  const LOGGED = { jobId: "scout", step: "scout", attempt: 1 } as const;

  test("an agent is asked again only when its facts changed", async () => {
    const ask = vi.fn(async (input: string) => `about ${input}`);
    const remembered = rememberAnswers(ask, fastClock(), withoutAges);
    const facts = (age: number, name = "x") => JSON.stringify({ name, ageInDays: age });
    for (let round = 0; round < 10; round += 1) {
      expect(await remembered("base-1")(facts(round), LOGGED)).toBe(`about ${facts(0)}`);
    }
    expect(ask).toHaveBeenCalledTimes(1);
    await remembered("base-2")(facts(0), LOGGED);
    await remembered("base-1")(facts(0, "y"), LOGGED);
    expect(ask).toHaveBeenCalledTimes(3);
  });

  test("a question that failed is asked again", async () => {
    const ask = vi.fn(async () => "Answer").mockRejectedValueOnce(new Error("strange"));
    const remembered = rememberAnswers(ask, fastClock())();
    await expect(remembered("x", LOGGED)).rejects.toThrow("strange");
    expect(await remembered("x", LOGGED)).toBe("Answer");
  });

  const isGood = (answer: string): boolean => answer.startsWith("good");

  test("a refused answer is kept for 30 minutes only, and a usable one for good", async () => {
    const clock = fastClock(START.getTime());
    const answers = ["bad", "good"];
    const ask = vi.fn(async () => answers.shift()!);
    const remembered = rememberAnswers(ask, clock)();
    expect(await remembered("x", LOGGED, isGood)).toBe("bad");
    await clock.sleep(HOUR / 2 - 1);
    expect(await remembered("x", LOGGED, isGood)).toBe("bad");
    expect(ask).toHaveBeenCalledTimes(1);
    await clock.sleep(1);
    expect(await remembered("x", LOGGED, isGood)).toBe("good");
    await clock.sleep(10 * HOUR);
    expect(await remembered("x", LOGGED, isGood)).toBe("good");
    expect(ask).toHaveBeenCalledTimes(2);
  });

  test("a corrected answer is kept for the first question, so it is not asked again", async () => {
    const clock = fastClock(START.getTime());
    const answers = ["bad", "good"];
    const ask = vi.fn(async () => answers.shift()!);
    const remembered = rememberAnswers(ask, clock)("base-1");
    const read = (answer: string) => (isGood(answer) ? { answer } : "it was bad");
    const useful: AskAgent = (input, logged) => remembered(input, logged, isGood);
    expect(await askUntilUsable(useful, "x", LOGGED, read)).toEqual({ answer: "good" });
    await clock.sleep(HOUR);
    expect(await askUntilUsable(useful, "x", LOGGED, read)).toEqual({ answer: "good" });
    expect(ask).toHaveBeenCalledTimes(2);
  });

  test("one bad moment costs a scout no more than half an hour", async () => {
    const clock = fastClock(START.getTime());
    const good = JSON.stringify({ decisions: [{ id: debtJobId("a.ts", "typescript:S7773"), decision: "keep", reason: "Small." }] });
    const answers = ["Sorry", "Sorry", good];
    const ask = vi.fn(async () => answers.shift()!);
    const remembered = rememberAnswers(ask, clock);
    const sonar = {
      latestAnalysis: async () => ({ key: "1", commit: "base-1" }), openIssues: async () => [{ key: "1", file: "a.ts", rule: "typescript:S7773", type: "CODE_SMELL", line: 1, message: "m" }],
    } as unknown as SonarClient;
    const look = () => scout({ sonar, base: { commit: "base-1", files: new Map([["a.ts", "100644"]]) }, ask: remembered("base-1"), log: { write: async () => {} } });
    await expect(look()).rejects.toThrow("invalid answer 2 times");
    await clock.sleep(HOUR / 6);
    await expect(look()).rejects.toThrow("invalid answer 2 times");
    expect(ask).toHaveBeenCalledTimes(2);
    await clock.sleep(HOUR / 3);
    expect((await look()).jobs).toHaveLength(1);
  });

  test("npm is asked once an hour for the same commit", async () => {
    const clock = fastClock(START.getTime());
    const remember = rememberForAnHour(clock);
    const read = vi.fn(async () => "facts");
    await remember("base-1", read);
    await clock.sleep(HOUR - 1);
    await remember("base-1", read);
    expect(read).toHaveBeenCalledTimes(1);
    await clock.sleep(1);
    await remember("base-1", read);
    await remember("base-2", read);
    expect(read).toHaveBeenCalledTimes(3);
  });

  test("a failed look at npm is not remembered, and the good one after it is", async () => {
    const clock = fastClock(START.getTime());
    const remember = rememberForAnHour(clock);
    const read = vi.fn(async () => "facts").mockRejectedValueOnce(new Error("no network"));
    await expect(remember("base-1", read)).rejects.toThrow("no network");
    await clock.sleep(HOUR / 6);
    expect(await remember("base-1", read)).toBe("facts");
    await clock.sleep(HOUR - 1);
    expect(await remember("base-1", read)).toBe("facts");
    expect(read).toHaveBeenCalledTimes(2);
  });
});
