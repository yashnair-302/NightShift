/*
 * fixtures/old-state was written by the code of commit 944e179, before a job could replace a pull request. It holds a
 * finished job with a pull request, a job that stopped at its push, the queue, the shift and its log and recheck.
 */
import { cp, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { createFileCheckpointStore } from "../src/checkpoint-store.ts";
import { runJob } from "../src/crew.ts";
import { readFlakyState } from "../src/flaky-check.ts";
import type { PullRequest } from "../src/github.ts";
import { writeReport } from "../src/night-report.ts";
import { watchPullRequests } from "../src/pull-request-watch.ts";
import { createFileQueue } from "../src/queue.ts";
import { createRebuilds } from "../src/rebuild.ts";
import { readShift } from "../src/shift-record.ts";
import { createFileStepLog } from "../src/step-log.ts";
import { fastClock } from "./fake-sonar.ts";
import { temporaryDirectory } from "./helpers.ts";
import { reportSettings } from "./night.ts";
import { expectSimple } from "./page-words.ts";
import { recordingPorts } from "./recording-ports.ts";

const DONE = "deps-left-pad-1-3-0-0123456789abcdef";
const STOPPED = "debt-typescript-s7773-a-ts-0123456789abcdef";
const PULL: PullRequest = {
  number: 1, url: "https://github.com/owner/target/pull/1", isOpen: true, isMerged: false, isDraft: false, mergeable: false,
  baseRepo: "owner/target", baseBranch: "master", headRepo: "owner/target", headBranch: `nightshift/${DONE}`, headCommit: "a".repeat(40), mergeCommit: null, body: "",
};

async function copyOldState() {
  const root = await temporaryDirectory();
  const source = fileURLToPath(new URL("./fixtures/old-state/", import.meta.url));
  await cp(path.join(source, "saved"), path.join(root, "state"), { recursive: true });
  await cp(path.join(source, "runs"), path.join(root, "runs"), { recursive: true });
  const stateFolder = path.join(root, "state");
  const clock = fastClock(Date.parse("2026-12-22T18:00:00Z"));
  const checkpoints = createFileCheckpointStore(stateFolder);
  const github = { read: async () => PULL, comments: async () => [], comment: async () => {}, close: async () => {} };
  const place = { githubRepo: "owner/target", baseBranch: "master" };
  return {
    root, stateFolder, checkpoints, github, place, clock,
    queue: createFileQueue({ file: path.join(stateFolder, "queue.json"), hasFinished: async () => false, clock }),
    log: createFileStepLog(path.join(root, "runs", "new")),
    contents: async () => Promise.all((await readdir(stateFolder)).toSorted((one, other) => Number(one > other) - Number(one < other))
      .map(async (name) => [name, await readFile(path.join(stateFolder, name), "utf8")])),
  };
}

test("the queue, the checkpoints, the pull requests and the shift of an earlier version load, and loading changes no file", async () => {
  const { root, stateFolder, checkpoints, queue, github, place, clock, log, contents } = await copyOldState();
  const before = await contents();

  expect((await queue.entries()).map(({ job, status }) => [job.id, status])).toEqual([[DONE, "finished"], [STOPPED, "running"], ["debt-held", "skipped"]]);
  expect((await queue.next())?.job.id).toBe(STOPPED);
  expect((await checkpoints.list()).map(({ job }) => job.id)).toEqual([STOPPED, DONE]);
  expect(await readShift(stateFolder)).toMatchObject({ finished: true });
  expect((await readFlakyState(path.join(stateFolder, "flaky-tests.json"))).counts).toEqual([]);

  const git = async (args: readonly string[]) => (args[0] === "merge-tree" ? "tree\n" : "tip\n");
  const { file, problems } = await writeReport({ settings: reportSettings(root), stateFolder, runsFolder: path.join(root, "runs"), git });
  expect(problems).toEqual([]);
  const text = await readFile(file, "utf8");
  const page = await readFile(path.join(path.dirname(file), "report.html"), "utf8");
  for (const words of ["1 change should not be merged yet, and", "nobody reviewed its newest version", "The size of the change and the kinds of files in it are not known.", "When NightShift worked is not known"]) {
    expect(page).toContain(words.replace(", and", " and"));
  }
  expectSimple(page);
  expect(text).toContain("it has a conflict with the base branch");
  expect(text).toContain("No flaky test check ran to its end: the log of this shift says nothing about such checks");
  expect(text).not.toContain("## Rebuilt pull requests");

  const rebuilds = createRebuilds({ checkpoints, github, place, patiently: (work) => work(), clock, log, file: path.join(stateFolder, "rebuilds.json"), contains: async () => false });
  await rebuilds.settle();
  const [old] = (await queue.entries()).filter(({ job }) => job.id === DONE).map(({ job }) => job);
  const { jobs } = await rebuilds.plan("a-new-base", { debt: undefined, deps: { jobs: [old!], skipped: [] } });
  expect(jobs).toMatchObject([{ id: `${DONE}-r2`, replaces: { jobId: DONE, number: 1 } }]);
  expect(await contents()).toEqual(before);

  const reports = await watchPullRequests({ checkpoints, github, place, readGate: async () => ({ passed: false, isFinal: true, reason: "none" }), patiently: (work) => work(), stateFolder, clock });
  expect(reports).toMatchObject([{ jobId: DONE, state: "open", hasConflict: true, holdsCheckedCommit: true }]);
});

test("a job that an earlier version left unfinished continues at the step where it stopped, without its earlier steps", async () => {
  const { checkpoints, queue, log } = await copyOldState();
  const calls: string[] = [];
  const running = (await queue.next())!.job;
  expect(await runJob(running, { ports: recordingPorts((call) => calls.push(call)), checkpoints, log })).toMatchObject({ finished: true, state: { outcome: "merged", attempt: 1 } });
  expect(calls).toEqual(["push", "babysit", "merge"]);
  await queue.finish(running.id, "merged");
  expect((await queue.entries()).map(({ status }) => status)).toEqual(["finished", "finished", "skipped"]);
});

test("a queue keeps what a rebuild replaces, and refuses one that is broken", async () => {
  const { queue, clock, root } = await copyOldState();
  const replaces = { jobId: DONE, number: 1, url: PULL.url, baseCommit: "b" };
  await queue.plan([{ id: `${DONE}-r2`, title: "t", instructions: "i", replaces }], []);
  expect((await queue.entries()).at(-1)?.job.replaces).toEqual(replaces);
  const packages = [{ kind: "update" as const, name: "a", from: "1.0.0", to: "1.1.0", range: "^1.0.0", level: "minor" as const, vulnerability: null, releasedAt: null }];
  const group = { id: "deps-group-1", title: "t", instructions: "i", package: { kind: "group" as const, packages }, replaces: { ...replaces, because: "newer version" as const }, earlierTry: { jobId: DONE, reason: "r", secondTry: "s" } };
  await queue.plan([group], []);
  expect((await queue.entries()).at(-1)?.job).toEqual(group);
  const broken = createFileQueue({ file: path.join(root, "queue.json"), hasFinished: async () => false, clock });
  await broken.plan([{ id: "x", title: "t", instructions: "i", replaces: { ...replaces, number: 1.5 } }], []);
  await expect(broken.entries()).rejects.toThrow("not a version 1 queue");
});
