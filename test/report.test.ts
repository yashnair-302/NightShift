import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { createFileCheckpointStore, type JobRecord } from "../src/checkpoint-store.ts";
import type { Git } from "../src/git.ts";
import { initialState, type Job, type JobState, type PackageUpdate } from "../src/job.ts";
import { askReporter, REPORT_FILE, saveRecheck, writeReport } from "../src/night-report.ts";
import type { OpenPullRequest, PullRequestReport } from "../src/pull-request-watch.ts";
import { READY } from "../src/pull-requests.ts";
import { createFileQueue } from "../src/queue.ts";
import type { RebuildNews } from "../src/rebuild.ts";
import { collectFacts } from "../src/report-facts.ts";
import { localTime } from "../src/report.ts";
import { checkParagraph } from "../src/reporter.ts";
import { ShiftOver } from "../src/shift-over.ts";
import { whyCapped } from "../src/spending.ts";
import { finishShift, openShift } from "../src/shift-record.ts";
import { createFileStepLog, type StepLogEntry } from "../src/step-log.ts";
import { fastClock } from "./fake-sonar.ts";
import { temporaryDirectory } from "./helpers.ts";

const START = Date.parse("2026-12-21T18:00:00Z");
const at = (minute: number): Date => new Date(START + minute * 60_000);

const job = (id: string, changes: Partial<Job> = {}): Job => ({ id, title: `Fix ${id}`, instructions: "Fix it.", mayMergeAlone: true, ...changes });

/** A job whose pull request is open and as good as it gets. */
function ready(one: Job, number: number, changes: Partial<JobState> = {}): JobState {
  const commit = `commit-${number}`;
  return {
    ...initialState(one),
    commit,
    resetTo: commit,
    checks: { tests: "passed", skeptic: "passed", gate: "passed", others: "there are none" },
    reviews: [{ attempt: 1, commit, verdict: "approve", reason: "Nothing is wrong.", advice: "", facts: [] }],
    prNumber: number,
    outcome: "parked",
    parkReason: READY,
    ...changes,
  };
}

function openReport({ job: { id }, prNumber, resetTo }: JobState, changes: Partial<OpenPullRequest> = {}): PullRequestReport {
  return {
    jobId: id, number: prNumber!, url: null, state: "open", hasConflict: false, headCommit: resetTo, checkedCommit: resetTo,
    holdsCheckedCommit: true, gate: "passed", gateReason: null, newIssues: null, ...changes,
  };
}

type Line = [minute: number, entry: Partial<StepLogEntry>];

interface Night {
  states?: JobState[];
  recheck?: PullRequestReport[];
  lines?: Line[];
  isFinished?: boolean;
  running?: Job;
  held?: { job: Job; reason: string }[];
  skipped?: object[];
}

/** Every merge works, except one of a commit that is named here. */
const fakeGit = (conflicts: readonly string[] = []): Git => async (args) => {
  if (args[0] === "merge-tree" && conflicts.includes(args.at(-1)!)) {
    throw new Error("git merge-tree failed", { cause: { code: 1 } });
  }
  return args[0] === "merge-tree" ? "tree\n" : "tip\n";
};

/** Writes what a shift leaves on disk. */
async function setUp({ states = [], recheck, lines = [], isFinished = true, running, held = [], skipped }: Night = {}, git = fakeGit()) {
  const root = await temporaryDirectory();
  const stateFolder = path.join(root, "state");
  const runsFolder = path.join(root, "runs");
  const { record, folder } = await openShift({ stateFolder, runsFolder, until: at(60), now: at(0) });
  let now = at(0);
  const log = createFileStepLog(folder, () => now);
  const write = async ([minute, entry]: Line) => {
    now = at(minute);
    await log.write({ jobId: "shift", step: "shift", attempt: 1, event: "started", ...entry });
  };
  for (const line of lines) {
    await write(line);
  }
  const queue = createFileQueue({ file: path.join(stateFolder, "queue.json"), hasFinished: async () => false, clock: fastClock(START) });
  const checkpoints = createFileCheckpointStore(stateFolder);
  await queue.plan(running === undefined ? [] : [running], held);
  if (running !== undefined) {
    await queue.claim(running);
  }
  for (const state of states) {
    const checkpoint = { state: { nodes: { log: { content: state } } } } as unknown as JobRecord["checkpoint"];
    await checkpoints.save({ version: 1, job: state.job, checkpoint });
    await write([1, { jobId: state.job.id, step: "log", event: "finished", detail: state.outcome! }]);
  }
  if (recheck !== undefined) {
    await saveRecheck(folder, at(50), recheck);
  }
  if (skipped !== undefined) {
    await mkdir(path.join(stateFolder, "scouts", "debt"), { recursive: true });
    await writeFile(path.join(stateFolder, "scouts", "debt", "skipped.json"), JSON.stringify({ skipped }));
  }
  if (isFinished) {
    await finishShift(stateFolder, record, at(60));
  }
  const place = { settings: { targetRepo: root, githubRepo: "owner/target", baseBranch: "master" }, stateFolder, runsFolder, git };
  const read = async () => {
    await writeReport(place);
    return readFile(path.join(folder, REPORT_FILE), "utf8");
  };
  return { place, folder, log, read };
}

/** The text under one heading. */
const section = (report: string, name: string): string => report.split(`\n## ${name}\n`)[1]?.split("\n## ")[0]?.trim() ?? "";
const lineWith = (text: string, part: string): string => text.split("\n").find((line) => line.includes(part)) ?? "";

const update = (name: string, changes: Partial<PackageUpdate> = {}): PackageUpdate => ({
  kind: "update", name, from: "1.0.0", to: "1.1.0", range: "^1.0.0", level: "minor", vulnerability: null, releasedAt: null, ...changes,
});

describe("what needs a person", () => {
  async function needsYou(state: JobState, report: PullRequestReport | undefined = openReport(state)): Promise<string> {
    const { read } = await setUp({ states: [state], recheck: report === undefined ? [] : [report] });
    return section(await read(), "Needs you");
  }

  test("only a change that passed everything is ready to merge", async () => {
    const text = await needsYou(ready(job("debt-a"), 1));
    expect(text).toContain("**Ready to merge**\n\n- [pull request 1](https://github.com/owner/target/pull/1) Fix debt-a (`debt-a`)");
    expect(text).not.toContain("Look first");
  });

  const review = (changes: Partial<NonNullable<JobState["reviews"]>[number]>) =>
    ({ reviews: [{ attempt: 1, commit: "commit-1", verdict: "approve" as const, reason: "Why.", advice: "", facts: [], ...changes }] });

  test.each<[string, Partial<JobState>, Partial<Job>, string]>([
    ["an approval of another commit", review({ commit: "commit-0" }), {}, "has not reviewed exactly this commit"],
    ["a question of the Skeptic", review({ verdict: "person", reason: "Is this API public?" }), {}, "asks a person to look: Is this API public?"],
    ["a fact from code", review({ facts: ["fewer assertions"] }), {}, "fewer assertions"],
    ["a failed test", { checks: { tests: "failed", gate: "passed", others: "there are none" } }, {}, "the tests: failed"],
    ["a gate without a result", { checks: { tests: "passed", others: "there are none" } }, {}, "gate during the job: no result"],
    ["a second try that was never pushed", { commit: "commit-2" }, {}, "a second try was rejected before its push"],
    ["a major update", {}, { package: update("x", { level: "major" }) }, "it is a major update"],
    ["a risky fix", {}, { risky: true }, "thought this fix risky"],
    ["a change that never merges alone", {}, { mayMergeAlone: false }, "always needs a person"],
    ["another reason to park", { parkReason: "it is a draft" }, {}, "it is a draft"],
  ])("%s means: look first", async (_name, state, change, reason) => {
    const text = await needsYou(ready(job("debt-a", change), 1, state));
    expect(text).not.toContain("Ready to merge");
    expect(lineWith(text, "debt-a")).toContain(reason);
  });

  test.each<[string, Partial<OpenPullRequest>, string]>([
    ["a conflict", { hasConflict: true }, "it has a conflict with the base branch"],
    ["an unknown conflict", { hasConflict: null }, "does not say yet"],
    ["a newer commit", { headCommit: "commit-9" }, "it now holds commit commit-9, which the crew did not check"],
    ["a failed gate", { gate: "failed", gateReason: "coverage" }, "the quality gate: failed, coverage"],
    ["new issues", { newIssues: { total: 2, issues: [] } }, "adds 2 new SonarQube issues"],
  ])("%s at the recheck means: look first", async (_name, change, reason) => {
    const state = ready(job("debt-a"), 1);
    const text = await needsYou(state, openReport(state, change));
    expect(text).not.toContain("Ready to merge");
    expect(lineWith(text, "debt-a")).toContain(reason);
  });

  test("a pull request that was not rechecked, or could not be read, is not ready", async () => {
    const state = ready(job("debt-a"), 1);
    const { read } = await setUp({ states: [state] });
    expect(section(await read(), "Needs you")).toContain("not rechecked at the end of the shift");
    expect(await needsYou(state, { jobId: "debt-a", number: 1, url: null, state: "unreadable", problem: "no network" })).toContain("could not be read again: no network");
  });

  test("someone else's words cannot make a link, a mention or a new line", async () => {
    const text = await needsYou(ready(job("debt-a", { title: "Ask @owner\n# Now" }), 1, review({ verdict: "person", reason: "See [this](https://evil.example)" })));
    expect(text).not.toContain("@owner");
    expect(text).not.toContain("https://evil.example");
    expect(text).not.toContain("[this]");
    expect(text).not.toContain("\n# Now");
  });
});

test("a full night fills every section", async () => {
  const smell = ready(job("debt-smell", { file: "a.ts", rule: "r", sonarType: "CODE_SMELL", issues: [{ line: 1, message: "x" }, { line: 2, message: "y" }] }), 1);
  const vulnerable = ready(job("deps-bad", { package: update("bad", { vulnerability: { severity: "high", advisories: ["GHSA-1"] } }) }), 2);
  const second = ready(job("debt-second", { sonarType: "CODE_SMELL" }), 3, {
    attempt: 2,
    firstFailure: { reason: "a.test.ts failed", commit: "old", brief: { cause: "a wrong import", advice: "", needsPerson: false }, secondTry: "other" },
  });
  const merged = ready(job("debt-merged"), 4, { outcome: "merged", parkReason: null, undo: "git revert abc" });
  const closed = ready(job("debt-closed"), 5);
  const parked: JobState = { ...initialState(job("debt-parked")), outcome: "parked", parkReason: "both tries failed" };
  const agent = (role: string, estimatedUsd: number | null): Line[] => [
    [2, { jobId: "scout", step: "scout", event: "asked", data: { agent: role } }],
    [3, { jobId: "scout", step: "scout", event: "agent", data: { agent: role, estimatedUsd, usage: { inputTokens: 100, outputTokens: 7 } } }],
  ];
  const { read, place } = await setUp({
    states: [smell, vulnerable, second, merged, closed, parked],
    recheck: [openReport(smell), openReport(vulnerable), openReport(second), { jobId: "debt-closed", number: 5, url: null, state: "closed" }],
    held: [{ job: job("debt-held"), reason: "held back by the foreman: same file" }],
    skipped: [{ id: "debt-x", file: "x.ts", rule: "r1", reason: "the agent: too risky" }, { id: "debt-y", file: "y.ts", rule: "r2", reason: "the agent: unclear" }],
    lines: [
      [0, { detail: "the shift runs" }],
      [1, { event: "numbers", data: { at: "start", base: "base", openIssues: 12, vulnerablePackages: 3 } }],
      ...agent("debt-scout", 0.25),
      ...agent("debt-scout", null),
      [4, { jobId: "scout", step: "scout", event: "finished" }],
      [5, { detail: "job debt-second" }],
      [5, { jobId: "debt-second", step: "fix" }],
      [6, { jobId: "debt-second", step: "fix", event: "tirion", detail: "success", data: { exitCode: 0 } }],
      [6, { jobId: "debt-second", step: "fix", event: "finished", detail: "rejected: it adds NOSONAR" }],
      [7, { jobId: "debt-second", step: "skeptic", attempt: 2 }],
      [7, { jobId: "debt-second", step: "skeptic", attempt: 2, event: "reviewed", detail: "reject", data: { reason: "It changes the result." } }],
      [7, { jobId: "debt-second", step: "skeptic", attempt: 2, event: "finished", detail: "rejected: the Skeptic says no" }],
      [8, { jobId: "debt-a", step: "fix", event: "tirion", detail: "bad", data: { timedOut: true } }],
      [9, { jobId: "debt-a", step: "fix", event: "paused", detail: "usage limit", data: { until: "later" } }],
      [19, { jobId: "shift", event: "heartbeat" }],
      [21, { jobId: "debt-a", step: "fix", event: "resumed" }],
      [35, { event: "finished", detail: "job debt-second: parked" }],
      [55, { event: "restarted", detail: "the shift was started again", data: { goneMs: 20 * 60_000 } }],
      [56, { event: "failed", detail: "the debt scout: no network" }],
      [57, { event: "cap", detail: "the cap" }],
      [58, { event: "numbers", data: { at: "end", base: "base", openIssues: 11, vulnerablePackages: null } }],
    ],
  }, fakeGit(["commit-1"]));
  const report = await read();

  const glance = section(report, "At a glance");
  expect(glance).toContain(`Start: ${localTime(at(0).toISOString())}. End: ${localTime(at(60).toISOString())}`);
  expect(glance).toContain("It ran for 40 min.");
  expect(glance).toContain("6 jobs done: 3 waiting for you, 1 parked, 1 merged by the crew, 1 already decided by a person");
  expect(glance).toContain("about $0.25, plus 1 run with cost unknown (an estimate at list prices)");
  expect(glance).toContain("The spending cap was reached at");
  expect(section(report, "Needs you")).toContain("**Parked without a pull request**\n\n- Fix debt-parked (`debt-parked`): both tries failed");

  const order = section(report, "Merge in this order");
  expect(order).toMatch(/1\. .*`deps-bad`\): no conflict/);
  expect(lineWith(order, "debt-smell")).toContain("conflicts with the base branch");
  expect(lineWith(order, "debt-second")).toContain("no conflict");

  const mergedText = section(report, "Merged");
  expect(lineWith(mergedText, "debt-merged")).toContain("git revert abc");
  expect(lineWith(mergedText, "debt-closed")).toContain("closed by a person");

  const rejected = section(report, "Rejected");
  expect(rejected).toContain("try 1, by a rule in code: it adds NOSONAR");
  expect(rejected).toContain("try 2, by the Skeptic, an AI model: It changes the result.");
  expect(section(report, "Fixed on the second try")).toMatch(/first a\.test\.ts failed; .*a wrong import; result: every check passed/);

  const wrong = section(report, "Went wrong");
  for (const part of ["crash or stop: the shift was started again", "timeout", "pause of 12 min", "the debt scout: no network"]) {
    expect(wrong).toContain(part);
  }
  expect(wrong).not.toContain("nothing was logged for 20 min");

  const leftOut = section(report, "Left out");
  expect(leftOut).toMatch(/^- 2: left out by the debt scout, an AI model \(r1 in x\.ts, r2 in y\.ts\)/);
  expect(leftOut).toContain("- 1: held back by the foreman, an AI model");

  const numbers = section(report, "Numbers");
  expect(numbers).toContain("| Open SonarQube issues | 12 | 11 | 2 |");
  expect(numbers).toContain("| Vulnerable packages | 3 | not known | 1 |");
  expect(numbers).toContain("| debt-scout | 2 | 200 | 14 | $0.25, 1 with cost unknown |");
  expect(numbers).toContain("Average time per job, with its pauses: 5 min.");

  expect((await collectFacts(place)).open.map(({ job: { id } }) => id)[0]).toBe("deps-bad");
});

test("a job whose saved state cannot be read is named, and the rest of the report is there", async () => {
  const { read, place } = await setUp({ states: [ready(job("debt-a"), 1)], recheck: [openReport(ready(job("debt-a"), 1))] });
  await writeFile(path.join(place.stateFolder, "job-debt-b.json"), "{");
  const needs = section(await read(), "Needs you");
  expect(needs).toContain("**Ready to merge**");
  expect(needs).toMatch(/\*\*Held back, with a file that cannot be read\*\*\n\n- `debt-b`: its saved state cannot be read/);
});

test("finished work that is never done again is left out, as the latest plan says", async () => {
  const plan = (minute: number, titles: string[]): Line => [minute, {
    step: "queue", event: "finished", data: { neverAgain: titles.map((title) => ({ id: title, title, why: "a person closed its pull request, and a closed one stays closed" })) },
  }];
  const { read } = await setUp({ lines: [plan(1, ["Fix old"]), plan(2, ["Fix a", "Fix b"])] });
  expect(section(await read(), "Left out")).toBe("- 2: a person closed its pull request, and a closed one stays closed (Fix a, Fix b)");
});

test("a cap that was reached with an assumed amount says so", async () => {
  const capped = async (detail: string) => section(await (await setUp({ lines: [[1, { event: "cap", detail }]] })).read(), "At a glance");
  expect(await capped(whyCapped({ usd: 0.9, unknownRuns: 2 }, 0.4, 1)!)).toContain("A part of the amount was assumed");
  expect(await capped(whyCapped({ usd: 1, unknownRuns: 2 }, 0.4, 1)!)).not.toContain("assumed");
});

test("every item that needs a person is in the report, with the ones after the first 15 folded", async () => {
  const numbersFrom = (first: number, length: number) => Array.from({ length }, (_, index) => first + index);
  const good = numbersFrom(1, 18).map((number) => ready(job(`debt-good-${number}`), number));
  const risky = numbersFrom(19, 17).map((number) => ready(job(`debt-risky-${number}`, { risky: true }), number));
  const parked = numbersFrom(1, 16).map((number): JobState =>
    ({ ...initialState(job(`debt-parked-${number}`)), outcome: "parked", parkReason: `reason ${number}` }));
  const { read } = await setUp({ states: [...good, ...risky, ...parked], recheck: [...good, ...risky].map((state) => openReport(state)) });
  const report = await read();
  const needs = section(report, "Needs you");
  const order = section(report, "Merge in this order");

  for (const number of numbersFrom(1, 35)) {
    const link = `[pull request ${number}](https://github.com/owner/target/pull/${number}) Fix debt-`;
    expect(needs.split(link)).toHaveLength(2);
    expect(order.split(link)).toHaveLength(2);
  }
  for (const { job: { id }, parkReason } of parked) {
    expect(needs).toContain(`- Fix ${id} (\`${id}\`): ${parkReason}`);
  }
  expect(needs.match(/<summary>.*<\/summary>/g)).toEqual(["<summary>3 more</summary>", "<summary>2 more</summary>", "<summary>1 more</summary>"]);
  expect(needs.match(/^<\/details>$/gm)).toHaveLength(3);
  expect(order).toMatch(/\n15\. .*\n\n<details>\n<summary>20 more<\/summary>\n\n16\. /);
  expect(order).toMatch(/\n35\. .*\n\n<\/details>$/);
  expect([...order.matchAll(/^(\d+)\. /gm)].map(([, number]) => Number(number))).toEqual(numbersFrom(1, 35));
});

describe("rebuilt pull requests", () => {
  const news = (minute: number, data: RebuildNews): Line => [minute, { jobId: "rebuild", step: "rebuild", event: "rebuild", detail: "news", data: { ...data } }];

  test("get one line each with the latest news, and one that the crew closed was not decided by a person", async () => {
    const old = ready(job("debt-a", { issues: [{ line: 1, message: "x" }] }), 1);
    const fresh = ready(job("debt-a-r2", { issues: [{ line: 1, message: "x" }], replaces: { jobId: "debt-a", number: 1, url: "u", baseCommit: "b" } }), 2);
    const { read, place } = await setUp({
      states: [old, fresh, ready(job("debt-c"), 3), ready(job("debt-d"), 4), ready(job("debt-e"), 5), ready(job("debt-f"), 6)],
      recheck: [{ jobId: "debt-a", number: 1, url: null, state: "closed" }, openReport(fresh)],
      lines: [
        news(2, { outcome: "planned", number: 1, jobId: "debt-a", newJobId: "debt-a-r2" }),
        news(3, { outcome: "replaced", number: 1, jobId: "debt-a", newJobId: "debt-a-r2", newNumber: 2 }),
        news(4, { outcome: "kept", number: 3, jobId: "debt-c", newJobId: "debt-c-r2", why: "the gate failed" }),
        news(4, { outcome: "fixed", number: 4, jobId: "debt-d" }),
        news(4, { outcome: "left", number: 5, jobId: "debt-e", why: "a person pushed to it" }),
        news(4, { outcome: "planned", number: 6, jobId: "debt-f", newJobId: "debt-f-r2" }),
      ],
    });
    const report = await read();
    const lines = section(report, "Rebuilt pull requests").split("\n");
    expect(lines).toHaveLength(5);
    expect(lines[0]).toBe("- [pull request 1](https://github.com/owner/target/pull/1) Fix debt-a: **replaced** by [pull request 2](https://github.com/owner/target/pull/2) and closed");
    expect(lines[1]).toContain("**rebuilt** as job `debt-c-r2`, but this one stays open: the gate failed");
    expect(lines[2]).toContain("**already fixed**");
    expect(lines[3]).toContain("**not possible**: a person pushed to it");
    expect(lines[4]).toContain("has not finished");
    expect(report).not.toContain("by a person");
    expect((await collectFacts(place)).open.map(({ number }) => number)).not.toContain(1);
  });

  test("two open ones for the same work count once", async () => {
    const old = ready(job("debt-a", { issues: [{ line: 1, message: "x" }] }), 1);
    const fresh = ready(job("debt-a-r2", { issues: [{ line: 1, message: "x" }], replaces: { jobId: "debt-a", number: 1, url: "u", baseCommit: "b" } }), 2);
    const report = await (await setUp({ states: [old, fresh], recheck: [openReport(old), openReport(fresh)] })).read();
    expect(section(report, "Numbers")).toContain("| Open SonarQube issues | not known | not known | 1 |");
    expect(section(report, "Needs you")).toContain("pull request 2 does the same work again");
  });
});

describe("flaky tests", () => {
  const line = (minute: number, changes: Partial<StepLogEntry>): Line => [minute, { jobId: "flaky-tests", step: "flaky-tests", event: "flaky", ...changes }];
  const checked = (minute: number): Line => line(minute, { data: { commit: "0123456789abcdef", failed: [] } });

  test("names the flaky and the broken command with the end of one failure, and says that these are no jobs", async () => {
    const { read, place } = await setUp({ lines: [checked(1), checked(20), line(40, { event: "failed", detail: "a check gave no result: restarted" })] });
    const counts = [
      { commit: "0123456789abcdef", command: ["jest", "--shard=1/3"], passed: 3, failed: 1, failures: [{ time: "t", text: ["failed with exit code 1", ...Array.from({ length: 40 }, (_, index) => `row ${index}`), "```", "the end"].join("\n") }] },
      { commit: "0123456789abcdef", command: ["tsc"], passed: 0, failed: 2, failures: [] },
      { commit: "0123456789abcdef", command: ["lint"], passed: 2, failed: 0, failures: [] },
      { commit: "another", command: ["old"], passed: 1, failed: 1, failures: [] },
    ];
    await writeFile(path.join(place.stateFolder, "flaky-tests.json"), JSON.stringify({ version: 1, lastStartedAt: null, counts }));
    const text = section(await read(), "Flaky tests");
    expect(text).toContain("The same tests ran again 2 times on 1 unchanged base commit");
    expect(text).toContain("These are repeated runs and not jobs. 1 more check gave no result.");
    expect(text).toContain("jest --shard=1/3 is **flaky**: on base commit 0123456789 it passed 3 times and failed 1 time");
    expect(text).toContain("tsc is **broken**, because it never passed");
    expect(text).toContain("````text\nfailed with exit code 1\n[...]");
    expect(text).toContain("the end\n````");
    expect(text).not.toContain("row 20\n");
    expect(text).not.toMatch(/lint|old/);
  });

  test("without a failure there is one line, and without a check the reason in plain words", async () => {
    const clean = section(await (await setUp({ lines: [checked(1)] })).read(), "Flaky tests");
    expect(clean).toMatch(/^The same tests ran again 1 time [^\n]* Every test command passed each time\.$/);
    const none = section(await (await setUp({ lines: [line(0, {}), line(1, { data: { why: "too little time was left" } })] })).read(), "Flaky tests");
    expect(none).toBe("No flaky test check ran to its end: too little time was left.");
  });
});

test("a ready pull request comes before one to look at first, so that only the other one conflicts", async () => {
  const major = ready(job("deps-major", { package: update("x", { level: "major", vulnerability: { severity: "critical", advisories: [] } }) }), 1);
  const smell = ready(job("debt-smell"), 2);
  // Each merges into the base alone, but not after the other one.
  const git: Git = async (args) => {
    if (args[0] === "merge-tree" && args.at(-2) !== "base") {
      throw new Error("git merge-tree failed", { cause: { code: 1 } });
    }
    return args[0] === "merge-tree" ? "tree\n" : "tip\n";
  };
  const { read } = await setUp({
    states: [major, smell], recheck: [openReport(major), openReport(smell)], lines: [[0, { event: "numbers", data: { at: "start", base: "base" } }]],
  }, git);
  const report = await read();
  expect(section(report, "Needs you")).toMatch(/\*\*Ready to merge\*\*[^]*`debt-smell`[^]*\*\*Look first\*\*[^]*`deps-major`/);
  const order = section(report, "Merge in this order");
  expect(order).toMatch(/^1\. .*`debt-smell`\): no conflict$/m);
  expect(order).toMatch(/^2\. .*`deps-major`\): conflicts with the ones before it$/m);
});

test("the table shows a cost of less than half a cent as under $0.01, and only no cost as $0.00", async () => {
  const lines = [["scout-small", 0.004], ["scout-free", 0]].flatMap(([agent, estimatedUsd]): Line[] => [
    [1, { jobId: "scout", step: "scout", event: "asked", data: { agent } }],
    [1, { jobId: "scout", step: "scout", event: "agent", data: { agent, estimatedUsd, usage: { inputTokens: 1, outputTokens: 1 } } }],
  ]);
  const report = await (await setUp({ lines })).read();
  expect(section(report, "Numbers")).toContain("| scout-small | 1 | 1 | 1 | under $0.01 |");
  expect(section(report, "Numbers")).toContain("| scout-free | 1 | 1 | 1 | $0.00 |");
  expect(section(report, "At a glance")).toContain("The models cost under $0.01 (an estimate at list prices).");
});

test("a gap of more than 15 minutes between two lines is told, and a shorter one is not", async () => {
  const { read } = await setUp({ lines: [[0, {}], [15, {}], [31, {}]] });
  const wrong = section(await read(), "Went wrong");
  expect(wrong).toContain("nothing was logged for 16 min");
  expect(wrong).not.toContain("nothing was logged for 15 min");
});

test("a night with nothing to do says so", async () => {
  const report = await (await setUp({ lines: [[0, {}], [10, { event: "heartbeat" }]] })).read();
  expect(section(report, "At a glance")).toContain("0 jobs done");
  expect(section(report, "Needs you")).toBe("Nothing needs you.");
  expect(section(report, "Went wrong")).toBe("Nothing went wrong.");
  expect(section(report, "Left out")).toBe("Nothing was left out.");
  expect(section(report, "Numbers")).toContain("No model was asked.");
  expect(section(report, "Numbers")).toContain("| Open SonarQube issues | not known | not known | 0 |");
  expect(report).not.toContain("## Merge");
});

test("a night in which everything failed names each failure and why it stopped", async () => {
  const { read } = await setUp({
    isFinished: false,
    lines: [
      [0, { event: "failed", detail: "the debt scout: SonarQube does not answer" }],
      [1, { event: "failed", detail: "the dependency scout: npm gave no answer" }],
      [2, { event: "failed", detail: "job debt-a: no network" }],
      [3, { event: "failed", detail: "the shift stopped: Tirion is not signed in" }],
    ],
  });
  const report = await read();
  expect(section(report, "At a glance")).toContain("stopped early at");
  expect(section(report, "At a glance")).toContain("Tirion is not signed in");
  for (const part of ["the debt scout: SonarQube", "the dependency scout: npm", "job debt-a: no network", "the shift stopped"]) {
    expect(section(report, "Went wrong")).toContain(part);
  }
});

test("the report of a crashed shift needs only the files, also with a last line cut in half", async () => {
  const { read, folder } = await setUp({ isFinished: false, running: job("debt-a"), lines: [[0, {}], [5, { detail: "job debt-a" }]] });
  await appendFile(path.join(folder, "steps.jsonl"), '{"time":"2026-12-21T18:0');
  const report = await read();
  expect(section(report, "At a glance")).toContain(`the last line in its log is from ${localTime(at(5).toISOString())}`);
  expect(section(report, "Went wrong")).toContain("job debt-a is unfinished; it continues in the next shift");
  expect(await read()).toBe(report);
});

describe("the reporter", () => {
  async function askWith(ask: () => Promise<string>, whyNot?: string) {
    const night = await setUp({ states: [ready(job("debt-a"), 17)] });
    const asked = vi.fn(ask);
    await askReporter({ ...night.place, log: night.log, ask: asked, whyNot });
    return { asked, report: await night.read() };
  }

  test("writes the paragraph at the top, marked as an AI model's", async () => {
    const { report, asked } = await askWith(async () => "Pull request 17 of debt-a\nneeds you.");
    expect(report).toContain("> Pull request 17 of debt-a needs you.\n>\n> *Written by the reporter, an AI model.");
    expect(report.indexOf("Pull request 17 of")).toBeLessThan(report.indexOf("## At a glance"));
    expect(asked).toHaveBeenCalledTimes(1);
  });

  test.each<[string, () => Promise<string>, string]>([
    ["that invents a number is dropped", async () => "It made 999 fixes.", "999"],
    ["that fails is named", async () => Promise.reject(new Error("Claude Code broke")), "it failed: Claude Code broke"],
    ["at a usage limit is named", async () => Promise.reject(new ShiftOver("over")), "had reached a limit"],
  ])("a reporter %s, and the report stays whole", async (_name, ask, reason) => {
    const { report, asked } = await askWith(ask);
    expect(report).toContain("There is no paragraph by the reporter");
    expect(report.split("## At a glance")[0]).toContain(reason);
    expect(report).toContain("## Numbers");
    expect(asked).toHaveBeenCalledTimes(1);
  });

  test("is not asked at the spending cap", async () => {
    const { report, asked } = await askWith(async () => "Fine.", "the cap is reached");
    expect(asked).not.toHaveBeenCalled();
    expect(report).toContain("the cap is reached");
  });

  test.each([
    ["Three jobs ended.", true],
    ["3 jobs ended, see debt-a.", true],
    ["Seven jobs ended.", false],
    ["Dozens of jobs ended.", false],
    ["See debt-b.", false],
    ["See https://evil.example now.", false],
    ["", false],
    ["word ".repeat(200), false],
  ])("the paragraph %j is kept: %s", (answer, isKept) => {
    expect("text" in checkParagraph(answer, JSON.stringify({ jobsDone: 3, id: "debt-a" }))).toBe(isKept);
  });
});
