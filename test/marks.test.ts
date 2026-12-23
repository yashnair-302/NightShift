/* What the pages of all shifts say about things that were solved since then. Without git and without any service. */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { createApprovals } from "../src/approvals.ts";
import { createFileCheckpointStore, type JobRecord } from "../src/checkpoint-store.ts";
import { createChoices } from "../src/choices.ts";
import { PERSON_DECIDES, type JobState } from "../src/job.ts";
import { readMarks, saveMarks, type Marks } from "../src/marks.ts";
import { findSeenPulls, saveRecheck, writeDashboard, writeReport } from "../src/night-report.ts";
import { finishShift, openShift } from "../src/shift-record.ts";
import { createFileStepLog } from "../src/step-log.ts";
import { at, job, openReport, ready, setUp } from "./night.ts";
import { expectSimple, visibleText } from "./page-words.ts";
import { conflict, createWorld, DEBT, failed, jestExtended, refused, setUpSolutions, updateJob } from "./solution-setup.ts";

const APPROVE = "node dist/main.js approve settings.json";
const JEST = failed(updateJob(jestExtended), conflict());
const TIME = "2026-12-23T18:00:00.000Z";
const marksWith = (changes: Partial<Marks>): Marks => ({ version: 1, checkedAt: TIME, triedAt: TIME, base: "base-1", pulls: {}, problems: {}, ...changes });
const PAIR = {
  kind: "together" as const, packages: [{ name: "jest-extended", from: "4.0.2", to: "7.0.0", level: "major" as const }, { name: "typescript", from: "4.9.5", to: "5.9.3", level: "major" as const }],
};

const card = (page: string, number: number): string => page.split(`id="pull-${number}"`)[1]?.split('<li class="card"')[0]?.split("</ol>")[0] ?? "";
const section = (page: string): string => page.split(">Not solved, and what could help</h2>")[1]?.split("<h2")[0] ?? "";

/** One night with five pull requests and two problems, and later nights without any work. */
async function setUpNights(states: JobState[] = [...[1, 2, 3, 4, 5].map((number) => ready(job(`debt-${number}`), number)), JEST, refused(DEBT)]) {
  const night = await setUp({ states, recheck: states.filter(({ prNumber }) => prNumber !== null).map((state) => openReport(state)) });
  const { place, folder } = night;
  const { stateFolder, runsFolder } = place;
  await writeReport(place);
  const shifts = [path.basename(folder)];
  const addShift = async (hour: number): Promise<void> => {
    const now = at(hour * 60);
    const opened = await openShift({ stateFolder, runsFolder, until: at(hour * 60 + 30), now });
    await createFileStepLog(opened.folder, () => now).write({ jobId: "shift", step: "shift", attempt: 1, event: "started" });
    await saveRecheck(opened.folder, now, []);
    await finishShift(stateFolder, opened.record, at(hour * 60 + 30));
    shifts.push(path.basename(opened.folder));
    await writeReport(place);
  };
  const pageOf = async (index: number): Promise<string> => {
    const page = await readFile(path.join(runsFolder, shifts[index]!, "report.html"), "utf8");
    expectSimple(page);
    return page;
  };
  const filesOf = (index: number) => Promise.all(["report.md", "facts.json", "steps.jsonl"].map((name) => readFile(path.join(runsFolder, shifts[index]!, name), "utf8")));
  return { ...night, stateFolder, runsFolder, shifts, addShift, pageOf, filesOf };
}

describe("an old report says that it is old", () => {
  test("the note and its link move on with each shift, and only the page is written again", async () => {
    const { addShift, pageOf, filesOf, shifts, place } = await setUpNights();
    const note = "This is an old report. Things may have changed since then.";
    expect(await pageOf(0)).not.toContain(note);
    const before = await filesOf(0);
    await addShift(24);
    const old = await pageOf(0);
    expect(old).toContain(`${note} <a class="plain" href="../${shifts[1]}/report.html">Open the newest report</a>`);
    expect(old.indexOf(note)).toBeLessThan(old.indexOf('class="answer"'));
    expect(old).toContain(">What to do then</h2>");
    expect(old).not.toContain(">What to do now</h2>");
    expect(card(old, 1)).toContain("Advice at that time: <strong>Merge it: ");
    const newest = await pageOf(1);
    expect(newest).not.toContain(note);
    expect(newest).not.toContain("Advice at that time");
    expect(await filesOf(0)).toEqual(before);

    await addShift(48);
    for (const index of [0, 1]) {
      expect(await pageOf(index)).toContain(`href="../${shifts[2]}/report.html">Open the newest report</a>`);
    }
    await writeDashboard(place);
    expect(await pageOf(2)).not.toContain(note);
  });

  test("a folder that cannot be read or written is logged and changes nothing else", async () => {
    const { runsFolder, place, addShift, pageOf } = await setUpNights();
    const broken = path.join(runsFolder, "2026-12-01T18-00");
    await mkdir(path.join(broken, "report.html", "x"), { recursive: true });
    await writeFile(path.join(broken, "facts.json"), "{");
    await addShift(24);
    const { problems } = await writeReport(place);
    expect(problems).toEqual([expect.stringContaining("the page 2026-12-01T18-00/report.html: ")]);
    expect(await pageOf(0)).toContain("Open the newest report");
    expect(await pageOf(1)).toContain(">What to do now</h2>");
    expect((await findSeenPulls(place)).numbers).toEqual([1, 2, 3, 4, 5]);
  });
});

describe("what is solved since then is marked on every page", () => {
  const MARKS = marksWith({
    pulls: { 1: { is: "merged" }, 2: { is: "closed" }, 3: { is: "replaced", by: 9 }, 4: { is: "open" } },
    problems: { "deps-jest-extended": { is: "solved", advice: "none" }, "debt-a": { is: "there", advice: "choose", solution: { kind: "rule", rule: "checks stay on" } } },
  });

  test("merged, closed, replaced and solved lose their advice, on the old and on the newest page", async () => {
    const { stateFolder, addShift, pageOf, place } = await setUpNights();
    const plain = await pageOf(0);
    await saveMarks(stateFolder, MARKS);
    await writeReport(place);
    const newest = await pageOf(0);
    await addShift(24);
    const old = await pageOf(0);
    for (const page of [newest, old]) {
      expect(page).toContain("4 of the 7 things in this report are solved since then.");
      for (const [number, words] of [[1, "Already merged, nothing to do."], [2, "Closed, nothing to do."], [3, "Replaced by pull request 9."]] as const) {
        expect(card(page, number)).toContain(words);
        expect(card(page, number)).not.toContain('class="button"');
        expect(card(page, number)).toContain(`href="https://github.com/owner/target/pull/${number}" rel="noreferrer">Pull request ${number}</a>`);
      }
      expect(card(page, 3)).toContain('href="https://github.com/owner/target/pull/9"');
      expect(card(page, 4)).toContain('class="button"');
      expect(card(page, 4)).not.toContain("Not checked again");
      expect(card(page, 5)).toContain("Not checked again.");
      expect(page).toContain("<li>Merge pull request 4, then 5.</li>");
      expect(page).toContain("<li>Decide about the suggested solution under &quot;Not solved, and what could help&quot;.</li>");
      expect(page).toContain("Checked last at ");
      const text = section(page);
      expect(text).toContain("Already solved, nothing to do.");
      expect(text).not.toContain("Update both packages");
      expect(text.split(APPROVE)).toHaveLength(2);
      // What happened that night stays. Only the solution that waits for an answer now counts as something that needs the reader.
      const partOf = (text: string, mark: string) => text.split(mark)[1]!.split(/<\/(?:p|ul)>/)[0]!;
      expect(partOf(page, 'class="answer"')).toBe(partOf(plain, 'class="answer"').replace(" and nothing was merged", ", 1 suggested solution waits for your answer and nothing was merged"));
      expect(partOf(page, 'class="boxes"')).toBe(partOf(plain, 'class="boxes"').replace("None needs you", "1 needs you"));
    }
  });

  test("a problem that came back loses its mark, and one that is solved needs no command", async () => {
    const { stateFolder, pageOf, place } = await setUpNights([JEST]);
    await saveMarks(stateFolder, marksWith({ problems: { "deps-jest-extended": { is: "solved", advice: "none" } } }));
    await writeReport(place);
    const solved = await pageOf(0);
    expect(solved).toContain("The one thing in this report is solved since then.");
    expect(solved).not.toContain(APPROVE);
    expect(solved).toContain("<li>Nothing. No pull request and no saved job needs you.</li>");
    await saveMarks(stateFolder, marksWith({ problems: { "deps-jest-extended": { is: "there", advice: "choose", solution: PAIR } } }));
    await writeReport(place);
    const back = await pageOf(0);
    expect(back).not.toContain("solved since then");
    expect(section(back)).toContain("Update both packages in one change: jest-extended from 4.0.2 to 7.0.0 and typescript from 4.9.5 to 5.9.3.");
    expect(section(back)).toContain(APPROVE);
  });

  test("the marks come from the services once for each thing, also for jobs whose saved state is gone, and stay without internet", async () => {
    const { stateFolder, runsFolder, addShift } = await setUpNights();
    await addShift(24);
    const checkpoints = createFileCheckpointStore(stateFolder);
    const replacing = { ...job("debt-2-r2"), replaces: { jobId: "debt-2", number: 2, url: "u", baseCommit: "b" } };
    await checkpoints.save({ version: 1, job: replacing, checkpoint: { state: { nodes: { log: { content: ready(replacing, 9) } } } } as unknown as JobRecord["checkpoint"] });
    const world = createWorld({ pulls: { 1: { isOpen: false, isMerged: true }, 2: { isOpen: false }, 3: { isOpen: false }, 70: {} } });
    const helper = await setUpSolutions(await checkpoints.list(), world);
    // The seen numbers stand for old facts of jobs that are in no saved state any more.
    const seen = await findSeenPulls({ runsFolder });
    const marks = await helper.start().refresh({ numbers: [...seen.numbers, 70], replaced: new Map([[3, 8]]) });
    expect(marks.pulls).toMatchObject({ 1: { is: "merged" }, 2: { is: "replaced", by: 9 }, 3: { is: "replaced", by: 8 }, 4: { is: "open" }, 70: { is: "open" } });
    expect(marks.problems).toMatchObject({ "deps-jest-extended": { is: "there", advice: "choose", solution: PAIR }, "debt-a": { is: "there", advice: "choose" } });
    const reads = helper.world.asked.filter((line) => line.startsWith("read "));
    expect(new Set(reads).size).toBe(reads.length);

    Object.assign(helper.world, { isGitHubAway: true, base: undefined, isNpmAway: true, asked: [] });
    const later = await helper.start().refresh(seen);
    expect(later.checkedAt).toBe(marks.checkedAt);
    expect(later.pulls).toMatchObject({ 1: { is: "merged" }, 2: { is: "replaced", by: 9, isOld: true }, 4: { is: "open", isOld: true } });
    expect(later.problems["deps-jest-extended"]).toMatchObject({ is: "there", advice: "choose", solution: PAIR, isOld: true });
    // Once GitHub does not answer, it is not asked about every other pull request.
    expect(helper.world.asked.filter((line) => line.startsWith("read ") || line === "list")).toEqual(["list"]);

    // A closed pull request can be opened again, and then loses its mark.
    Object.assign(helper.world, { isGitHubAway: false, base: "base-1", isNpmAway: false, pulls: {} });
    expect((await helper.start().refresh(seen)).pulls).toMatchObject({ 1: { is: "merged" }, 3: { is: "open" } });
  });

  test("a check that did not reach everything says so, and old marks say that they are old", async () => {
    const { stateFolder, pageOf, place } = await setUpNights();
    await saveMarks(stateFolder, marksWith({ triedAt: "2026-12-23T19:00:00.000Z", pulls: { 1: { is: "closed", isOld: true } }, problems: { "deps-jest-extended": { is: "solved", advice: "none", isOld: true } } }));
    await writeReport(place);
    const page = await pageOf(0);
    expect(page).toContain("did not reach everything, so some of this is only what was known last.");
    expect(card(page, 1)).toContain("Closed, nothing to do. Not checked again.");
    expect(section(page)).toContain("Already solved, nothing to do. Not checked again.");
    await saveMarks(stateFolder, marksWith({ checkedAt: null }));
    await writeReport(place);
    expect(await pageOf(0)).toContain("It has not been checked yet what changed since then.");
  });

  test("a marks file that is broken counts as no check", async () => {
    const { stateFolder, pageOf, place } = await setUpNights();
    const file = path.join(stateFolder, "marks.json");
    const good = marksWith({ pulls: { 1: { is: "merged" } } });
    for (const broken of ["{", "[]", JSON.stringify({ ...good, pulls: { 1: { is: "gone" } } }), JSON.stringify({ ...good, problems: { a: { is: "there", advice: "run this" } } }), JSON.stringify({ ...good, triedAt: "x" })]) {
      await writeFile(file, broken);
      expect(await readMarks(stateFolder)).toBeUndefined();
    }
    await writeReport(place);
    expect(card(await pageOf(0), 1)).toContain('class="button"');
  });
});

describe("the section for what was not solved", () => {
  test("is on the page and in report.md, right after the steps, with the command once", async () => {
    const { stateFolder, pageOf, place, read } = await setUpNights([JEST, refused(DEBT), { ...failed(job("debt-odd"), `${PERSON_DECIDES}choose`) }]);
    await saveMarks(stateFolder, marksWith({
      problems: {
        "deps-jest-extended": { is: "there", advice: "choose", solution: PAIR }, "debt-a": { is: "there", advice: "choose", solution: { kind: "rule", rule: "checks stay on" } },
        "debt-odd": { is: "not known", advice: "none" },
      },
    }));
    const markdown = await read();
    await writeReport(place);
    const page = await pageOf(0);
    expect([...page.matchAll(/<h2[^>]*>([^<]*)<\/h2>/g)].map(([, name]) => name).slice(0, 3)).toEqual(["What to do now", "Not solved, and what could help", "The open pull requests"]);
    for (const text of [visibleText(section(page)), markdown.split("## Not solved, and what could help")[1]!.split("\n## ")[0]!]) {
      expect(text.split(APPROVE)).toHaveLength(2);
      for (const words of [
        "It needs typescript 5.0.0 or newer", "Suggested solution: Update both packages in one change", "What could go wrong: Both are major updates",
        "type checking, tests and checks must stay switched on", "To apply it, run the approve command.", "No safe solution is known. A person has to do this by hand.",
      ]) {
        expect(text).toContain(words);
      }
    }
    expect(markdown).toContain('Decide about the 2 suggested solutions under "Not solved, and what could help".');
    expect(markdown.indexOf("## Not solved")).toBeLessThan(markdown.indexOf("## At a glance"));
  });

  test("open solutions and undone changes count as needing the reader, in the headline, the box, the section and the list of shifts", async () => {
    const { stateFolder, runsFolder, addShift, pageOf, place, read } = await setUpNights([JEST, refused(DEBT)]);
    const problems: Marks["problems"] = {
      "deps-jest-extended": { is: "there", advice: "choose", solution: PAIR }, "debt-a": { is: "there", advice: "choose", solution: { kind: "rule", rule: "checks stay on" } },
    };
    await saveMarks(stateFolder, marksWith({ problems }));
    const answer = "No pull request waits for you, 2 suggested solutions wait for your answer and nothing was merged.";
    expect(await read()).toContain(answer);
    const page = visibleText(await pageOf(0));
    expect(page).toContain("2 Went wrong or took a wait. 2 need you");
    expect(page).toContain("2 things went wrong or took a wait. Of these, 2 need you.");
    expect(page).toContain(answer);
    expect(await readFile(path.join(runsFolder, "index.html"), "utf8")).toContain(answer);

    const undone = [{
      key: "k", title: "Update a from 1.0.0 to 1.1.0", what: "Updates the package a.", link: `https://github.com/owner/target/commit/${"a".repeat(40)}`, at: TIME, isSure: true, advice: "choose" as const,
    }];
    await saveMarks(stateFolder, marksWith({ problems, undone }));
    await writeReport(place);
    const asked = visibleText(await pageOf(0));
    expect(asked).toContain("1 undone change waits for your answer");
    expect(asked).toContain("2 Went wrong or took a wait. 2 need you. 1 undone change needs you too");
    expect(asked).toContain("You undid this change on ");
    // Only the newest page asks, because the question is about now.
    await addShift(24);
    expect(await pageOf(0)).not.toContain("Changes that you undid");
    expect(await pageOf(1)).toContain("Changes that you undid");
  });

  test("is left out if there is nothing, and says without a check only what code knows", async () => {
    expect(section(await (await setUpNights([ready(job("debt-1"), 1)])).pageOf(0))).toBe("");
    const { pageOf } = await setUpNights([JEST, failed(job("debt-odd"), "The tests failed.\n\nx")]);
    expect(section(await pageOf(0))).toContain("It has not been checked yet whether there is a safe solution.");
    expect(section(await pageOf(0))).toContain("No safe solution is known.");
    expect(await pageOf(0)).not.toContain(APPROVE);
  });

  test.each([
    [{ is: "working", advice: "none" }, "NightShift is working on this again."],
    [{ is: "pull", pull: 38, advice: "none" }, "Pull request 38 solves it once you merge it."],
    [{ is: "closed", advice: "none" }, "A person closed the pull request for this work"],
    [{ is: "newer", advice: "none" }, "There is a newer version of this package now"],
    [{ is: "there", advice: "approved", solution: PAIR }, "You approved this solution. It is used in the next shift."],
    [{ is: "there", advice: "refused", solution: PAIR }, "You said no to this solution, so it is not used."],
    [{ is: "there", advice: "none", hasFailed: true }, "The solution that you approved did not work, so it is not offered again. No safe solution is known."],
    [{ is: "there", advice: "retry" }, "NightShift tries this work again by itself."],
    [{ is: "not known", advice: "not known" }, "It could not be checked whether there is a safe solution. Not checked again."],
  ] as const)("a mark %j says %s", async (mark, words) => {
    const { stateFolder, pageOf, place } = await setUpNights([JEST]);
    await saveMarks(stateFolder, marksWith({ problems: { "deps-jest-extended": mark as Marks["problems"][string] } }));
    await writeReport(place);
    expect(section(await pageOf(0))).toContain(words);
    expect(await pageOf(0)).not.toContain(APPROVE);
  });

  test("a pull request from an approved solution says so on its card and in report.md", async () => {
    const state = ready({ ...job("debt-1-r2"), mayMergeAlone: false, approved: { key: "k", solution: { kind: "rule", rule: "solve it" } } }, 1);
    const { pageOf, read } = await setUpNights([state]);
    expect(card(await pageOf(0), 1)).toContain("It was made from a solution that you approved.");
    expect(await read()).toContain(", made from a solution that you approved");
  });
});

test("the approvals of a shift can be made from its own files", async () => {
  const { stateFolder } = await setUpNights();
  const approvals = createApprovals({
    checkpoints: createFileCheckpointStore(stateFolder), choices: createChoices(stateFolder), stateFolder, githubRepo: "owner/target", testTimeLimitSeconds: 600, now: () => at(0), log: { write: async () => {} },
    look: () => ({
      base: async () => "b", standing: async () => "there", direct: async () => undefined, releases: async () => [], debtJob: async () => undefined,
      pull: async () => Promise.reject(new Error("away")), pullsOfPeople: async () => [], history: async () => Promise.reject(new Error("away")),
    }),
  });
  expect((await approvals.list()).open.map(({ state }) => state.job.id)).toEqual(["debt-a"]);
});
