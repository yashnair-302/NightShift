import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { runCli } from "../src/cli.ts";
import { startCrew } from "../src/crew.ts";
import type { Ports, Verdict } from "../src/ports.ts";
import { seamsFor, writeFakes } from "./fake-services.ts";
import { fastClock, issue, issuePage, stubSonar } from "./fake-sonar.ts";
import type { FakeGitHub, FakePull, RecordedCall } from "./fixtures/fake-gh.ts";
import { crewOptions, readLines } from "./helpers.ts";
import { allStubPorts } from "./stub-ports.ts";
import { createTarget, settingsFor } from "./target-repo.ts";

const OURS = "a".repeat(40);
const REJECTED = "b".repeat(40);
const THEIRS = "c".repeat(40);
const LIMIT = 60_000;

/** The pull request of job-<number>, as GitHub shows it now. */
const pull = (number: number, changes: Partial<FakePull> = {}, sha = OURS): FakePull => ({
  number, state: "open", merged_at: null, merge_commit_sha: null, mergeable: true, draft: false,
  html_url: `https://github.com/owner/target/pull/${number}`, title: "t", body: "b",
  base: { ref: "master", repo: { full_name: "owner/target" } },
  head: { ref: `nightshift/job-${number}`, sha, repo: { full_name: "owner/target" } },
  ...changes,
});

interface Now {
  pulls: FakePull[];
  /** How many finished jobs there are; job n has pull request n. */
  jobs: number;
  gates?: Record<string, string>;
  failures?: FakeGitHub["failures"];
  overrides?: Partial<Ports>;
}

async function setUp({ pulls, jobs, gates = {}, failures = [], overrides = {} }: Now) {
  const target = await createTarget();
  const print = vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => {
    print.mockRestore();
    errors.mockRestore();
  });
  const ports: Ports = { ...allStubPorts(), fixer: { fix: async () => ({ status: "committed", commit: OURS }) }, ...overrides };
  ports.pullRequests = {
    ...ports.pullRequests,
    publish: async ({ job }) => {
      const number = Number(job.id.split("-")[1]);
      return { status: "published", pullRequest: { number, url: `url-${number}` } };
    },
    merge: async () => ({ status: "parked", reason: "waits" }),
  };
  const list = Array.from({ length: jobs }, (_, index) => ({ id: `job-${index + 1}`, title: "Fix", instructions: "Fix it." }));
  await startCrew(list, crewOptions(target.root, ports));

  const services = await writeFakes(target.root, target.origin, { pulls, failures });
  const requests = stubSonar(({ path: address, query }) => {
    if (address === "api/project_pull_requests/list") {
      return { pullRequests: pulls.map(({ number, head }) => ({ key: String(number), commit: { sha: head.sha }, analysisDate: "today" })) };
    }
    return address === "api/issues/search"
      ? issuePage(query["pullRequest"] === "1" ? [issue("1", "a.ts")] : [])
      : { projectStatus: { status: gates[query["pullRequest"]!] ?? "OK", conditions: [] } };
  });
  const file = path.join(target.root, "settings.json");
  await writeFile(file, JSON.stringify(settingsFor(target)));
  const state = path.join(target.root, "state");
  const saved = async () => {
    const names = (await readdir(state)).filter((name) => name.startsWith("job-")).toSorted();
    return Promise.all(names.map((name) => readFile(path.join(state, name), "utf8")));
  };
  const clock = fastClock();
  return {
    clock, requests, saved, errors,
    babysit: () => runCli(["babysit", file], target.root, { ...seamsFor(services, ""), clock }),
    lines: () => print.mock.calls.map(([text]) => String(text)),
    output: async () => JSON.parse(await readFile(path.join(state, "pull-requests.json"), "utf8")) as { time: string; pullRequests: object[] },
    ghCalls: async () => (await readLines(path.join(services, "gh.jsonl"))).map((line) => (JSON.parse(line) as RecordedCall).args),
  };
}

test("babysit reports merged, closed, conflicting, moved and unreadable pull requests, and changes nothing", async () => {
  const { babysit, lines, output, saved, ghCalls, requests } = await setUp({
    jobs: 7,
    pulls: [
      pull(1),
      pull(2, { state: "closed", merged_at: "2026-12-22T01:00:00Z", merge_commit_sha: THEIRS }),
      pull(3, { state: "closed" }),
      pull(4, { mergeable: false }),
      pull(5, {}, THEIRS),
      // Number 6 does not exist, and number 7 is not ours.
      pull(7, { base: { ref: "master", repo: { full_name: "original/target" } } }),
    ],
    gates: { 4: "NONE", 5: "ERROR" },
  });
  const before = await saved();

  expect(await babysit()).toBe(1);
  const { time, pullRequests } = await output();
  expect(time).toBe("2026-12-21T18:00:00.000Z");
  expect(pullRequests).toMatchObject([
    { jobId: "job-1", number: 1, state: "open", hasConflict: false, holdsCheckedCommit: true, gate: "passed", newIssues: { total: 1 } },
    { jobId: "job-2", state: "merged" },
    { jobId: "job-3", state: "closed" },
    { jobId: "job-4", state: "open", hasConflict: true, holdsCheckedCommit: true, gate: "no result" },
    { jobId: "job-5", state: "open", holdsCheckedCommit: false, headCommit: THEIRS, checkedCommit: OURS, gate: "failed" },
    { jobId: "job-6", state: "unreadable", problem: expect.stringContaining("HTTP 404") },
    { jobId: "job-7", state: "unreadable", problem: expect.stringContaining("belongs to original/target") },
  ]);
  expect(lines()).toEqual([
    "job-1: pull request 1 open (no conflict, holds our checked commit, gate: passed, new issues: 1) url-1",
    "job-2: pull request 2 merged url-2",
    "job-3: pull request 3 closed url-3",
    "job-4: pull request 4 open (conflict with the base branch, holds our checked commit, gate: no result) url-4",
    `job-5: pull request 5 open (no conflict, moved to ${THEIRS}, which we did not check, gate: failed) url-5`,
    expect.stringContaining("job-6: pull request 6 unreadable ("),
    expect.stringContaining("job-7: pull request 7 unreadable ("),
  ]);

  expect(await saved()).toEqual(before);
  expect((await ghCalls()).every((args) => args.join(" ").startsWith("api --hostname github.com --method GET "))).toBe(true);
  expect(requests.every(({ method }) => method === "GET")).toBe(true);
}, LIMIT);

test("a second fix that was rejected before its push does not make the pull request look moved", async () => {
  const verdicts: Verdict[] = [{ passed: true }, { passed: false, reason: "broken" }];
  const { babysit, output } = await setUp({
    jobs: 1, pulls: [pull(1)],
    overrides: {
      fixer: { fix: async ({ attempt }) => ({ status: "committed", commit: attempt === 1 ? OURS : REJECTED }) },
      tests: { run: async () => verdicts.shift()! },
      pullRequests: { ...allStubPorts().pullRequests, waitForChecks: async () => ({ passed: false, reason: "gate", checks: { gate: "failed" } }) },
    },
  });
  expect(await babysit()).toBe(0);
  expect((await output()).pullRequests).toMatchObject([{ holdsCheckedCommit: true, checkedCommit: OURS }]);
}, LIMIT);

test("a conflict that GitHub has not worked out is reported as not known, after a short wait", async () => {
  const { babysit, lines, clock } = await setUp({ jobs: 1, pulls: [pull(1, { mergeable: null })] });
  expect(await babysit()).toBe(0);
  expect(lines()[0]).toContain("conflict not known yet");
  expect(clock.slept).toHaveLength(11);
}, LIMIT);

test("a wrong call and a missing sign-in are explained, and without jobs there is nothing to report", async () => {
  expect(await runCli(["babysit"])).toBe(2);
  const signedOut = await setUp({ jobs: 1, pulls: [pull(1)], failures: [{ on: "pulls/1", stderr: "gh: Bad credentials (HTTP 401)" }] });
  expect(await signedOut.babysit()).toBe(2);
  expect(signedOut.errors).toHaveBeenLastCalledWith(expect.stringContaining("not signed in"));
  const empty = await setUp({ jobs: 0, pulls: [] });
  expect(await empty.babysit()).toBe(0);
  expect((await empty.output()).pullRequests).toEqual([]);
}, LIMIT);
