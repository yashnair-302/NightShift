/* What happens to a change that a person undid: it is asked about, and never made again without a yes. Without git and without any service. */
import { describe, expect, test } from "vitest";
import { runApprove } from "../src/approve.ts";
import type { Job, JobState } from "../src/job.ts";
import { createSummaries } from "../src/summary.ts";
import { finished, found, packageJob, ready, setUp as setUpRebuilds, update } from "./rebuild-setup.ts";
import { conflict, DEBT, failed, jestExtended, person, setUpSolutions, tsJest, updateJob } from "./solution-setup.ts";

const hex = (digit: string): string => digit.repeat(40);
const JOB: Job = updateJob(tsJest);
const merged = (job: Job, number: number, commit: string): JobState => ready(job, number, { outcome: "merged", mergeCommit: commit, parkReason: null });
const AT = "2026-12-23T10:00:00+00:00";
const UNDONE = { reverts: [{ commit: hex("b"), at: AT, undoes: hex("a") }] };
const ONE = [merged(JOB, 7, hex("a"))];

async function answer(choice: string, states = ONE, world: Parameters<typeof setUpSolutions>[1] = UNDONE) {
  const set = await setUpSolutions(states, world);
  const lines: string[] = [];
  const starts: number[] = [];
  await runApprove({ approvals: set.approvals, terminal: person(choice, "yes"), isShiftRunning: false, say: (line) => void lines.push(line), start: async (keys) => { starts.push(keys.length); return []; } });
  return { ...set, lines, starts, open: async () => (await set.start().list()).open, plan: () => set.start().plan("base-1") };
}

describe("an undone change is asked about", () => {
  test("with what it changes, the undone commit and the four choices", async () => {
    const { lines } = await answer("3");
    const text = lines.join("\n");
    for (const words of [
      "Question 1 of 1: Update ts-jest from 29.1.1 to 29.4.15", "You undid this change on 23 December 2026. Do you want to apply it again?",
      "What it changes: Updates the package ts-jest from 29.1.1 to 29.4.15.", `The change that was undone: https://github.com/owner/target/commit/${hex("a")}`,
      "1 solve it now, 2 solve it in the next shift, 3 decide later, 4 no",
    ]) {
      expect(text).toContain(words);
    }
    expect(text).not.toContain("The problem:");
  });

  test("now and next become one job that waits for a person, and only once", async () => {
    for (const [choice, started] of [["1", 1], ["2", 0]] as const) {
      const { plan, starts, records, open } = await answer(choice);
      expect(starts).toHaveLength(started);
      const { jobs } = await plan();
      expect(jobs).toMatchObject([{ id: "deps-ts-jest-r2", mayMergeAlone: false, repeats: { jobId: JOB.id }, approved: { solution: { kind: "again", undo: hex("b") } }, package: { to: "29.4.15" } }]);
      records.push(finished(ready(jobs[0]!, 8)));
      expect((await plan()).jobs).toEqual([]);
      expect(await open()).toEqual([]);
    }
  });

  test("later asks again, and a no holds for good, also on a new base commit", async () => {
    const later = await answer("3");
    expect(await later.open()).toHaveLength(1);
    expect((await later.plan()).jobs).toEqual([]);
    const no = await answer("4");
    no.world.base = "base-2";
    no.world.analysed = "base-2";
    expect(await no.open()).toEqual([]);
    expect((await no.start().refresh()).undone).toBeUndefined();
    expect((await no.plan()).jobs).toEqual([]);
    // It stays blocked all the same.
    expect(await no.start().undone("base-2")).toMatchObject([{ job: { id: JOB.id } }]);
  });

  test("a second undo after a yes is a new question", async () => {
    const { plan, records, world, open, start } = await answer("2");
    const [again] = (await plan()).jobs;
    records.push(finished(ready(again!, 8)));
    Object.assign(world, { pulls: { 8: { isOpen: false, isMerged: true, mergeCommit: hex("c") } } });
    expect(await open()).toEqual([]);
    world.reverts.push({ commit: hex("d"), at: AT, undoes: hex("c") });
    expect(await open()).toMatchObject([{ solution: { undo: hex("d") }, state: { job: { id: again!.id } } }]);
    expect(await start().undone("base-1")).toHaveLength(1);
  });

  test("a newer version is work of its own, and nothing is asked about the old one", async () => {
    const newer = updateJob({ ...tsJest, to: "29.5.0" });
    const { open } = await answer("3", [...ONE, ready({ ...newer, id: "deps-newer" }, 9)]);
    expect(await open()).toEqual([]);
  });

  test("a problem that is gone needs no answer, and one commit that only claims to undo it is told as unsure", async () => {
    const gone = await answer("3", ONE, { ...UNDONE, versions: { "ts-jest": "29.4.15" } });
    expect(await gone.open()).toEqual([]);
    const unsure = await answer("3", ONE, { reverts: [{ ...UNDONE.reverts[0]!, isOpposite: false }] });
    expect(unsure.lines.join("\n")).toContain("This change may have been undone on 23 December 2026.");
    expect((await unsure.start().refresh()).pulls[7]).toEqual({ is: "merged", commit: hex("a") });
  });

  test("each package of an undone group has its own question, and an issue in a file too", async () => {
    const group: Job = { id: "deps-group", title: "g", instructions: "", package: { kind: "group", packages: [tsJest, { ...jestExtended, level: "minor" }] } };
    const { open, start, choices, approvals } = await answer("3", [merged(group, 7, hex("a")), merged(DEBT, 8, hex("c"))], {
      reverts: [...UNDONE.reverts, { commit: hex("d"), at: AT, undoes: hex("c") }],
    });
    const all = await open();
    expect(all.map(({ undone }) => undone!.title)).toEqual(["Fix what SonarQube found in src/a.ts", "Update ts-jest from 29.1.1 to 29.4.15", "Update jest-extended from 4.0.2 to 7.0.0"]);
    for (const one of all.slice(1)) {
      await approvals.save(one, "next");
    }
    expect((await choices.read()).damaged).toBe(0);
    const { jobs } = await start().plan("base-1");
    expect(jobs).toHaveLength(2);
    expect(new Set(jobs.map(({ id }) => id)).size).toBe(2);
  });

  test("without internet the last known question and mark stay", async () => {
    const { start, world } = await answer("3");
    const before = await start().refresh();
    expect(before.pulls[7]).toEqual({ is: "merged", commit: hex("a"), undone: AT });
    expect(before.undone).toMatchObject([{ advice: "choose", isSure: true }]);
    Object.assign(world, { base: undefined, isGitHubAway: true });
    const after = await start().refresh();
    expect([after.pulls[7], after.undone]).toEqual([before.pulls[7], before.undone]);
  });

  test("it is not counted as work that the crew could not solve", async () => {
    const { start } = await answer("3", [...ONE, failed(updateJob(jestExtended), conflict())]);
    expect(Object.keys((await start().refresh()).problems)).toEqual(["deps-jest-extended"]);
  });
});

describe("the plan of a shift", () => {
  const OLD = packageJob("deps-left-pad-1-3-0", "1.3.0");
  const undone = async () => [{ job: OLD, at: AT }];
  const nothing = { plan: async () => ({ jobs: [], holding: [], waiting: [] }), remake: async () => "unknown" as const, undone };

  test("leaves the scouts' job for an undone change out, and says why", async () => {
    const { rebuilds } = await setUpRebuilds([finished(merged(OLD, 1, "merge-1"))], {}, { merges: { "base-2": ["merge-1"] }, options: { approvals: nothing, groupSmallUpdates: true } });
    const other = packageJob("deps-other", "2.0.0", "other");
    const plan = await rebuilds.plan("base-2", found({}, { jobs: [OLD, other] }));
    expect(plan.jobs.map(({ id }) => id)).not.toContain("deps-left-pad-1-3-0-r2");
    expect([...plan.covered]).toContain(OLD.id);
    expect(plan.neverAgain).toEqual([{ id: OLD.id, title: OLD.title, why: expect.stringContaining("a person undid this change") }]);
  });

  test("makes it once after a yes, although the same work was merged before", async () => {
    const again: Job = { ...OLD, id: `${OLD.id}-r2`, mayMergeAlone: false, repeats: { jobId: OLD.id, baseCommit: "base-2" }, approved: { key: "k", solution: { kind: "again", undo: hex("b"), at: AT } } };
    const approvals = { ...nothing, plan: async () => ({ jobs: [again], holding: [], waiting: [] }) };
    const { rebuilds } = await setUpRebuilds([finished(merged(OLD, 1, "merge-1"))], {}, { merges: { "base-2": ["merge-1"] }, options: { approvals } });
    const { jobs, covered } = await rebuilds.plan("base-2", found({}, { jobs: [OLD] }));
    expect(jobs).toEqual([again]);
    expect([...covered]).toEqual([OLD.id]);
  });

  test("a newer version goes on by itself and knows that an earlier one was undone", async () => {
    const newer = packageJob("deps-left-pad-1-4-0", "1.4.0");
    const { rebuilds } = await setUpRebuilds([finished(merged(OLD, 1, "merge-1"))], {}, { merges: { "base-2": ["merge-1"] }, options: { approvals: nothing } });
    const { jobs, covered } = await rebuilds.plan("base-2", found({}, { jobs: [newer] }));
    expect(jobs).toEqual([{ ...newer, undone: { at: AT, version: "1.3.0" } }]);
    expect([...covered]).toEqual([newer.id]);
  });

  test("plans nothing if nobody can say what was undone", async () => {
    const { rebuilds } = await setUpRebuilds([], {}, { options: { approvals: { ...nothing, undone: async () => Promise.reject(new Error("git is away")) } } });
    await expect(rebuilds.plan("base-2", found({}, { jobs: [OLD] }))).rejects.toThrow("git is away");
  });
});

test("the pull request says that the change, or an earlier version, was undone before", async () => {
  const changes = {
    files: async () => [], patch: async () => "", read: async () => undefined, naming: async () => [], forbidden: async () => undefined,
    size: async () => ({ files: 3, added: 500, removed: 1, binaryFiles: [] }),
  };
  const write = (job: Job) => createSummaries({ changes, limits: { maxMergeFiles: null, maxMergeLines: null } }).write({ job, worktreePath: "", baseCommit: "a", commit: "b", checks: {} });
  const again = await write({ ...JOB, approved: { key: "k", solution: { kind: "again", undo: hex("b"), at: AT } } });
  expect(again).toContain("a person undid it on 23 December 2026. A person then asked for it again, so a person must merge it.");
  expect(again).not.toContain("which had failed before");
  expect(again).not.toMatch(/limit|Small|Large/);
  expect(await write({ ...JOB, package: update("1.4.0"), undone: { at: AT, version: "1.3.0" } })).toContain("An earlier version of this update, 1.3.0, was undone by a person on 23 December 2026.");
});
