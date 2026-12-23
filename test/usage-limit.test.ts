/* The real messages of a reached usage limit, at every place that asks a model. Without git and without any service. */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { createAgent, type AskAgent } from "../src/agent.ts";
import { createBabysitter } from "../src/babysitter.ts";
import { createClaudeProvider } from "../src/claude-provider.ts";
import type { ContainerFolders, WorkFolder } from "../src/container-folder.ts";
import { scoutDependencies, updateJobId } from "../src/dependency-scout.ts";
import { createFixer } from "../src/fixer.ts";
import { orderJobs } from "../src/foreman.ts";
import { HEARTBEAT_MS, startHeartbeat } from "../src/heartbeat.ts";
import { spokenClock } from "../src/local-time.ts";
import { timelineIn, troublesIn } from "../src/log-story.ts";
import { askReporter } from "../src/night-report.ts";
import { debtJobId, scout } from "../src/scout.ts";
import { describeStill } from "../src/sentences.ts";
import { ShiftOver } from "../src/shift-over.ts";
import { createShiftWatch } from "../src/shift-watch.ts";
import { createSkeptic } from "../src/skeptic.ts";
import type { LoggedEntry, StepLogEntry } from "../src/step-log.ts";
import { fakeContainer } from "./fake-container.ts";
import { fastClock } from "./fake-sonar.ts";
import { temporaryDirectory } from "./helpers.ts";
import { fakeGit, job, setUp } from "./night.ts";

const FAKE_CLAUDE = fileURLToPath(new URL("./fixtures/fake-claude.ts", import.meta.url));
const FIRST = "You've hit your 5-hour limit · resets 5:50pm (Asia/Kolkata)";
const START = Date.parse("2026-12-23T09:40:00Z");
const RESET = "2026-12-23T12:21:00.000Z";
const REAL: [message: string, start: string, until: string][] = [
  [FIRST, "2026-12-23T09:40:00Z", RESET],
  ["You've hit your 5-hour limit · resets 1pm (Asia/Kolkata)", "2026-12-23T05:00:00Z", "2026-12-23T07:31:00.000Z"],
  ["You've hit your 5-hour limit · resets 12am (Asia/Kolkata)", "2026-12-23T16:00:00Z", "2026-12-23T18:31:00.000Z"],
];

/** An agent whose Claude Code first says these messages and then this answer. */
async function agentWith(messages: string[], answer: string, start = START, more: { waitsUntil?: Date } = {}) {
  const folder = await temporaryDirectory();
  const plan = JSON.stringify([...messages.map((result) => ({ exitCode: 1, isError: true, result })), { result: answer }]);
  await Promise.all(["plan.json", "skeptic.json"].map((name) => writeFile(path.join(folder, name), plan)));
  const clock = fastClock(start);
  const entries: LoggedEntry[] = [];
  const log = { write: async (entry: StepLogEntry) => void entries.push({ time: clock.now().toISOString(), ...entry }) };
  const provider = createClaudeProvider({ executable: process.execPath, leadingArguments: [FAKE_CLAUDE, folder], model: "m", timeLimitSeconds: 60, now: clock.now });
  const ask = createAgent({ id: "a", name: "A", instructions: "Be brief.", provider, log, waitSeconds: 1_800, clock, ...more });
  const questions = async () => (await readFile(path.join(folder, "runs.jsonl"), "utf8")).trim().split("\n").map((line) => (JSON.parse(line) as { stdin: string }).stdin);
  return { ask, log, entries, clock, questions, pauses: () => entries.filter(({ event }) => event === "paused").map(({ data }) => data!["until"]) };
}

describe("each place waits for the reset and then asks the same thing again:", () => {
  const change = { job: job("debt-a"), worktreePath: "", baseCommit: "b", commit: "c", checks: {} };
  const changes = {
    files: async () => [], patch: async () => "", size: async () => ({ files: 1, added: 1, removed: 1, binaryFiles: [] }), read: async () => undefined, naming: async () => [], forbidden: async () => undefined,
  };
  const debt = debtJobId("a.ts", "typescript:S1");
  const outdated = updateJobId("left-pad", "1.3.0");
  type Log = Awaited<ReturnType<typeof agentWith>>["log"];

  const places: [name: string, answer: object | string, work: (ask: AskAgent, log: Log, clock: ReturnType<typeof fastClock>) => Promise<unknown>, expected: object][] = [
    ["the debt scout", { decisions: [{ id: debt, decision: "keep", reason: "Mechanical." }] }, (ask, log) => scout({
      ask, log, base: { commit: "base", files: new Map([["a.ts", "100644"]]) },
      sonar: {
        latestAnalysis: async () => ({ key: "k", commit: "base" }), openIssues: async () => [{ key: "1", rule: "typescript:S1", type: "CODE_SMELL", message: "m", file: "a.ts", line: 1 }],
      } as never,
    }), { jobs: [{ id: debt }] }],
    ["the dependency scout", { decisions: [{ id: outdated, verdict: "safe", reason: "Small." }] }, (ask, log, clock) => {
      const lockfile = JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/left-pad": { version: "1.2.0" } } });
      const outputs: Record<string, unknown> = { outdated: { "left-pad": { current: "1.2.0", wanted: "1.3.0", latest: "1.3.0" } }, audit: { vulnerabilities: {} }, view: { "1.3.0": "2026-01-01T00:00:00Z" } };
      const run = async ([, command = ""]: readonly string[]) => ({ exitCode: 0, stdout: JSON.stringify(outputs[command] ?? {}), stderr: "", timedOut: false });
      const container = { startedAt: async () => "first", exec: async ({ command }: { command: readonly string[] }) => (command[0] === "npm" ? run(command) : { exitCode: 0, stdout: lockfile, stderr: "", timedOut: false }) };
      const folders = { use: async (_plan: unknown, work: (folder: WorkFolder) => Promise<unknown>) => work({ run } as unknown as WorkFolder) } as unknown as ContainerFolders;
      return scoutDependencies({
        ask, log, clock, container: { ...fakeContainer({}).container, ...container }, folders, targetRepo: "repo", projectFolder: "/p", installTimeLimitSeconds: 1,
        base: { commit: "base", files: new Map([["package.json", "100644"], ["package-lock.json", "100644"]]) },
        git: async (args) => (args.at(-1)!.endsWith("package.json") ? JSON.stringify({ dependencies: { "left-pad": "^1.2.0" } }) : lockfile),
      });
    }, { jobs: [{ id: outdated }] }],
    ["the foreman", { order: ["debt-b", "debt-a"], hold: [] }, (ask, log) => orderJobs(["debt-a", "debt-b"].map((id) => job(id, { file: `${id}.ts`, rule: "r", sonarType: "CODE_SMELL" })), ask, log), { order: [{ id: "debt-b" }, { id: "debt-a" }] }],
    ["the Skeptic", { verdict: "approve", reason: "Fine." }, (ask, log) => createSkeptic({ ask, log, changes }).review(change, 1), { passed: true, review: { verdict: "approve", attempt: 1 } }],
    ["the babysitter", { cause: "A typo", advice: "Correct it", personMustDecide: false }, (ask, log) => createBabysitter({ ask, log, changes }).brief({ change, reason: "r", attempt: 1 }), { cause: "A typo" }],
    ["the reporter", "The night was quiet.", async (ask, log) => {
      const { place, folder } = await setUp({}, fakeGit());
      await askReporter({ ...place, ask, log, whyNot: undefined });
      return JSON.parse(await readFile(path.join(folder, "reporter.json"), "utf8")) as object;
    }, { text: "The night was quiet." }],
  ];

  test.each(places)("%s", async (_name, answer, work, expected) => {
    const { ask, log, clock, entries, pauses, questions } = await agentWith([FIRST], typeof answer === "string" ? answer : JSON.stringify(answer));
    expect(await work(ask, log, clock)).toMatchObject(expected);
    expect(pauses()).toEqual([RESET]);
    expect(clock.now().toISOString()).toBe(RESET);
    expect(entries.filter(({ event }) => event === "failed")).toEqual([]);
    const [first, second, ...rest] = await questions();
    expect([second, rest]).toEqual([first, []]);
  });

  test.each(REAL)("Tirion's fixes, after %s", async (message, start, until) => {
    const clock = fastClock(Date.parse(start));
    const entries: LoggedEntry[] = [];
    const tasks: string[] = [];
    const fixer = createFixer({
      stateFolder: await temporaryDirectory(), waitSeconds: 1_800, clock,
      log: { write: async (entry) => void entries.push({ time: clock.now().toISOString(), ...entry }) },
      worktrees: { open: async () => ({ path: "w", reset: async () => {}, commit: async () => ({ status: "committed", commit: "c", files: [] }) }) } as never,
      runTirion: async ({ text }) => {
        tasks.push(text);
        return { exitCode: tasks.length === 1 ? 1 : 0, stdout: "{}", stderr: tasks.length === 1 ? `error: the model did not answer\n${message}\n` : "", timedOut: false, durationMs: 1 };
      },
    });
    expect(await fixer.fix({ job: job("debt-a"), attempt: 1, worktreePath: "w", resetTo: "b", feedback: null })).toEqual({ status: "committed", commit: "c" });
    expect(clock.now().toISOString()).toBe(until);
    expect(tasks[1]).toBe(tasks[0]);
    expect(entries.every(({ attempt }) => attempt === 1)).toBe(true);
    const told = `The AI usage limit was reached. NightShift waited from ${spokenClock(start)} to ${spokenClock(until)} and then went on with the same job.`;
    expect(entries.find(({ event }) => event === "resumed")!.detail).toBe(told);
    // Without a heartbeat in this test, the wait is a silence too.
    expect(troublesIn(entries).filter(({ kind }) => kind !== "gap")).toMatchObject([{ kind: "pause", limit: { end: "went on", isJob: true } }]);
    expect(timelineIn(entries).map(describeStill)).toContainEqual({ what: "Pause", means: `${told} A wait does not use up a try.` });
  });
});

test.each(REAL)("Claude Code's own words are read: %s", async (message, start, until) => {
  const { ask, pauses } = await agentWith([message], "Answer", Date.parse(start));
  expect(await ask("Question", { jobId: "scout", step: "scout", attempt: 1 })).toBe("Answer");
  expect(pauses()).toEqual([until]);
});

test("a limit that is still reached after the reset waits five minutes at a time, and never until tomorrow", async () => {
  const { ask, clock, pauses } = await agentWith([FIRST, FIRST, FIRST], "Answer");
  expect(await ask("Question", { jobId: "scout", step: "scout", attempt: 1 })).toBe("Answer");
  expect(pauses()).toEqual([RESET, "2026-12-23T12:26:00.000Z", "2026-12-23T12:31:00.000Z"]);
  expect(clock.now().toISOString()).toBe("2026-12-23T12:31:00.000Z");
});

test("an agent that may not wait that long gives up at once", async () => {
  const { ask, clock } = await agentWith([FIRST], "Answer", START, { waitsUntil: new Date(START + 60_000) });
  await expect(ask("Question", { jobId: "reporter", step: "reporter", attempt: 1 })).rejects.toThrow(ShiftOver);
  expect(clock.slept).toEqual([]);
});

test("the heartbeat goes on every minute during the wait and names the time when it goes on", async () => {
  let now = START;
  const watch = createShiftWatch({ write: async () => {} }, [], () => new Date(now));
  await watch.log.write({ jobId: "debt-a", step: "fix", attempt: 1, event: "paused", detail: FIRST, data: { until: RESET } });
  const said: string[] = [];
  let beat = (): void => {};
  let every = 0;
  const stop = startHeartbeat(async () => void said.push(watch.doing()), (ms, work) => {
    [every, beat] = [ms, work];
    return () => {};
  });
  for (let minute = 1; minute <= 3; minute += 1) {
    now += every;
    beat();
    await new Promise((resolve) => setImmediate(resolve));
  }
  await stop();
  expect(every).toBe(HEARTBEAT_MS);
  expect(said).toEqual(["60 seconds", "2 minutes", "3 minutes"].map((length) => `NightShift has been waiting for ${length}, until ${spokenClock(RESET)}. The AI's usage limit was reached.`));
});

test("a wait that the shift's end cut off, or that is still open, says so", () => {
  const line = (minute: number, entry: Partial<StepLogEntry>): LoggedEntry => ({ time: new Date(START + minute * 60_000).toISOString(), jobId: "debt-a", step: "fix", attempt: 1, event: "started", ...entry });
  const paused = line(1, { event: "paused", detail: FIRST });
  expect(timelineIn([paused, line(9, { event: "unfinished" })]).map((span) => describeStill(span).means)[0]).toContain(" until the shift ended.");
  expect(timelineIn([paused, line(9, { event: "heartbeat" })]).map((span) => describeStill(span).means)[0]).toContain("NightShift has been waiting since ");
});
