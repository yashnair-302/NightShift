/* The section "Merged by NightShift" and the merge limits. No program is started. */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { describeLimits, isSmall } from "../src/diff.ts";
import type { Git } from "../src/git.ts";
import type { JobState } from "../src/job.ts";
import { spokenTime } from "../src/local-time.ts";
import { saveMarks, type PullMark } from "../src/marks.ts";
import { mergesFrom, tellMerge } from "../src/merged.ts";
import { writeReport } from "../src/night-report.ts";
import { createPullRequests } from "../src/pull-requests.ts";
import { simplify } from "../src/simple-words.ts";
import { at, fakeGit, job, ready, setUp, update } from "./night.ts";
import { visibleText } from "./page-words.ts";

const hex = (digit: string): string => digit.repeat(40);
const done = (id: string, number: number, mergeCommit: string | null, changes: Partial<JobState> = {}): JobState => ready(job(id, { package: update(id) }), number, {
  outcome: "merged", parkReason: null, mergeCommit, baseCommit: hex("1"), commit: hex("2"), resetTo: hex("2"), ...changes,
});
const numstat = (files: string[]): Git => async (args, options) => (args.includes("--numstat") ? files.map((file) => `${file}\0`).join("") : fakeGit()(args, options));

async function build(states: JobState[], git: Git, pulls: Record<string, PullMark> = {}) {
  const lines = states.map((state) => [30, { jobId: state.job.id, step: "merge", event: "finished" }] as [number, object]);
  const { place, folder } = await setUp({ states, lines }, git);
  const time = at(60).toISOString();
  await saveMarks(place.stateFolder, { version: 1, checkedAt: time, triedAt: time, base: null, pulls, problems: {} });
  expect((await writeReport(place)).problems).toEqual([]);
  const [page, markdown] = await Promise.all(["report.html", "report.md"].map((name) => readFile(path.join(folder, name), "utf8"))) as [string, string];
  const section = page.split(">Merged by NightShift</h2>")[1]?.split("<h2")[0] ?? "";
  return { page, section, text: visibleText(section), markdown: markdown.split("## Merged by NightShift")[1]?.split("\n## ")[0] ?? "" };
}

describe("the section", () => {
  test("tells what changed, when, in which files, how to see it and how to undo it, right after the steps", async () => {
    const files = ["1\t1\tpackage.json", "-\t-\tlogo.png", ...Array.from({ length: 10 }, (_, index) => `${index}\t2\tsrc/file-${index}.ts`)];
    const { page, text, section, markdown } = await build([done("a", 7, hex("a"))], numstat(files));
    expect([...page.matchAll(/<h2[^>]*>([^<]*)<\/h2>/g)].map(([, name]) => name).slice(0, 2)).toEqual(["What to do now", "Merged by NightShift"]);
    for (const words of [
      "Updates the package a from 1.0.0 to 1.1.0.", `Merged on ${spokenTime(at(30).toISOString())}.`, "package.json: 1 line added, 1 removed", "logo.png: not a text file", "and 2 more",
      "How to undo it: Open the pull request and press Revert at the bottom, then merge the pull request that GitHub makes from it.", `git revert ${hex("a")}`,
    ]) {
      expect(text).toContain(words);
      expect(markdown.replaceAll("\\", "")).toContain(words);
    }
    expect(text).not.toContain("file-9");
    expect(section).toContain(`href="https://github.com/owner/target/commit/${hex("a")}" rel="noreferrer">See exactly what changed</a>`);
    expect(section).toContain(`rel="noreferrer">${"a".repeat(7)}</a>`);
    expect(markdown).toContain(`[See exactly what changed](https://github.com/owner/target/commit/${hex("a")})`);
  });

  test("is left out without a merge, also if only a person merged something", async () => {
    expect((await build([], fakeGit())).page).not.toContain("Merged by NightShift");
    const byPerson = done("a", 7, hex("a"), { checks: { gate: "not waited for, because it was already merged" } });
    expect((await build([byPerson], fakeGit())).page).not.toContain("Merged by NightShift");
  });

  test("after a crash, only the text of the commit tells whose merge it was", async () => {
    const unsure = done("a", 7, hex("a"), { mergedBy: "not sure" });
    const git = (message: string): Git => async (args, options) => (args[0] === "log" ? message : fakeGit()(args, options));
    expect((await build([unsure], git(`Update a\n\nNightShift-Commit: ${hex("2")}\n`))).section).not.toBe("");
    expect((await build([unsure], git("Update a (#7)\n"))).section).toBe("");
  });

  test.each([null, "unknown", "abc1234"])("a merge whose commit is %s shows no id and no command", async (commit) => {
    const { text, section, markdown } = await build([done("a", 7, commit)], fakeGit());
    expect(text).toContain("Where exactly this change is in the project is not known.");
    expect(section).toContain('href="https://github.com/owner/target/pull/7"');
    expect(section + markdown).not.toMatch(/\/commit\/|git revert/);
  });

  test("names later merges in the same files, and marks one that was undone", async () => {
    const { text, markdown } = await build([done("a", 7, hex("a")), done("b", 8, hex("b"))], numstat(["1\t1\tpackage.json"]), {
      7: { is: "merged", commit: hex("a"), later: ["Update b from 1.0.0 to 1.1.0"] }, 8: { is: "merged", commit: hex("b"), undone: at(50).toISOString() },
    });
    for (const words of ["Undoing it may conflict, because the same files were changed again after it by: Update b from 1.0.0 to 1.1.0.", `Undone on ${spokenTime(at(50).toISOString())}`]) {
      expect(text).toContain(words);
      expect(markdown).toContain(words);
    }
    expect(text).not.toContain(`git revert ${hex("b")}`);
  });

  test("older saved facts give the same section without what they do not know", () => {
    const [merge] = mergesFrom([{ state: done("a", 7, hex("a")), link: "https://github.com/owner/target/pull/7" }]);
    expect(tellMerge(merge!, undefined)).toMatchObject({ files: [], why: expect.stringContaining("at a time that is not known"), commit: { short: "a".repeat(7) } });
  });
});

describe("the limits", () => {
  const size = (files: number, lines: number, binaryFiles: string[] = []) => ({ files, added: lines, removed: 0, binaryFiles });

  test("null means none, a number counts as before, and a binary file is never small", () => {
    const none = { maxMergeFiles: null, maxMergeLines: null };
    expect([isSmall(size(900, 90_000), none), isSmall(size(1, 1, ["a.png"]), none)]).toEqual([true, false]);
    const two = { maxMergeFiles: 2, maxMergeLines: 60 };
    expect([isSmall(size(2, 60), two), isSmall(size(3, 1), two), isSmall(size(1, 61), two)]).toEqual([true, false, false]);
    expect([describeLimits(none), describeLimits(two), describeLimits({ maxMergeFiles: null, maxMergeLines: 1 })]).toEqual([undefined, "2 files and 60 changed lines", "1 changed line"]);
  });

  test.each([
    [size(40, 5_000), null, undefined],
    [size(1, 1, ["logo.png"]), null, "a file that is not text was changed, so nobody can see what changed in it: logo.png"],
    [size(40, 5_000), 2, "the change is over the size limit of 2 files and 60 changed lines"],
  ])("a change of %j with the limit %s", async (changeSize, files, reason) => {
    const merges: number[] = [];
    const pull = (isMerged: boolean) => ({
      number: 1, url: "u", isOpen: !isMerged, isMerged, isDraft: false, mergeable: true, baseRepo: "owner/target", baseBranch: "master", headRepo: "owner/target",
      headBranch: "nightshift/a", headCommit: "c", mergeCommit: isMerged ? hex("a") : null, body: "",
    });
    const pulls = createPullRequests({
      github: { read: async () => pull(merges.length > 0), merge: async () => void merges.push(1) } as never,
      remote: { headOf: async () => undefined } as never,
      changes: { size: async () => changeSize, forbidden: async () => undefined } as never,
      waitForGate: async () => ({ passed: true, newIssues: { total: 0, issues: [] } }), readAutoMerge: async () => true, patiently: (work) => work(),
      githubRepo: "owner/target", baseBranch: "master", limits: { maxMergeFiles: files, maxMergeLines: files === null ? null : 60 }, gateTimeLimitSeconds: 1, authorEmail: "a@b",
    });
    const result = await pulls.merge({
      job: job("a"), worktreePath: "", baseCommit: "b", commit: "c", checks: {}, reviews: [{ attempt: 1, commit: "c", verdict: "approve", reason: "r", advice: "", facts: [] }],
    }, 1);
    expect(result).toMatchObject(reason === undefined ? { status: "merged", mergeCommit: hex("a") } : { status: "parked", reason });
    expect(simplify(reason, "pull request")).not.toContain("logo");
  });
});
