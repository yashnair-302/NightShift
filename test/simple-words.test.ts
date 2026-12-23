/* Every reason in simple words, and nothing technical on a page. Without git. */
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { findForbiddenChange, type ChangedFile } from "../src/change-policy.ts";
import { createContainerFolders } from "../src/container-folder.ts";
import { createTestRunner } from "../src/container-tests.ts";
import type { ChangeReader } from "../src/diff.ts";
import { findFacts } from "../src/facts.ts";
import { createGateCheck } from "../src/gate.ts";
import { initialState, PERSON_DECIDES, type Job, type JobState } from "../src/job.ts";
import { createLockfileMaker } from "../src/lockfile.ts";
import { writeDashboard, writeReport } from "../src/night-report.ts";
import { classify, parseReport, type TirionRun } from "../src/outcome.ts";
import { READY } from "../src/pull-requests.ts";
import type { ReportFacts } from "../src/report-facts.ts";
import { writeIssue } from "../src/report-issue.ts";
import { reporterData, REPORTER_INSTRUCTIONS } from "../src/reporter.ts";
import { describeReview } from "../src/review.ts";
import { describeCheck } from "../src/sentences.ts";
import { writeShiftPage } from "../src/shift-page.ts";
import { isTechnical, nameJob, nameWork, readSimple, shownName, simplify, type Place } from "../src/simple-words.ts";
import { createSkeptic } from "../src/skeptic.ts";
import type { SonarClient } from "../src/sonar.ts";
import { whyCapped } from "../src/spending.ts";
import { createTestRecords } from "../src/test-record.ts";
import { fakeContainer, gitWithLockfile, TIMED_OUT } from "./fake-container.ts";
import { fastClock } from "./fake-sonar.ts";
import { temporaryDirectory } from "./helpers.ts";
import { at, job, openReport, ready, setUp, update, type Line, type Night } from "./night.ts";
import { expectSimple, visibleText } from "./page-words.ts";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const NOW = at(0);
const UPDATE = job("deps-ts-jest", { package: update("ts-jest") });

const clash = (found: string, needed: string): string => [
  "npm error code ERESOLVE", "npm error ERESOLVE unable to resolve dependency tree", "npm error", "npm error While resolving: app@1.0.0",
  `npm error Found: ${found}`, "npm error node_modules/typescript", 'npm error   dev typescript@"^4.9.5" from the root project', "npm error",
  "npm error Could not resolve dependency:", `npm error peer ${needed} from ts-jest@29.4.0`, "npm error node_modules/ts-jest",
].join("\n");

/** The reason that the lockfile maker gives when npm ends like this. */
async function npmReason(run: { exitCode: number; stderr?: string; timedOut?: boolean }, lockfile = "lock"): Promise<string> {
  const root = await temporaryDirectory();
  await writeFile(path.join(root, "package.json"), "{}");
  const { container } = fakeContainer({ npm: [run], cat: [{ stdout: lockfile }] });
  const maker = createLockfileMaker({
    folders: createContainerFolders(container, path.join(root, "archives")), git: gitWithLockfile('{"lockfileVersion":3}'), targetRepo: root, installTimeLimitSeconds: 1,
  });
  const made = await maker.make({ job: UPDATE, worktreePath: root, resetTo: COMMIT });
  return made.made ? "it was made" : made.reason;
}

/** The reason that the test runner gives when the test command ends like this, each time that it runs. */
async function testReason(runs: Parameters<typeof fakeContainer>[0]): Promise<string> {
  const root = await temporaryDirectory();
  const { container } = fakeContainer(runs);
  const runner = createTestRunner({
    container, git: gitWithLockfile("lock"), targetRepo: root, projectFolder: "/project", commands: [["jest"]], timeLimitSeconds: 1, installTimeLimitSeconds: 1,
    temporaryFolder: path.join(root, "archives"), changes: { files: async () => [] } as unknown as ChangeReader,
    records: createTestRecords(path.join(root, "tests")), log: { write: async () => {} },
  });
  const verdict = await runner.run({ job: UPDATE, worktreePath: "", baseCommit: "a", commit: COMMIT, checks: {} }, 1);
  return verdict.passed ? "it passed" : verdict.reason;
}

const run = (changes: Partial<TirionRun>): TirionRun => ({ exitCode: 1, stdout: "", stderr: "", timedOut: false, durationMs: 1, ...changes });
function aiReason(changes: Partial<TirionRun>): string {
  const one = run(changes);
  const outcome = classify(one, parseReport(one.stdout), NOW);
  return "reason" in outcome ? outcome.reason : "it went well";
}

async function gateReason(status: "ERROR" | "NONE"): Promise<string> {
  const sonar = {
    pullRequests: async () => [{ number: "1", commit: COMMIT, date: "d" }], gate: async () => ({ status, conditions: [{ metric: "coverage", actual: "1", threshold: "2", failed: true }] }),
    openIssues: async () => [{ key: "k", rule: "typescript:S1", type: "BUG", message: "Raw message", file: "a.ts", line: 1 }],
  } as unknown as SonarClient;
  const result = await createGateCheck({ sonar, timeLimitSeconds: 1, clock: fastClock() })(1, COMMIT);
  return result.passed ? "it passed" : result.reason;
}

const texts = (before: string | undefined, after: string | undefined) => async (_path: string, side: "old" | "new") => (side === "old" ? before : after);
async function policyReason(file: Partial<ChangedFile>, before = "", after = "", theJob?: Job): Promise<string> {
  return (await findForbiddenChange([{ path: "a.ts", mode: "100644", ...file }], async () => "", { readFile: texts(before, after), ...(theJob === undefined ? {} : { job: theJob }) })) ?? "it is allowed";
}

const NOT_FITTING = "This update does not fit together with the versions of other packages that your project uses, so it could not be installed.";
const WEAKER = "The change would have weakened the project's tests, so it was refused.";
const TOO_NEW = "This version is too new, or its age is not known. NightShift waits until a version is 7 days old, unless it fixes a known security hole.";
const LONG = "That does not say whether the change is right or wrong.";

describe("each reason has its sentence", () => {
  const needsNewer = (versions: string): string => `This update needs newer versions of other packages than your project uses, so it could not be installed. ${versions}`;

  test.each<[string, Place, () => string | Promise<string>, string]>([
    ["npm, with versions that can be read", "change", () => npmReason({ exitCode: 1, stderr: clash("typescript@4.9.5", 'typescript@">=5"') }), needsNewer("It needs typescript 5 or newer, and your project uses an older one.")],
    ["npm, with a caret", "change", () => npmReason({ exitCode: 1, stderr: clash("typescript@4.9.5", 'typescript@"^5.2.0"') }), needsNewer("It needs typescript 5.2.0 or a later version 5, and your project uses an older one.")],
    ["npm, where an older version is needed", "change", () => npmReason({ exitCode: 1, stderr: clash("typescript@6.0.0", 'typescript@">=5"') }), NOT_FITTING],
    ["npm, with a range that is not simple", "change", () => npmReason({ exitCode: 1, stderr: clash("typescript@4.9.5", 'typescript@">=5 <6"') }), NOT_FITTING],
    ["npm, with a hostile name", "change", () => npmReason({ exitCode: 1, stderr: clash("<b>@4.9.5", '<b>@">=5"') }), NOT_FITTING],
    ["npm, about the updated package itself", "change", () => npmReason({ exitCode: 1, stderr: clash("ts-jest@1.0.0", 'ts-jest@">=5"') }), NOT_FITTING],
    ["npm, for another cause", "change", () => npmReason({ exitCode: 1, stderr: "npm error code E500" }), "The new package versions could not be prepared. The exact cause is not clear from here."],
    ["npm, without a connection", "change", () => npmReason({ exitCode: 1, stderr: "npm error code ENOTFOUND" }), "The packages could not be fetched, because the internet or the package service could not be reached."],
    ["npm, too slow", "change", () => npmReason({ exitCode: -1, timedOut: true }), "Getting the packages took too long, so it was stopped."],
    ["npm, that changed nothing", "change", () => npmReason({ exitCode: 0 }, '{"lockfileVersion":3}'), "The update changed nothing, so there was nothing to use."],
    ["npm, that left nothing", "change", () => npmReason({ exitCode: 0 }, "broken"), "The new package versions could not be prepared. The exact cause is not clear from here."],
    ["a refused tool", "change", () => aiReason({ stdout: JSON.stringify({ exit_classification: "permission_fail", error: "shell" }) }), "The AI asked for something that it may not do, so it was stopped."],
    ["the AI's time limit", "change", () => aiReason({ timedOut: true }), "The AI ran out of time, so there is no finished result."],
    ["the AI's own time limit", "change", () => aiReason({ exitCode: 143 }), "The AI ran out of time, so there is no finished result."],
    ["another end of the AI", "change", () => aiReason({ stderr: "strange" }), "The AI stopped without a usable result. The cause is not clear."],
    ["a missing sign-in", "shift", () => aiReason({ exitCode: 2, stderr: "Claude Code is not signed in" }), "The AI could not be used, because its sign-in or its setup needs you."],
    ["a usage limit", "pause", () => aiReason({ exitCode: 75, stderr: "Claude usage limit reached. Resets in 2h" }), "The AI's usage limit was reached."],
    ["a usage limit elsewhere", "job", () => aiReason({ exitCode: 75, stderr: "Claude usage limit reached." }), "The AI's usage limit was reached."],
    ["failed tests", "tests", () => testReason({ jest: [{ exitCode: 1, stderr: "ERESOLVE a.ts" }] }), "Some of the project's own tests failed with this change, so it was not used."],
    ["slow tests", "tests", () => testReason({ jest: [TIMED_OUT, TIMED_OUT] }), `The tests took too long, more than once. ${LONG}`],
    ["packages that cannot be installed", "tests", async () => `the packages could not be installed in 3 tries, so the tests never ran`, "The project's packages could not be installed, so the tests never ran. That says nothing about the change."],
    ["a forbidden file", "change", () => policyReason({ path: ".github/a.yml" }), "The AI changed a file that it may not touch, so the change was refused."],
    ["a link", "change", () => policyReason({ mode: "120000" }), "The change added something that is not an ordinary file, so it was refused."],
    ["a hidden problem", "change", () => policyReason({}, "", "// NOSONAR"), "The change would have hidden a problem instead of solving it, so it was refused."],
    ["fewer tests", "change", () => policyReason({ path: "a.test.ts" }, "test('a')", ""), WEAKER],
    ["disabled tests", "change", () => policyReason({ path: "a.test.ts" }, "test('a')", "test.skip('a')"), WEAKER],
    ["a deleted test", "change", () => policyReason({ path: "a.test.ts", mode: "000000" }, "test('a')"), WEAKER],
    ["a package file of another job", "change", () => policyReason({ path: "package.json" }, "{}", "{}"), "The change touched more package settings than it may, so it was refused."],
    ["more than the update", "change", () => policyReason({ path: "package.json" }, "{}", '{"x":1}', UPDATE), "The change touched more package settings than it may, so it was refused."],
    ["the failed gate", "checks", () => gateReason("ERROR"), "SonarQube's quality check did not accept the change."],
    ["the silent gate", "checks", () => gateReason("NONE"), "SonarQube's quality check gave no answer in time, so nobody knows its result."],
    ["a rejection", "pull request", () => `the Skeptic, an AI model, ${describeReview({ attempt: 1, commit: "c", verdict: "reject", reason: "ready, waiting for a person to merge", advice: "", facts: [] })}`, "The AI reviewer found a problem in the change and refused it."],
    ["a question", "pull request", () => `the Skeptic, an AI model, ${describeReview({ attempt: 1, commit: "c", verdict: "person", reason: "x", advice: "", facts: [] })}`, "The AI reviewer is not sure and asks you to look at the change."],
    ["a needed person", "job", () => `${PERSON_DECIDES}drop Node 18?`, "An AI helper says that this needs a decision from you, so no second try was made. Its reason is in report.md."],
    ["the cap", "shift", () => whyCapped({ usd: 2, unknownRuns: 0 }, 0, 1)!, "The spending limit was reached, so no new work started."],
    ["the end time", "shift", () => "looking for work: the shift ended during a pause that lasts until 2026-12-22T06:00:00.000Z", "The planned end of the night came before this was finished."],
    ["no connection", "job", () => "Gave up after 5 tries: git fetch failed: fatal: Could not resolve host: github.com", "The internet or an online service could not be reached."],
    ["a container that is away", "pause", () => "it waits for Docker or the container: Docker does not answer.", "The separate place where the tests run was not available."],
    ["a ready pull request", "job", () => READY, "It is ready and waits for you to merge it."],
    ["a conflict", "pull request", () => "it has a conflict with the base branch", "The project has changed in the same place since, so this cannot be merged as it is."],
    ["a closed one", "job", () => "a person closed the pull request", "A person closed this pull request, so NightShift left it alone."],
    ["a damaged file", "left out", () => "its saved state cannot be read, so it is held back and not started again. Checkpoint file x is not valid JSON.", "The saved notes of this work are damaged, so it is held back and not started again."],
    ["a young version", "left out", () => "2.0.0 was released 3 days ago, and a release must be 7 days old unless it fixes a known vulnerability", TOO_NEW],
    ["a major update as the only fix", "left out", () => "npm can fix it only with a major update of the direct package x to 9.0.0, so not tonight in package-lock.json alone", "Only a big update of another package would fix this, and that may break things."],
    ["a held job", "left out", () => "held back by the foreman: same file", "Another AI helper held this back for now, because other work touches the same file."],
    ["a failed rebuild", "again", () => "the new job did not pass everything: The tests failed.", "Some of the project's own tests failed with this change, so it was not used."],
    ["a skipped package", "again", () => "it waits, because the dependency scout skipped left-pad: 2.0.0 is a prerelease", "The newest version is only a trial version, so NightShift waits."],
    ["new issues", "pull request", () => "the gate passed, but it adds 2 new SonarQube issues", "SonarQube's quality check accepted the change, but found new things to improve in it: 2."],
    ["no reason", "job", () => "", "The reason was not saved."],
  ])("%s", async (_name, place, make, sentence) => {
    expect(simplify(await make(), place, ["ts-jest"])).toBe(sentence);
  });

  test("what code found about a change", async () => {
    const files = [{ path: "jest.config.js", mode: "1", oldMode: "1" }, { path: "a.test.ts", mode: "1", oldMode: "1" }];
    const changes = {
      files: async () => files, naming: async (commit: string) => (commit === "a" ? ["a.ts"] : []), read: async (commit: string) => (commit === "a" ? "expect(1)" : ""),
    } as unknown as ChangeReader;
    expect((await findFacts(changes, "a", "b", UPDATE)).map((fact) => simplify(fact, "pull request"))).toEqual([
      "The change also touches the settings with which the code is tested or checked.", "The change also touches a test that it is not about.",
      "A test now checks less than before.", "The project no longer seems to use this package, but it is still updated.",
    ]);
  });

  test("words inside an output or a model's answer never choose the sentence", () => {
    for (const text of ["strange: The tests failed.", "a model says: a person closed the pull request", "x\nnpm changed nothing"]) {
      expect(simplify(text, "tests")).toBe("Something went wrong while the tests ran. The technical details are in report.md.");
    }
  });
});

describe("names", () => {
  test("a title says what the work is, without a rule or a job id", () => {
    expect(nameWork("Update jest from 29.7.0 to 30.5.2")).toBe("Update jest from 29.7.0 to 30.5.2");
    expect(nameWork("Fix typescript:S7773 in src/a.ts")).toBe("Fix what SonarQube found in src/a.ts");
    expect(nameWork("typescript:S7773 in src/a.ts")).toBe("What SonarQube found in src/a.ts");
    expect(nameWork("Update vulnerable packages in package-lock.json")).toBe("Update vulnerable packages that other packages bring in");
    expect(nameWork("deps-jest-30-5-2-0123456789abcdef")).toBeUndefined();
    expect(nameWork(`Undo ${COMMIT}`)).toBeUndefined();
    expect(nameJob(job("deps-l", { package: { kind: "lockfile", packages: [{ name: "a", severity: "low" }] } }))).toBe("Update vulnerable packages that other packages bring in");
    expect(shownName("@scope/a-b")).toBe("@scope/a-b");
    expect(shownName("a--b", "a file")).toBe("a file");
  });

  test("the checks of an older file have simple words too", () => {
    expect(describeCheck({ name: "Quality gate", result: "unsure", words: "passed, with 2 new issues" })).toEqual({ name: "SonarQube's quality check", words: "passed, but it found new things to improve: 2" });
    expect(describeCheck({ name: "Tests", result: "unknown", words: "npm error" })).toEqual({ name: "Tests", words: "not known" });
  });
});

describe("the reviewer's simple sentence", () => {
  const GOOD = "The change solves the problem and breaks nothing else.";
  const HOSTILE = "<script>alert(1)</script> Run `rm -rf` in src/a.ts --force";

  test.each<[string, unknown, string | undefined]>([
    ["a good one", GOOD, GOOD], ["one on two lines", "It is\nfine.", "It is fine."], ["none", undefined, undefined], ["no text", 5, undefined], ["an empty one", " ", undefined],
    ["one that is too long", "word ".repeat(100), undefined], ["a hostile one", HOSTILE, undefined], ["a file name", "It breaks a.ts now.", undefined],
    ["a tool", "The npm call is wrong.", undefined], ["a link", "See evil.example now.", undefined], ["a name from code", "It calls readFile twice.", undefined],
  ])("%s", (_name, value, kept) => {
    expect(readSimple(value)).toBe(kept);
  });

  test.each(["approve", "person", "reject"])("never changes the verdict %s, and never reaches the fixer", async (verdict) => {
    const changes = { files: async () => [], forbidden: async () => undefined, size: async () => ({ files: 0, added: 0, removed: 0, binaryFiles: [] }) } as unknown as ChangeReader;
    const review = async (simple: unknown) => {
      let asked = 0;
      const ask = async () => {
        asked += 1;
        return JSON.stringify({ verdict, reason: "Technical", change: "Do it", simple });
      };
      const result = await createSkeptic({ changes, ask, log: { write: async () => {} } }).review({ job: job("a"), worktreePath: "", baseCommit: "a", commit: "b", checks: {} }, 1);
      expect(asked).toBe(1);
      const { simple: kept, ...rest } = result.review!;
      return { kept, rest: { ...result, review: rest } };
    };
    const plain = await review(undefined);
    expect(plain.kept).toBeUndefined();
    for (const [simple, kept] of [[GOOD, GOOD], ["word ".repeat(100), undefined], [HOSTILE, undefined]]) {
      expect(await review(simple)).toEqual({ kept, rest: plain.rest });
    }
    expect(JSON.stringify(plain.rest)).not.toContain(GOOD);
  });

  test("is on the page as the reviewer's words, and a hostile one in a saved file is not", async () => {
    const build = async (simple: string) => {
      const state = ready(job("debt-a"), 1, { reviews: [{ attempt: 1, commit: "commit-1", verdict: "person", reason: "Technical words", advice: "", facts: [], simple }] });
      const { place, folder } = await setUp({ states: [state], recheck: [openReport(state)] });
      await writeReport(place);
      return readFile(path.join(folder, "report.html"), "utf8");
    };
    expect(await build(GOOD)).toContain(`In the words of the AI reviewer: &quot;${GOOD}&quot;`);
    const page = await build(HOSTILE);
    expect(page).toContain("The AI reviewer is not sure and asks you to look at the change.");
    expectSimple(page, ["alert", "rm -rf", "Technical words", "In the words of the AI reviewer"]);
  });
});

describe("a reason that nobody knows", () => {
  const POISON = `Zebra exit code 1 npm error code ERESOLVE at stack (node_modules/x.js:1) \`jest --ci\` ${COMMIT} debt-typescript-s1-0123456789abcdef {"a":1}`;
  const TECHNICAL = ["Zebra", "0123456789", "{"];
  const poisoned = (id: string, changes: Partial<Job> = {}): Job => job(id, { title: POISON, ...changes });
  const opinion = (commit: string) => [{ attempt: 1, commit, verdict: "reject" as const, reason: POISON, advice: POISON, facts: [POISON], simple: POISON }];
  const open = ready(poisoned("debt-open", { file: POISON, rule: POISON, issues: [{ line: 1, message: POISON }] }), 1, {
    reviews: opinion("commit-1"), firstFailure: { reason: POISON, commit: COMMIT, brief: { cause: POISON, advice: POISON, needsPerson: false }, secondTry: POISON },
  });
  const pack = ready(poisoned("deps-pack", { package: update(POISON, { from: POISON, to: POISON }) }), 2, { parkReason: POISON });
  const parked: JobState = { ...initialState(poisoned("debt-parked")), outcome: "parked", parkReason: POISON };
  const line = (minute: number, jobId: string, step: "fix" | "tests" | "skeptic" | "push" | "babysit", event: "finished" | "failed" | "timeout" | "paused" | "reviewed", data = {}): Line =>
    [minute, { jobId, step, event, detail: event === "reviewed" ? "reject" : event === "finished" ? `rejected: ${POISON}` : POISON, data }];
  const rebuild = (minute: number, outcome: string, because?: string): Line =>
    [minute, { jobId: "rebuild", step: "rebuild", event: "rebuild", data: { outcome, number: 10 + minute, jobId: "debt-gone", newJobId: "debt-new-r2", newNumber: 9, why: POISON, because } }];
  const night: Night = {
    states: [open, pack, parked], recheck: [openReport(open, { gate: "failed", gateReason: POISON }), { jobId: "deps-pack", number: 2, url: null, state: "unreadable", problem: POISON }],
    held: [{ job: poisoned("debt-held"), reason: POISON }], skipped: [{ id: "debt-x", file: POISON, rule: POISON, reason: POISON }], isFinished: false,
    lines: [
      [0, { detail: "job debt-parked" }], line(1, "debt-parked", "fix", "finished"), line(1, "debt-parked", "tests", "finished"), line(1, "debt-parked", "tests", "timeout"),
      line(2, "debt-parked", "skeptic", "reviewed", { reason: POISON, simple: POISON }), line(2, "debt-parked", "skeptic", "finished"), line(2, "debt-parked", "push", "finished"),
      line(3, "debt-parked", "babysit", "finished"), line(3, "debt-parked", "babysit", "failed"), line(3, "debt-parked", "fix", "paused"),
      [4, { event: "finished", detail: `job debt-parked: ${POISON}` }], [5, { detail: "job debt-lost" }], [6, { event: "failed", detail: `job debt-lost: ${POISON}` }],
      [6, { jobId: "scout", step: "scout", event: "finished" }], [6, { jobId: "scout", step: "scout", event: "failed", detail: POISON }],
      [7, { step: "queue", event: "finished", data: { neverAgain: [{ id: "debt-n", title: POISON, why: POISON }] } }],
      ...["planned", "replaced", "kept", "left"].flatMap((outcome, index): Line[] => [rebuild(10 + index, outcome), rebuild(20 + index, outcome, "newer version")]),
      ...["split", "kept"].map((outcome, index): Line =>
        [30, { jobId: "rebuild", step: "rebuild", event: "split", data: { outcome, jobId: `deps-g${index}`, title: POISON, packages: [{ name: POISON, from: POISON, to: POISON }], why: POISON } }]),
      [31, { jobId: "flaky-tests", step: "flaky-tests", event: "flaky", data: { commit: COMMIT } }],
      ...["the debt scout", "the pull request recheck", "the report", "other"].map((what): Line => [32, { event: "failed", detail: `${what}: ${POISON}` }]),
      [33, { event: "unfinished", detail: POISON }], [33, { jobId: "worktrees", step: "worktrees", event: "failed", detail: POISON }],
      [33, { jobId: "debt-parked", step: "fix", event: "tirion", detail: POISON }], [34, { event: "restarted", detail: POISON }], [36, { event: "failed", detail: `the shift stopped: ${POISON}` }],
    ],
  };

  async function build() {
    const { place, folder } = await setUp(night);
    await writeFile(path.join(place.stateFolder, "job-debt-damaged.json"), POISON);
    const counts = [[1, 1], [0, 2]].map(([passed, failed]) => ({ commit: COMMIT, command: [POISON, String(passed)], passed, failed, failures: [{ time: "t", text: POISON }] }));
    await writeFile(path.join(place.stateFolder, "flaky-tests.json"), JSON.stringify({ version: 1, lastStartedAt: null, counts }));
    await writeFile(path.join(folder, "reporter.json"), JSON.stringify({ text: POISON }));
    const { facts, file, problems } = await writeReport(place);
    expect(problems).toEqual([]);
    return { place, folder, facts, markdown: await readFile(file, "utf8"), page: await readFile(path.join(folder, "report.html"), "utf8") };
  }

  test("is on no page and in no issue, wherever it was, and report.md keeps it", async () => {
    const { place, facts, page, markdown } = await build();
    expectSimple(page, TECHNICAL);
    expectSimple(await readFile(path.join(place.runsFolder, "index.html"), "utf8"), TECHNICAL);
    const issue = writeIssue(facts).split("\n").slice(1).join("\n").replaceAll(/[<>]/g, "");
    expectSimple(issue, ["Zebra", "0123456789"]);
    expect(reporterData(facts)).not.toMatch(/Zebra|debt-|deps-/);
    expect(markdown.split("Zebra").length).toBeGreaterThan(15);
    for (const words of [
      "Something went wrong while the tests ran. The technical details are in report.md.", "Something went wrong while the change was made.", "Something about this pull request needs a look.",
      "Something went wrong while NightShift looked for work.", "The technical details are in report.md in the same folder.", "is unreliable : on the same version of the project it passed 1 time",
    ]) {
      expect(visibleText(page)).toContain(words);
    }
  });

  test("is also not on the page of an old folder, with and without its saved facts", async () => {
    const { place, folder, facts } = await build();
    // As an earlier version saved them.
    const old = JSON.parse(JSON.stringify(facts, (key, value: unknown) => (["simple", "titles"].includes(key) ? undefined : value))) as ReportFacts;
    expectSimple(writeShiftPage(old, { why: POISON }), TECHNICAL);
    await rm(place.stateFolder, { recursive: true });
    await rm(path.join(folder, "facts.json"));
    expect((await writeDashboard(place)).problems).toEqual([]);
    expectSimple(await readFile(path.join(folder, "report.html"), "utf8"), TECHNICAL);
  });

  test("a check that gave no result, for a reason that nobody knows", async () => {
    const { place, folder } = await setUp({ lines: [[1, { jobId: "flaky-tests", step: "flaky-tests", event: "failed", detail: `a check gave no result: ${POISON}` }]] });
    await writeReport(place);
    const page = await readFile(path.join(folder, "report.html"), "utf8");
    expectSimple(page, TECHNICAL);
    expect(page).toContain("No repeated test run gave a result. Something kept the repeated test runs from giving a result.");
  });
});

test("work that was left out is named in words, and only counted if it has no name", async () => {
  const { place, folder } = await setUp({
    held: [{ job: job("deps-jest-1", { package: update("jest", { from: "29.7.0", to: "30.5.2" }) }), reason: "held back by the foreman: same file" }, { job: job("debt-b"), reason: "held back by the foreman: same file" }],
  });
  const { facts } = await writeReport(place);
  const page = visibleText(await readFile(path.join(folder, "report.html"), "utf8"));
  expect(page).toContain("2: Another AI helper held this back for now");
  expect(page).toContain("Update jest from 29.7.0 to 30.5.2");
  expect(facts.leftOut![0]!.names).toEqual(["deps-jest-1", "debt-b"]);
});

test("a paragraph with technical words stays off the page, and the reporter is told to use simple ones", () => {
  for (const text of ["npm error code ERESOLVE", "It failed in src/a.ts.", "See `npm ci`.", "The readFile call broke.", "Job debt-a failed."]) {
    expect(isTechnical(text)).toBe(true);
  }
  expect(isTechnical("2 changes are ready on GitHub: jest 30.5.2 and @types/node, which SonarQube accepted.")).toBe(false);
  expect(REPORTER_INSTRUCTIONS).toContain("never programmed");
});
