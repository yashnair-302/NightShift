/* How the report, the page and the issue tell about groups, newer versions and old worktrees. */
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { groupJob } from "../src/groups.ts";
import { initialState, PERSON_DECIDES, type Job, type JobState } from "../src/job.ts";
import { writeDashboard, writeReport } from "../src/night-report.ts";
import { writeIssue } from "../src/report-issue.ts";
import { reporterData } from "../src/reporter.ts";
import { stepsToTake } from "../src/sentences.ts";
import { job, openReport, ready, setUp, update, type Night } from "./night.ts";
import { expectSimple } from "./page-words.ts";

const groupOf = (...names: string[]): Job => groupJob(names.map((name) => job(`deps-${name}`, { package: update(name) })));
const VERSIONS = "a from 1.0.0 to 1.1.0, b from 1.0.0 to 1.1.0 and c from 1.0.0 to 1.1.0";
const GROUP = groupOf("a", "b", "c");

async function build(night: Night) {
  const { place, folder } = await setUp(night);
  const { facts, file, problems } = await writeReport(place);
  expect(problems).toEqual([]);
  const texts = { page: await readFile(path.join(folder, "report.html"), "utf8"), markdown: await readFile(file, "utf8"), issue: writeIssue(facts) };
  expectSimple(texts.page);
  return { place, folder, facts, ...texts, all: Object.values(texts), simple: [texts.page.replaceAll("&#39;", "'"), texts.issue] };
}

test("an open group is listed with every package and both versions, in all three places", async () => {
  const state = ready(GROUP, 1);
  const { all, facts } = await build({ states: [state], recheck: [openReport(state)] });
  for (const text of all) {
    expect(text).toContain(VERSIONS);
    expect(text).not.toContain("Groups that were split up");
  }
  expect(facts.open[0]).toMatchObject({ group: "ready", reasons: [] });
  expect(facts.open[0]!.job).not.toHaveProperty("instructions");
});

test("a group that was split up is told with its reason and its packages, and is no decision for the reader", async () => {
  const why = `${PERSON_DECIDES}a needs a license`;
  const state: JobState = { ...initialState(GROUP), outcome: "parked", parkReason: why };
  const packages = ["a", "b", "c"].map((name) => ({ name, from: "1.0.0", to: "1.1.0" }));
  const news = (changes: object) => ({ jobId: "rebuild", step: "rebuild", event: "split", data: { outcome: "split", jobId: GROUP.id, title: GROUP.title, packages, why, ...changes } }) as const;
  const { all, simple, facts, page, markdown } = await build({
    states: [state],
    lines: [[5, news({})], [6, news({ jobId: "deps-group-2", number: 7, why: "The tests failed." })], [7, news({ jobId: "deps-group-3", number: 8, outcome: "kept", why: "a person pushed to it" })]],
  });
  for (const text of all) {
    expect(text).toContain("Groups that were split up");
    expect(text).toContain("https://github.com/owner/target/pull/7");
  }
  expect(markdown).toContain(`Why: ${PERSON_DECIDES}a needs a license. It had no pull request. It held ${VERSIONS}.`);
  expect(markdown).toContain("Why: The tests failed. Its pull request was closed first.");
  expect(markdown).toContain("so its pull request stays open: a person pushed to it.");
  for (const text of simple) {
    expect(text).toContain(`An AI helper says that this needs a decision from you, so no second try was made. Its reason is in report.md. It had no pull request. It held ${VERSIONS}.`);
    expect(text).toContain("Some of the project's own tests failed with this change, so it was not used. Its pull request was closed first.");
    expect(text).toContain("so its pull request stays open. Someone changed this pull request, so NightShift left it alone.");
    expect(text).not.toContain("a needs a license");
  }
  expect(page).toContain("There is no pull request with all of these packages. NightShift goes on with them");
  expect(markdown).toContain("Parked without a pull request");
  expect(stepsToTake(facts)).toEqual(["Nothing. No pull request and no saved job needs you."]);
  expect(JSON.parse(reporterData(facts))).toMatchObject({ groupsOfUpdatesSplitUp: 2, parkedThatNeedAPersonsDecision: 0 });
});

test("a pull request that a newer version replaced, or should have, is told apart from a conflict", async () => {
  const news = (number: number, data: object) => [number, { jobId: "rebuild", step: "rebuild", event: "rebuild", data: { number, jobId: `deps-${number}`, newJobId: `deps-${number}-r2`, because: "newer version", ...data } }] as const;
  const lines = [
    news(1, { outcome: "replaced", newNumber: 9 }), news(2, { outcome: "planned" }), news(3, { outcome: "kept", why: "The SonarQube quality gate failed." }), news(4, { outcome: "left", why: "a person pushed to it" }),
    news(5, { outcome: "replaced", newNumber: 10, because: undefined }),
  ].map(([minute, entry]): [number, typeof entry] => [minute, entry]);
  const { simple, markdown, facts } = await build({ lines });
  for (const words of [
    ", which updates to a newer version, and closed", "updates to that one and has not finished, so this one stays open",
    "updates to a newer version, but this one stays open: The SonarQube quality gate failed.", "but it was not replaced: a person pushed to it", " and closed",
  ]) {
    expect(markdown).toContain(words);
  }
  for (const text of simple) {
    for (const words of [
      ", which updates to a newer version, and closed", "The update to that one has not finished, so this one stays open.",
      ", although there is a newer version. SonarQube's quality check did not accept the change.",
      "but it was not replaced. Someone changed this pull request, so NightShift left it alone.", " and closed",
    ]) {
      expect(text).toContain(words);
    }
  }
  expect(JSON.parse(reporterData(facts))).toMatchObject({ outdatedPullRequestsReplaced: 1, conflictingPullRequestsReplaced: 1 });
});

test("the older of two open pull requests says that the other one updates to a newer version", async () => {
  const old = ready(job("deps-a", { package: update("a") }), 1);
  const newer = ready(job("deps-a-r2", { package: update("a", { to: "1.2.0" }), replaces: { jobId: "deps-a", number: 1, url: "u", baseCommit: "b", because: "newer version" } }), 2);
  const { page } = await build({ states: [old, newer], recheck: [openReport(old), openReport(newer)] });
  expect(page).toContain("You can close it. Pull request 2 updates to a newer version and is ready to merge.");
});

test("a worktree that could not be removed is told with its reason", async () => {
  const detail = "the worktree of job debt-a was left: it holds uncommitted work: notes.txt";
  const { simple, markdown, facts } = await build({ lines: [[1, { jobId: "worktrees", step: "worktrees", event: "failed", detail }]] });
  expect(facts.troubles).toMatchObject([{ kind: "worktree", text: detail }]);
  expect(markdown).toContain(detail);
  expect(markdown).toContain("An old job's worktree is still there.");
  for (const text of simple) {
    expect(text).toContain("An old working copy of the project could not be removed.");
    expect(text).not.toContain("notes.txt");
  }
});

test("facts from before there were groups still give their page", async () => {
  const state = ready(job("debt-a"), 1);
  const { place, folder, page } = await build({ states: [state], recheck: [openReport(state)], lines: [[0, {}]] });
  const file = path.join(folder, "facts.json");
  const saved = JSON.parse(await readFile(file, "utf8")) as { facts: Record<string, unknown> };
  delete saved.facts["splits"];
  await writeFile(file, JSON.stringify(saved));
  await rm(place.stateFolder, { recursive: true });
  expect((await writeDashboard(place)).problems).toEqual([]);
  expect(await readFile(path.join(folder, "report.html"), "utf8")).toBe(page);
});
