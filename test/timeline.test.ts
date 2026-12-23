import { readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { escapeHtml } from "../src/html.ts";
import { initialState, PERSON_DECIDES, type JobState } from "../src/job.ts";
import { localClock, localDate, spokenClock } from "../src/local-time.ts";
import { writeDashboard, writeReport } from "../src/night-report.ts";
import { describeChange, recommendation } from "../src/sentences.ts";
import type { StepLogEntry } from "../src/step-log.ts";
import { at, job, openReport, ready, setUp, START, update, type Line, type Night } from "./night.ts";
import { expectSimple } from "./page-words.ts";

const clock = (minute: number): string => localClock(at(minute).toISOString());

/** The entries of the list, each from its time to its end. */
const entriesOf = (page: string): string[] =>
  (page.split('<ol class="story">')[1]?.split("<h2")[0] ?? "").split('<li><p class="quiet">').slice(1);

async function build(night: Night, minute = 60) {
  const { place, folder } = await setUp(night);
  const { facts, problems } = await writeReport({ ...place, now: () => at(minute) });
  expect(problems).toEqual([]);
  const page = await readFile(path.join(folder, "report.html"), "utf8");
  expectSimple(page);
  return { place, folder, facts, page, entries: entriesOf(page) };
}

const begin = (minute: number, id: string): Line => [minute, { detail: `job ${id}` }];
const end = (minute: number, id: string, how: string, event: StepLogEntry["event"] = "finished"): Line => [minute, { event, detail: `job ${id}: ${how}` }];
const line = (minute: number, jobId: string, step: StepLogEntry["step"], event: StepLogEntry["event"], more: Partial<StepLogEntry> = {}): Line =>
  [minute, { jobId, step, event, ...more }];
const parked = (id: string, parkReason: string, changes: Partial<JobState> = {}): JobState =>
  ({ ...initialState(job(id)), outcome: "parked", parkReason, ...changes });

/** The lines of a job whose first try passes everything. */
const goodLines = (id: string): Line[] => [
  begin(1, id), line(1.1, id, "claim", "started"), line(1.2, id, "fix", "started"), line(2, id, "fix", "npm", { detail: "npm install" }), line(2, id, "fix", "finished"),
  line(3, id, "tests", "finished"), line(4, id, "skeptic", "reviewed", { detail: "approve", data: { reason: "Nothing is wrong." } }),
  line(4, id, "skeptic", "finished"), line(5, id, "push", "finished"), line(6, id, "babysit", "finished"),
];

describe("how a job ended", () => {
  test("an open pull request says what the cards say, and that it solves the problem once it is merged", async () => {
    const state = ready(job("deps-a", { package: update("ts-jest", { from: "29.1.1", to: "29.4.15" }) }), 12);
    const { page, facts, entries } = await build({
      states: [state], recheck: [openReport(state)],
      lines: [...goodLines("deps-a"), line(7, "deps-a", "merge", "finished", { detail: "needs a person: ready" }), line(7, "deps-a", "park", "finished"), end(20, "deps-a", "parked: ready")],
    });
    expect(entries).toHaveLength(1);
    const [entry] = entries as [string];
    const { what, why } = describeChange(state.job);
    expect(what).toBe("Updates the package ts-jest from 29.1.1 to 29.4.15.");
    expect(entry).toContain(`${localDate(at(1).toISOString())} ${clock(1)} to ${clock(20)}, 19 min</p><h3>${what}</h3><p>Why: ${why}</p>`);
    expect(entry).toContain('<strong>Pull request opened</strong>: <a class="plain" href="https://github.com/owner/target/pull/12"');
    expect(entry).toContain(`It solves the problem once it is merged. ${escapeHtml(recommendation(facts.open[0]!))}`);
    expect(entry).not.toContain("Solved");
    expect(entry.split("<ol>")[1]!.split("</ol>")[0]).toBe([
      [1.1, "Work started."], [2, "The change was made."], [3, "The tests passed."], [4, "The AI reviewer approved the change."],
      [5, "Pull request opened."], [6, "The checks of the pull request passed."], [7, "The job ended, and its pull request was left to a person."],
    ].map(([minute, text]) => `<li>${clock(minute as number)} ${text}</li>`).join(""));
    expect(entry).not.toContain("deps-a");
    expect(page).toContain("The list below tells what each part of it was.");
  });

  test("only a merged change is solved, whoever merged it", async () => {
    const crew = ready(job("debt-crew"), 1, { outcome: "merged", parkReason: null });
    const [person, closed] = [ready(job("debt-person"), 2), ready(job("debt-closed"), 3)];
    const { entries } = await build({
      states: [crew, person, closed],
      recheck: [{ jobId: "debt-person", number: 2, url: null, state: "merged" }, { jobId: "debt-closed", number: 3, url: null, state: "closed" }],
      lines: [
        ...goodLines("debt-crew"), line(7, "debt-crew", "merge", "finished"), end(8, "debt-crew", "merged"),
        begin(9, "debt-person"), end(10, "debt-person", "parked"), begin(11, "debt-closed"), end(12, "debt-closed", "parked"),
      ],
    });
    expect(entries[0]).toContain("<strong>Solved</strong>: the crew merged <a");
    expect(entries[0]).toContain("The crew merged the pull request.");
    expect(entries[1]).toContain("<strong>Solved</strong>: a person merged <a");
    expect(entries[2]).toContain("<strong>Closed without a merge</strong>: a person closed <a");
    expect(entries[2]).toContain("The problem is still there.");
    expect(entries[2]).not.toContain("Solved");
  });

  test("a job that the Skeptic rejected after a test timeout names both, with the reviewer's simple sentence and never its technical reason", async () => {
    const id = "debt-a";
    const second = { attempt: 2 };
    const reason = "It hides the bug.";
    const feedback = `The Skeptic, an AI model that reviews every change, rejected it. The quoted texts are its words.\nReason: ${JSON.stringify(reason)}`;
    const state = parked(id, feedback, { reviews: [{ attempt: 2, commit: "c", verdict: "reject", reason, advice: "x", facts: [], simple: "The problem would still be there." }] });
    const { entries: [entry] } = await build({
      states: [state],
      lines: [
        begin(1, id), line(1, id, "claim", "started"), line(2, id, "fix", "finished"),
        line(3, id, "tests", "timeout", { detail: "the tests only ran out of time, in run 1 of 2" }), line(4, id, "tests", "finished"),
        line(5, id, "skeptic", "reviewed", { detail: "reject", data: { reason: "Wrong file.", simple: "It changes the wrong place." } }), line(5, id, "skeptic", "finished", { detail: `rejected: ${feedback}` }),
        line(6, id, "fix", "started", second), line(7, id, "fix", "finished", second), line(8, id, "tests", "finished", second),
        line(9, id, "skeptic", "finished", { ...second, detail: 'rejected: the change is not allowed: a.ts adds "NOSONAR", which hides a problem instead of solving it' }),
        line(10, id, "park", "finished", second), end(11, id, "parked"),
      ],
    });
    expect(entry).toContain("<strong>Given up without a pull request</strong>. The problem is still there. The AI reviewer found a problem in the change and refused it. In the words of the AI reviewer: &quot;The problem would still be there.&quot;");
    expect(entry).not.toMatch(/It hides the bug|Wrong file/);
    expect(entry!.split("<ol>")[1]!.split("</ol>")[0]).toBe([
      [1, "Work started."], [2, "The change was made."], [3, "The tests gave no result. The tests took too long and were stopped. That does not say whether the change is right or wrong."], [4, "The tests passed."],
      [5, "The AI reviewer found a problem in the change and refused it. In the words of the AI reviewer: &quot;It changes the wrong place.&quot;"], [6, "The second try started."], [7, "The change was made."], [8, "The tests passed."],
      [9, "A fixed rule of NightShift refused the change. The change would have hidden a problem instead of solving it, so it was refused."], [10, "Given up without a pull request."],
    ].map(([minute, text]) => `<li>${clock(minute as number)} ${text}</li>`).join(""));
  });

  test("a job that failed on npm says so in simple words, without npm's output", async () => {
    const reason = `npm could not make package-lock.json.\n\n"npm install" failed with exit code 1. The end of its output:\nnpm error code ERESOLVE\n${"peer dependency ".repeat(60)}`;
    const { entries: [entry] } = await build({
      states: [parked("deps-a", reason)],
      lines: [
        begin(1, "deps-a"), line(1, "deps-a", "claim", "started"), line(2, "deps-a", "fix", "npm", { detail: reason }),
        line(2, "deps-a", "fix", "finished", { detail: `rejected: ${reason}` }), line(3, "deps-a", "park", "finished"), end(3, "deps-a", "parked"),
      ],
    });
    const cause = "This update does not fit together with the versions of other packages that your project uses, so it could not be installed.";
    expect(entry).toContain(`The new package versions could not be used. ${cause}`);
    expect(entry).toContain(`The problem is still there. ${cause}`);
    expect(entry).not.toContain("peer");
    expect(entry!.length).toBeLessThan(1_500);
  });

  test("a running job says what it does, and claims no end", async () => {
    const running = job("debt-a", { file: "src/a.ts", rule: "r", sonarType: "BUG", issues: [{ line: 1, message: "Wrong" }] });
    const { entries: [entry] } = await build({ isFinished: false, running, lines: [begin(1, "debt-a"), line(2, "debt-a", "claim", "started")] }, 5);
    // The queue names the job, but only its saved state tells what it is.
    expect(entry).toContain("What this work was is not known.");
    expect(entry).toContain("<strong>Still running</strong>");

    const night = await setUp({ isFinished: false, running, lines: [begin(1, "debt-a"), line(2, "debt-a", "claim", "started")] });
    await writeFile(path.join(night.place.stateFolder, "job-debt-a.json"), JSON.stringify({ version: 1, job: running, checkpoint: null }));
    await writeReport({ ...night.place, now: () => at(5) });
    const [known] = entriesOf(await readFile(path.join(night.folder, "report.html"), "utf8"));
    expect(known).toContain("<h3>Fixes 1 SonarQube issue in src/a.ts.</h3><p>Why: SonarQube calls this a bug");
    expect(known).toContain("Work started.");
  });

  test("an error, the end time, a restart and a needed decision each have their own words", async () => {
    const { entries } = await build({
      states: [parked("debt-open", `${PERSON_DECIDES}drop Node 18?`)],
      lines: [
        begin(1, "debt-bad"), line(2, "debt-bad", "push", "failed", { detail: "git push failed: Could not resolve host: github.com" }), end(2, "debt-bad", "git push failed: Could not resolve host: github.com", "failed"),
        begin(3, "debt-open"), end(4, "debt-open", "parked"),
        begin(5, "debt-cut"), line(6, "debt-cut", "claim", "started"), line(7, "debt-cut", "push", "finished"),
        [10, { event: "restarted", detail: "the shift was started again", data: { goneMs: 60_000 } }],
        begin(11, "debt-cut"), line(12, "debt-cut", "push", "finished", { attempt: 2 }), end(13, "debt-cut", "the end time", "unfinished"),
      ],
    });
    expect(entries).toHaveLength(5);
    expect(entries[0]).toContain("<strong>Stopped by a problem</strong>. The problem is still there. The internet or an online service could not be reached.");
    expect(entries[0]).toContain("A problem stopped the work. The internet or an online service could not be reached.");
    expect(entries[1]).toContain("<strong>No pull request, it needs your decision</strong>");
    expect(entries[2]).toContain("<strong>Cut off</strong>");
    expect(entries[2]).toContain("Pull request opened.");
    expect(entries[3]).toContain("60 seconds</p><h3>Restart</h3>");
    expect(entries[4]).toContain("<strong>Not finished</strong>");
    expect(entries[4]).toContain("Work went on from its last saved step.");
    expect(entries[4]).toContain("The second version was pushed to the pull request.");
  });

  test("a replaced pull request names the newer one, and a split group goes on", async () => {
    const group = job("deps-group", { package: { kind: "group", packages: [update("a"), update("b")] } });
    const lone: JobState = { ...initialState({ ...group, id: "deps-lone" }), outcome: "parked", parkReason: "the tests failed" };
    const { entries } = await build({
      states: [ready(job("debt-old"), 5), ready(group, 6), lone],
      lines: [
        begin(1, "debt-old"), end(2, "debt-old", "parked"), begin(3, "deps-group"), end(4, "deps-group", "parked"), begin(5, "deps-lone"), end(6, "deps-lone", "parked"),
        [7, { jobId: "rebuild", step: "rebuild", event: "rebuild", data: { outcome: "replaced", number: 5, jobId: "debt-old", newNumber: 8 } }],
        [7, { jobId: "rebuild", step: "rebuild", event: "split", data: { outcome: "split", number: 6, jobId: "deps-group", title: "g", packages: [], why: "The SonarQube quality gate failed." } }],
      ],
    });
    expect(entries[0]).toContain("<strong>Replaced</strong>");
    expect(entries[0]).toContain("/pull/8");
    expect(entries[0]).toContain("The problem is solved once the newer one is merged.");
    expect(entries[1]).toContain("<strong>Given up</strong>");
    expect(entries[1]).toContain("SonarQube&#39;s quality check did not accept the change.");
    expect(entries[2]).toContain("NightShift goes on with them");
  });
});

test("a pause and a gap have a time, a length and a meaning", async () => {
  const { entries } = await build({ lines: [
    [0, {}], line(1, "debt-a", "fix", "paused", { detail: "Tirion exited with code 75: Claude usage limit reached." }), line(6, "debt-a", "fix", "resumed"), [40, { event: "heartbeat" }],
  ] });
  expect(entries[0]).toContain(`${clock(1)} to ${clock(6)}, 5 min</p><h3>Pause</h3><p>The AI usage limit was reached. NightShift waited from ${spokenClock(at(1).toISOString())} to ${spokenClock(at(6).toISOString())} and then went on with the same job. A wait does not use up a try.</p>`);
  expect(entries[1]).toContain(`${clock(6)} to ${clock(40)}, 34 min</p><h3>No sign of life</h3><p>NightShift noted nothing in this time.`);
});

test("past midnight the date is there once for each day", async () => {
  const midnight = (new Date(START).setHours(24, 0, 0, 0) - START) / 60_000;
  const minutes = [midnight - 9, midnight - 5, midnight + 2, midnight + 6];
  const { entries } = await build({ lines: minutes.flatMap((minute, index) => [begin(minute, `debt-${index}`), end(minute + 3, `debt-${index}`, "stopped", "failed")]) });
  const [before, after] = [localDate(at(midnight - 9).toISOString()), localDate(at(midnight + 2).toISOString())];
  expect(before).not.toBe(after);
  expect(entries.map((entry) => entry.split(" to ")[0])).toEqual([
    `${before} ${clock(midnight - 9)}`, clock(midnight - 5), `${after} ${clock(midnight + 2)}`, clock(midnight + 6),
  ]);
});

test("a night with 60 jobs shows every entry, with its steps folded", async () => {
  const lines = Array.from({ length: 60 }, (_, index) => [begin(index, `debt-${index}`), end(index + 0.5, `debt-${index}`, "stopped", "failed")]).flat();
  const { entries } = await build({ lines });
  expect(entries).toHaveLength(60);
  for (const entry of entries) {
    expect(entry.split("<details><summary>Details</summary>")).toHaveLength(2);
  }
});

test("HTML, the home folder and a token stay harmless in the list", async () => {
  const token = "not-a-real-value";
  process.env["GH_TOKEN"] = token;
  try {
    const hostile = `<script>alert(1)</script><img src=x onerror='a'> ${path.join(homedir(), "private")} ${token}`;
    const { page, entries: [entry] } = await build({
      states: [parked("debt-a", hostile, { job: job("debt-a", { title: hostile }) })],
      lines: [
        begin(1, "debt-a"), line(2, "debt-a", "skeptic", "reviewed", { detail: "reject", data: { reason: hostile } }), end(3, "debt-a", "parked"),
        begin(4, hostile), end(5, hostile, hostile, "failed"),
      ],
    });
    expect(entry).toContain("The AI reviewer found a problem in the change and refused it.");
    for (const bad of ["alert(1)", "<script", "<img", "onerror='", homedir(), token]) {
      expect(page).not.toContain(bad);
    }
  } finally {
    delete process.env["GH_TOKEN"];
  }
});

describe("an old folder", () => {
  /** Takes the new data out of the saved facts, and makes the shift an earlier one. */
  async function makeOld(keepLog: boolean) {
    const state = ready(job("debt-a"), 1);
    const { place, folder } = await build({ states: [state], recheck: [openReport(state)], lines: [...goodLines("debt-a"), end(20, "debt-a", "parked")] });
    const file = path.join(folder, "facts.json");
    const saved = JSON.parse(await readFile(file, "utf8")) as { version: number; facts: Record<string, unknown> };
    expect(saved.version).toBe(1);
    delete saved.facts["unfinished"];
    for (const span of saved.facts["timeline"] as Record<string, unknown>[]) {
      delete span["steps"];
      delete span["reason"];
    }
    await writeFile(file, JSON.stringify(saved));
    await rm(place.stateFolder, { recursive: true });
    if (!keepLog) {
      await rm(path.join(folder, "steps.jsonl"));
    }
    expect((await writeDashboard(place)).problems).toEqual([]);
    return entriesOf(await readFile(path.join(folder, "report.html"), "utf8"))[0]!;
  }

  test("without the new data and its log still tells how a job ended, and calls its steps not known", async () => {
    const entry = await makeOld(false);
    expect(entry).toContain("<h3>Work whose name is not shown here</h3>");
    expect(entry).toContain("<strong>Pull request opened</strong>");
    expect(entry).toContain("Its steps are not known.");
  });

  test("gets the steps from its log, if that is still there", async () => {
    expect(await makeOld(true)).toContain("The AI reviewer approved the change.");
  });

  test("without facts and saved state says only what the log says", async () => {
    const { place, folder } = await build({ lines: [
      ...goodLines("debt-a"), line(7, "debt-a", "merge", "finished"), end(8, "debt-a", "merged"),
      begin(9, "debt-b"), line(10, "debt-b", "push", "finished"), end(11, "debt-b", "parked"), begin(12, "debt-c"), end(13, "debt-c", "parked: both tries failed"),
    ] });
    await rm(place.stateFolder, { recursive: true });
    await rm(path.join(folder, "facts.json"));
    await writeDashboard(place);
    const entries = entriesOf(await readFile(path.join(folder, "report.html"), "utf8"));
    expect(entries[0]).toContain("What this work was is not known.");
    expect(entries[0]).toContain("<strong>Solved</strong>: the crew merged its pull request, whose number is not known.");
    expect(entries[1]).toContain("Its number and what became of it are not known.");
    expect(entries[2]).toContain("because its saved notes are gone. Something went wrong during this work.");
    expect(entries[2]).not.toContain("both tries failed");
  });
});
