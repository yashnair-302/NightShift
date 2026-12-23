import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import type { Git } from "../src/git.ts";
import { escapeHtml, link } from "../src/html.ts";
import { initialState, PERSON_DECIDES, type JobState } from "../src/job.ts";
import { writeDashboard, writeReport } from "../src/night-report.ts";
import { writeIssue } from "../src/report-issue.ts";
import { headline, stepsToTake } from "../src/sentences.ts";
import { readLog } from "../src/step-log.ts";
import { wentWrong } from "../src/went-wrong.ts";
import { temporaryDirectory } from "./helpers.ts";
import { at, fakeGit, job, openReport, ready, reportSettings, setUp, update, type Line, type Night } from "./night.ts";
import { expectSimple } from "./page-words.ts";

const NOT_REAL = "not-a-real-value";
const BASE_LINE: Line = [0, { event: "numbers", data: { at: "start", base: "base", openIssues: 12, vulnerablePackages: 3 } }];
const numbersFrom = (first: number, length: number): number[] => Array.from({ length }, (_, index) => first + index);
const hex = (number: number): string => number.toString(16).padStart(40, "0");

/** Every page of these tests must hold simple words only. */
async function readSimplePage(file: string): Promise<string> {
  const page = await readFile(file, "utf8");
  expectSimple(page);
  return page;
}

/** Builds the pages of one night, and gives their text with what `report.md` and the issue say. */
async function build(night: Night, git: Git = fakeGit(), now = at(60)) {
  const { place, folder } = await setUp(night, git);
  const written = await writeReport({ ...place, now: () => now });
  const read = (file: string) => readFile(file, "utf8");
  return {
    place, folder, ...written,
    page: await readSimplePage(path.join(folder, "report.html")),
    index: await readSimplePage(path.join(place.runsFolder, "index.html")),
    markdown: await read(written.file),
    issue: writeIssue(written.facts),
  };
}

/** The part of a page under one heading. */
const part = (page: string, heading: string): string => page.split(`>${heading}</h2>`)[1]?.split("<h2")[0] ?? "";
const card = (page: string, number: number): string => page.split(`id="pull-${number}"`)[1]?.split('<li class="card"')[0] ?? "";
const hrefs = (page: string): string[] => page.split('href="').slice(1).map((rest) => rest.split('"')[0]!);

/** A git that knows the changed files of each commit, as `git diff-tree` prints them. */
const gitWith = (files: Record<string, string[]>): Git => async (args) => {
  const changed = files[args.at(-1)!];
  if (args.includes("--raw") && changed !== undefined) {
    return changed.map((file) => `:100644 100644 a b M\0${file}\0`).join("");
  }
  if (args.includes("--numstat") && changed !== undefined) {
    return changed.map((file) => `40\t2\t${file}\0`).join("");
  }
  return args[0] === "merge-tree" ? "tree\n" : "tip\n";
};

const withCommits = (state: JobState, number: number): JobState => ({
  ...state, baseCommit: hex(1_000), commit: hex(number), resetTo: hex(number), reviews: state.reviews!.map((review) => ({ ...review, commit: hex(number) })),
});

describe("a normal night", () => {
  const vulnerable = withCommits(ready(job("deps-bad", { package: update("bad", { vulnerability: { severity: "critical", advisories: [] } }) }), 1), 1);
  const smell = withCommits(ready(job("debt-smell", { file: "src/a.ts", rule: "r", sonarType: "CODE_SMELL", issues: [{ line: 1, message: "Use <b>" }] }), 2, {
    attempt: 2, firstFailure: { reason: "a.test.ts failed", commit: "old", brief: { cause: "a wrong import", advice: "", needsPerson: false }, secondTry: "src/a.ts\n  line 1" },
  }), 2);
  const major = withCommits(ready(job("deps-major", { package: update("big", { level: "major" }) }), 3), 3);
  const broken = withCommits(ready(job("debt-broken"), 4), 4);
  const unread = withCommits(ready(job("debt-unread"), 5, { reviews: [] }), 5);
  const done = withCommits(ready(job("debt-done"), 6), 6);
  const parked: JobState = { ...initialState(job("debt-parked", { title: "Drop the old login" })), outcome: "parked", parkReason: "both tries failed" };
  const night: Night = {
    states: [vulnerable, smell, major, broken, unread, done, parked],
    recheck: [openReport(vulnerable), openReport(smell), openReport(major), openReport(broken, { hasConflict: true, gate: "failed" }), openReport(unread), openReport(done, { hasConflict: true })],
    lines: [
      BASE_LINE,
      [5, { detail: "job debt-smell" }],
      [10, { jobId: "debt-smell", step: "fix", event: "paused", detail: "Tirion exited with code 75: Claude usage limit reached." }],
      [15, { jobId: "debt-smell", step: "fix", event: "resumed" }],
      [20, { event: "finished", detail: "job debt-smell: parked" }],
      [21, { jobId: "rebuild", step: "rebuild", event: "rebuild", data: { outcome: "fixed", number: 6, jobId: "debt-done" } }],
      [22, { detail: "job debt-broken" }],
      [45, { event: "restarted", detail: "the shift was started again", data: { goneMs: 20 * 60_000 } }],
      [58, { event: "numbers", data: { at: "end", base: "base", openIssues: 11, vulnerablePackages: null } }],
    ],
  };
  const git = gitWith({ [hex(1)]: ["package.json", "package-lock.json"], [hex(2)]: ["src/a.ts", "test/a.test.ts"], [hex(3)]: ["package.json"] });

  test("answers in one sentence and gives the steps in the order in which they work, the same in all three places", async () => {
    const { page, index, markdown, issue, facts, problems } = await build(night, git);
    expect(problems).toEqual([]);
    const answer = "2 changes are ready to merge, 2 need a closer look, 1 should not be merged yet, 1 can be closed and nothing was merged.";
    expect(headline(facts)).toBe(answer);
    expect(stepsToTake(facts)).toEqual([
      "Merge pull request 1, then 2.",
      "Look at pull requests 5 and 3 before you decide. Each card says why.",
      "Do not merge pull request 4 yet. The project has changed in the same place since, so this cannot be merged as it is.",
      "Close pull request 6: nobody needs it any more.",
    ]);
    for (const text of [page, index, markdown, issue]) {
      expect(text).toContain(answer);
    }
    for (const step of stepsToTake(facts)) {
      expect(page).toContain(`<li>${step}</li>`);
      expect(markdown).toContain(`. ${step}`);
      expect(issue).toContain(`. ${step}`);
    }
    const headings = [...page.matchAll(/<h2(?: id="[a-z]+")?>([^<]*)<\/h2>/g)].map(([, name]) => name);
    expect(headings).toEqual([
      "What to do now", "Not solved, and what could help", "The open pull requests", "What went wrong", "The night as a timeline", "Before and after", "Left out and why", "Tests that were run again",
      "Rebuilt pull requests",
    ]);
    for (const name of ["Ready to merge (2)", "Look first (2)", "Do not merge yet (1)", "Can be closed (1)"]) {
      expect(page).toContain(`>${name}</h3>`);
      expect(issue).toContain(`### ${name}`);
      expect(markdown).toContain(`**${name.split(" (")[0]}**`);
    }
  });

  test("each card says what changes, why, what was checked and what could go wrong", async () => {
    const { page, markdown } = await build(night, git);
    const [first, second, third, fourth, fifth, sixth] = numbersFrom(1, 6).map((number) => card(page, number)) as [string, string, string, string, string, string];
    expect(first).toContain("Number 1 in the merge order");
    expect(first).toContain("Updates the package bad from 1.0.0 to 1.1.0.");
    expect(first).toContain("Fixes a known security hole, rated &quot;critical&quot;.");
    expect(first).toContain("Merge it: the tests and SonarQube&#39;s quality check passed");
    expect(first).toContain("2 files, 80 lines added and 4 removed. Only package files changed.");
    expect(first).toContain("2 files, 84 lines, only package files (most lines are written automatically). Risks that NightShift checks for: none.");
    expect(first).toContain("most of them are written automatically, so their number says little.");
    expect(first).not.toContain("large change");
    expect(first).toContain('href="https://github.com/owner/target/pull/1"');
    expect(page.split("press Revert")).toHaveLength(2);
    expect(page.indexOf("press Revert")).toBeLessThan(page.indexOf('id="pull-1"'));
    expect(first).toContain('<li class="good"><span class="sign" aria-hidden="true">✓</span>Tests: passed</li>');
    for (const words of ["Tests: passed", "AI reviewer: approved", "SonarQube&#39;s quality check: passed", "Conflict: none"]) {
      expect(first).toContain(words);
    }
    expect(second).toContain("Fixes 1 SonarQube issue in src/a.ts.");
    expect(second).toContain("Makes the code easier to read and maintain. It is not a bug.");
    expect(second).not.toContain("Use &lt;b&gt;");
    expect(second).toContain("2 files, 84 lines, different kinds of files. What could go wrong: it changes tests; a large change.");
    expect(second).toContain("It is a large change, so more can hide in it.");
    expect(second).toContain("It changes tests, so passed tests say less about it.");
    expect(second).toContain("It changed code or other files and 1 test file.");
    expect(second).toContain("The first try did not work. Something went wrong during this work. The technical details are in report.md. A second try was made after that.");
    expect(second).toContain("The AI reviewer approved the change.");
    expect(second).not.toContain("a.test.ts");
    // What the page leaves out is in report.md.
    const line = markdown.split("\n").find((text) => text.includes("`debt-smell`"));
    for (const words of ["approved it: Nothing is wrong.", "first a.test.ts failed", "the second try changed: src/a.ts line 1", "saw as cause: a wrong import"]) {
      expect(line).toContain(words);
    }
    expect(third).toContain("It is a major update, which may change how the package works.");
    expect(fourth).toContain("Number 5 in the merge order, but only once it is put right");
    expect(fourth).toContain("Conflict: yes, the project has changed in the same place");
    expect(fourth).toContain('<li class="bad"><span class="sign" aria-hidden="true">✗</span>SonarQube&#39;s quality check: failed</li>');
    expect(fifth).toContain('<li class="unsure"><span class="sign" aria-hidden="true">?</span>AI reviewer: nobody');
    expect(fourth).toContain("The size of the change and the kinds of files in it are not known.");
    expect(fifth).toContain("AI reviewer: nobody reviewed its newest version");
    expect(fifth).toContain("Nobody reviewed its newest version, not even the AI reviewer.");
    expect(sixth).toContain("Not in the merge order");
    expect(sixth).toContain("You can close it. NightShift no longer finds the problem that it solves, so nobody needs it any more.");
  });

  test("what went wrong is told with its meaning, and the timeline has the same parts as its list", async () => {
    const { page, issue } = await build(night, git);
    const wrong = part(page, "What went wrong");
    for (const words of [
      "Given up without a pull request: Drop the old login. Something went wrong during this work. The technical details are in report.md.",
      "NightShift stopped unexpectedly and was started again.", "NightShift was not running for a while.", "The AI usage limit was reached. NightShift waited from ",
      " and then went on with the same job.",
    ]) {
      expect(wrong).toContain(words);
      expect(issue).toContain(words);
    }
    const night1 = part(page, "The night as a timeline");
    // Two jobs and the legend.
    expect(night1.split('<rect class="job"')).toHaveLength(4);
    expect(night1.split('<rect class="still"')).toHaveLength(3);
    expect(night1.split("<h3>")).toHaveLength(5);
    expect(night1).not.toContain("<table");
    expect(night1).toContain('x="8.33%" y="20" width="25.00%"');
    expect(night1).toContain("<strong>Cut off</strong>, because NightShift stopped here.");
    expect(page).not.toContain("debt-broken");
  });

  test("the boxes at the top hold the numbers of their sections and lead there", async () => {
    const { page, facts } = await build(night, git);
    const boxes = page.split('<ul class="boxes">')[1]!.split("</ul>")[0]!;
    const found = boxes.split('<a href="#').slice(1).map((rest) => [rest.split('"')[0], rest.split("<strong>")[1]!.split("</strong>")[0], rest.split("</strong> ")[1]!.split("</a>")[0]]);
    expect(found).toEqual([
      ["ready", "2", "Ready to merge"], ["look", "2", "Look first"], ["not-yet", "1", "Do not merge yet"], ["close", "1", "Can be closed"],
      ["wrong", String(wentWrong(facts).length), "Went wrong or took a wait. None needs you"],
      ["numbers", "11", "SonarQube issues now. Expected after all merges: 10"],
      ["numbers", "not known", "Vulnerable packages now. Expected after all merges: 1 fewer"],
      ["numbers", "$0.00", "Estimated cost"],
    ]);
    for (const [id] of found) {
      expect(page.split(`id="${id}"`)).toHaveLength(2);
    }
  });

  test("the numbers before and after are those of report.md", async () => {
    const { page, markdown } = await build(night, git);
    const table = part(page, "Before and after");
    expect(table).toContain('<th scope="row">Open SonarQube issues</th><td>12</td><td>11</td><td>10 expected, 1 fewer</td>');
    expect(markdown).toContain("| Open SonarQube issues | 12 | 11 | 1 |");
    expect(table).toContain('<th scope="row">Vulnerable packages</th><td>3</td><td>not known</td><td>not known, 1 fewer than now</td>');
    expect(table).toContain("estimate");
    expect(table).toContain("https://sonarcloud.io/project/overview?id=owner_target");
  });
});

test("with many pull requests the steps stay short, and single numbers are named only for a conflict", async () => {
  const good = numbersFrom(1, 40).map((number) => ready(job(`debt-good-${String(number).padStart(2, "0")}`), number));
  const risky = numbersFrom(41, 20).map((number) => ready(job(`debt-risky-${number}`, { risky: true }), number));
  const states = [...good, ...risky];
  // Number 7 merges into the base alone, but not after the ones before it.
  const git: Git = async (args) => {
    if (args[0] === "merge-tree" && args.at(-1) === "commit-7" && args.at(-2) !== "base") {
      throw new Error("git merge-tree failed", { cause: { code: 1 } });
    }
    return args[0] === "merge-tree" ? "tree\n" : "tip\n";
  };
  const { page, facts, markdown, issue } = await build({ states, recheck: states.map((state) => openReport(state)), lines: [BASE_LINE] }, git);
  expect(headline(facts)).toBe("40 changes are ready to merge, 20 need a closer look and nothing was merged.");
  expect(stepsToTake(facts)).toEqual([
    "Merge the 39 that are ready and do not conflict, in the order of the cards.",
    "Leave pull request 7 for now: after the others are merged, it conflicts, and the next shift tries to make it again.",
    'Look at the 20 under "Look first", in the order of the cards. Each card says why.',
  ]);
  expect(card(page, 7)).toContain("Wait with it: every check passed, but there is a conflict to expect (will conflict after the ones before it).");

  const places = page.split('<p class="place">Number ').slice(1).map((rest) => Number(rest.split(" ")[0]));
  expect(places).toEqual(numbersFrom(1, 60));
  // Five cards of each group, then the others folded, still in the merge order.
  const pulls = part(page, "The open pull requests");
  expect(pulls.split("<summary>35 more</summary>")[0]!.split('id="pull-')).toHaveLength(6);
  expect(pulls.split('id="look"')[1]!.split("<summary>15 more</summary>")[0]!.split('id="pull-')).toHaveLength(6);
  const cards = page.split('id="pull-').slice(1).map((rest) => Number(rest.split('"')[0]));
  expect(cards).toEqual(facts.open.map(({ number }) => number));
  const order = markdown.split("## Merge in this order")[1]!.split("\n## ")[0]!;
  expect(order.split("[pull request ").slice(1).map((rest) => Number(rest.split("]")[0]))).toEqual(cards);
  expect(issue.split("\n- [pull request ").slice(1).map((rest) => Number(rest.split("]")[0]))).toEqual(cards);
  expect(issue.length).toBeLessThan(65_536);
});

describe("a parked job whose reason says that a person must decide", () => {
  const cause = `The update drops Node 18. ${"Its callers rely on it. ".repeat(11)}Choose.`;
  const open = (id: string, title = "Drop Node 18"): JobState => ({ ...initialState(job(id, { title })), outcome: "parked", parkReason: `${PERSON_DECIDES}${cause}` });
  const givenUp: JobState = { ...initialState(job("debt-tired")), outcome: "parked", parkReason: "both tries failed" };

  test("counts as needing the reader, with the choice, in all three places, and its whole reason is in report.md", async () => {
    const { page, index, markdown, issue, facts } = await build({ states: [open("debt-open"), givenUp] });
    const answer = "No pull request waits for you, 1 job without a pull request needs your decision and nothing was merged.";
    const step = 'Decide about the job "Drop Node 18", which has no pull request: make the change by hand, or leave it. Its reason is in report.md.';
    expect([headline(facts), stepsToTake(facts)]).toEqual([answer, [step]]);
    expect(index).toContain(answer);
    expect(index).toContain("2 pieces of work done, 1 given up without a pull request");
    expect(page).toContain("Of these, 1 needs you.");
    for (const text of [page, markdown, issue]) {
      expect(text).toContain(answer);
      expect(text.replaceAll("&quot;", '"')).toContain(step);
      expect(text).toContain("Make the change by hand, or leave the code as it is: that is your choice.");
    }
    expect(markdown).toContain(cause);
    for (const text of [page, issue]) {
      expect(text).toContain("An AI helper says that this needs a decision from you");
      expect(text).not.toContain("Its callers rely on it");
    }
    expect(markdown).toContain("2 parked (1 of them needs your decision)");
    expect(markdown).toContain("**Parked without a pull request**\n\n- Fix debt-tired");
  });

  test("is named with a few others, and only counted with many", async () => {
    const stepOf = async (length: number) => stepsToTake((await build({ states: numbersFrom(1, length).map((number) => open(`debt-${number}`, `Change ${number}`)) })).facts);
    expect(await stepOf(2)).toEqual(['Decide about the jobs "Change 1" and "Change 2", which have no pull request: make each change by hand, or leave it. Their reasons are in report.md.']);
    expect(await stepOf(4)).toEqual(["Decide about the 4 jobs without a pull request that need you: make each change by hand, or leave it. Their reasons are in report.md."]);
  });

  test("has a lower bar in the timeline, with a gap to the next job", async () => {
    const { page } = await build({
      states: [givenUp],
      lines: [
        [0, { detail: "job debt-tired" }], [30, { event: "finished", detail: "job debt-tired: parked: both tries failed" }],
        [30, { detail: "job debt-next" }], [45, { event: "finished", detail: "job debt-next: merged" }],
      ],
    });
    const timeline = part(page, "The night as a timeline");
    expect(timeline).toContain('<rect class="parked" x="0.00%" y="28" width="49.40%" height="8"/>');
    expect(timeline).toContain('<rect class="job" x="50.00%" y="20" width="25.00%" height="16"/>');
    expect(timeline).toContain("<strong>Given up without a pull request</strong>. The problem is still there. Something went wrong during this work.");
    expect(timeline).toContain("</svg>Work given up without a pull request");
  });
});

test("the summary is on the page without a line about its writer, which report.md keeps", async () => {
  const { place, folder } = await setUp({ lines: [BASE_LINE] });
  await writeFile(path.join(folder, "reporter.json"), JSON.stringify({ text: "A quiet night." }));
  const { file } = await writeReport(place);
  const page = await readFile(path.join(folder, "report.html"), "utf8");
  expect(page).toContain("<blockquote>A quiet night.</blockquote>");
  expect(page).not.toContain("Written by the reporter");
  expect(await readFile(file, "utf8")).toContain("Written by the reporter, an AI model. Code wrote everything else.");
});

test("an empty night says that nothing waits, and calls missing numbers not known", async () => {
  const { page, issue, index } = await build({ lines: [[0, {}]] });
  for (const text of [page, issue, index]) {
    expect(text).toContain("No pull request waits for you and nothing was merged.");
  }
  expect(page).toContain("<li>Nothing. No pull request and no saved job needs you.</li>");
  expect(part(page, "What went wrong")).toContain("NightShift noted nothing that went wrong.");
  expect(part(page, "Before and after")).toContain("<td>not known</td><td>not known</td>");
});

describe("a shift that did not end by itself says so first", () => {
  const lines: Line[] = [[0, {}], [5, { detail: "job debt-a" }]];

  test("while it still runs", async () => {
    const { page, facts } = await build({ isFinished: false, running: job("debt-a"), lines }, fakeGit(), at(9));
    expect(headline(facts)).toMatch(/^The shift was still running when this was written/);
    expect(stepsToTake(facts)[0]).toContain("Wait for the end of the shift");
    expect(page).toContain("<strong>Still running</strong> when this was written. The problem is not solved yet.");
  });

  test("after a crash", async () => {
    const { page, facts } = await build({ isFinished: false, running: job("debt-a"), lines }, fakeGit(), at(90));
    expect(headline(facts)).toMatch(/^The shift was probably cut off, because its last sign of life is from /);
    expect(stepsToTake(facts)[0]).toContain("Start a shift again");
    expect(part(page, "What went wrong")).toContain("The next shift goes on with it first.");
  });

  test("after a problem that stopped it", async () => {
    const { facts } = await build({ isFinished: false, lines: [[0, {}], [3, { event: "failed", detail: "the shift stopped: Tirion exited with code 2: Claude Code is not signed in" }]] });
    expect(headline(facts)).toMatch(/^The shift stopped early at .*, because of a problem\. The AI could not be used, because its sign-in or its setup needs you\. No pull request/);
    expect(stepsToTake(facts)[0]).toContain("Solve the problem");
  });
});

test("what a person merged is not hidden behind 'nothing was merged'", async () => {
  const [mine, theirs] = [ready(job("debt-a"), 1, { outcome: "merged", parkReason: null }), ready(job("debt-b"), 2)];
  const { facts } = await build({ states: [mine, theirs], recheck: [{ jobId: "debt-b", number: 2, url: null, state: "merged" }] });
  expect(headline(facts)).toBe("No pull request waits for you, the crew merged 1 and a person already merged 1.");
});

describe("text from outside is only text", () => {
  const HOSTILE = `</h4><script>alert(1)</script><img src=x onerror='a'> "quoted" [x](javascript:alert(1)) javascript:alert(2) @owner #12`;

  test("in a title, a reason, a file name, the Skeptic's words and test output", async () => {
    const states = [
      ready(job("debt-title", { title: HOSTILE }), 1),
      ready(job("debt-mild", { title: `Say "yes" & 'no' to @owner #12` }), 3),
      ready(job("debt-file", { file: HOSTILE, rule: "r", issues: [{ line: 1, message: HOSTILE }] }), 2, {
        reviews: [{ attempt: 1, commit: "commit-2", verdict: "person", reason: HOSTILE, advice: "", facts: [HOSTILE] }],
        firstFailure: { reason: HOSTILE, commit: "old", brief: { cause: HOSTILE, advice: "", needsPerson: false }, secondTry: HOSTILE },
      }),
    ];
    const { place, folder } = await setUp({
      states, recheck: states.map((state) => openReport(state)), held: [{ job: job("debt-held"), reason: HOSTILE }],
      lines: [[0, { detail: `job ${HOSTILE}` }], [1, { event: "failed", detail: HOSTILE }], [2, { jobId: "flaky-tests", step: "flaky-tests", event: "flaky", data: { commit: "c" } }]],
    });
    const counts = [{ commit: "c", command: [HOSTILE], passed: 1, failed: 1, failures: [{ time: "t", text: `${HOSTILE}\n${HOSTILE}` }] }];
    await writeFile(path.join(place.stateFolder, "flaky-tests.json"), JSON.stringify({ version: 1, lastStartedAt: null, counts }));
    await writeFile(path.join(folder, "reporter.json"), JSON.stringify({ text: HOSTILE }));
    const { facts } = await writeReport(place);
    const page = await readFile(path.join(folder, "report.html"), "utf8");

    // What looks like code is left out, and any other text is escaped.
    expect(page).not.toContain("alert(1)");
    expect(page).toContain("Say &quot;yes&quot; &amp; &#39;no&#39; to @owner #12");
    for (const bad of ["<script", "<img", "onerror='"]) {
      expect(page).not.toContain(bad);
    }
    for (const address of hrefs(page)) {
      expect(address).toMatch(/^(https:\/\/github\.com\/owner\/target\/pull\/\d+|https:\/\/sonarcloud\.io\/project\/overview\?id=owner_target|\.\.\/index\.html|#[a-z-]+)$/);
    }
    // In Markdown, a backslash makes the next mark plain text.
    const issue = writeIssue(facts).replaceAll(/\\[<[\]]/g, "");
    for (const bad of ["<script", "<img", "@owner", "#12", "[x]("]) {
      expect(issue).not.toContain(bad);
    }
  });

  test("only GitHub and SonarQube Cloud can be a link target", () => {
    expect(link("https://github.com/a/b", "x").text).toContain('href="https://github.com/a/b"');
    expect(link("https://sonarcloud.io/x?a=1&b=2", "x").text).toContain("a=1&amp;b=2");
    for (const address of [
      ["javascript", "alert(1)"].join(":"), ["http", "//github.com/a"].join(":"), "https://github.com.evil.example/", "https://github.com@evil.example/", "//github.com/a", "data:text/html,x", "",
    ]) {
      expect(link(address, "<x>").text).toBe("&lt;x&gt;");
    }
    expect(escapeHtml(`&<>"'\``)).toBe("&amp;&lt;&gt;&quot;&#39;&#96;");
  });

  test("the policy forbids scripts and requests, and nothing in a page needs either", async () => {
    const { page, index } = await build({ lines: [BASE_LINE] });
    for (const text of [page, index]) {
      expect(text).toMatch(/<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'sha256-[\w+/=]+'; base-uri 'none'; form-action 'none'">/);
      expect(text).not.toMatch(/<(script|link|img|iframe|form)\b| style="| on[a-z]+="|@import|url\(/);
      expect(text).toContain('<html lang="en">');
      expect(text).toContain('name="viewport"');
    }
  });

  test("the home folder and a token stay out of every file", async () => {
    process.env["GH_TOKEN"] = NOT_REAL;
    try {
      const reason = `failed in ${path.join(homedir(), "private")} with ${NOT_REAL}`;
      const state = ready(job("debt-a"), 1, { firstFailure: { reason, commit: "", brief: null, secondTry: null } });
      const { page, folder, markdown, issue } = await build({ states: [state], recheck: [openReport(state)] });
      const saved = await readFile(path.join(folder, "facts.json"), "utf8");
      for (const text of [page, markdown, issue, saved]) {
        expect(text).not.toContain(homedir());
        expect(text).not.toContain(NOT_REAL);
      }
      expect(saved).toContain("[removed]");
      expect(markdown).toContain(String.raw`\[removed\]`);
    } finally {
      delete process.env["GH_TOKEN"];
    }
  });
});

describe("the list of all shifts", () => {
  const oldRuns = fileURLToPath(new URL("./fixtures/old-state/runs/2026-12-21T18-00", import.meta.url));

  test("holds shifts from before there were pages, the newest first, and the dashboard writes their pages", async () => {
    const state = ready(job("debt-a"), 1);
    const { place, folder } = await setUp({ states: [state], recheck: [openReport(state)], lines: [BASE_LINE] });
    const old = path.join(place.runsFolder, "2026-12-01T18-00");
    await cp(oldRuns, old, { recursive: true });
    await mkdir(path.join(place.runsFolder, "2026-11-30T18-00"));
    await mkdir(path.join(place.runsFolder, "notes"));
    const { index, problems } = await writeDashboard(place);
    expect(problems).toEqual([]);
    const list = await readFile(index, "utf8");
    expect(list).toContain("3 shifts, the newest first.");
    expect(hrefs(list)).toEqual([`${path.basename(folder)}/report.html`, "2026-12-01T18-00/report.html", "2026-11-30T18-00/report.html"]);
    const page = await readFile(path.join(old, "report.html"), "utf8");
    expect(page).toContain("what became of 1 of its finished jobs, because their saved state is gone");
    expect(page).toContain("What was left out is not known for this shift.");
    expect(page).not.toContain("debt-a");
    expect(await readFile(path.join(place.runsFolder, "2026-11-30T18-00", "report.html"), "utf8")).toContain("because the log is missing or empty");
  });

  test("an earlier shift keeps its page after the state folder is gone", async () => {
    const state = ready(job("debt-a"), 1);
    const { place, folder, page } = await build({ states: [state], recheck: [openReport(state)], lines: [BASE_LINE] });
    await rm(place.stateFolder, { recursive: true });
    await writeDashboard(place);
    expect(await readFile(path.join(folder, "report.html"), "utf8")).toBe(page);
  });

  test("without any shift it says so", async () => {
    const root = await temporaryDirectory();
    const place = { settings: reportSettings(root), stateFolder: path.join(root, "state"), runsFolder: path.join(root, "runs"), git: fakeGit() };
    const { index, problems } = await writeDashboard(place);
    expect([await readFile(index, "utf8"), problems]).toEqual([expect.stringContaining("There is no shift yet."), []]);
  });

  test("a page that cannot be written is logged as failed, and report.md and the list are still there", async () => {
    const { place, folder } = await setUp({ lines: [BASE_LINE] });
    // A folder with something in it is in the way.
    await mkdir(path.join(folder, "report.html", "x"), { recursive: true });
    const { file, problems } = await writeReport(place);
    expect(problems).toEqual([expect.stringContaining("the page report.html: ")]);
    expect(await readFile(file, "utf8")).toContain("## What to do now");
    expect(await readFile(path.join(place.runsFolder, "index.html"), "utf8")).toContain("1 shift, the newest first.");
    expect((await readLog(folder)).at(-1)).toMatchObject({ jobId: "reporter", event: "failed", detail: expect.stringContaining("the page report.html: ") });
  });
});
