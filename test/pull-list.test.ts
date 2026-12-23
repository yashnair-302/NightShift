/* Many pull requests are read from GitHub's list, 100 at a time. No program is started. */
import { expect, test } from "vitest";
import { createGitHub } from "../src/github.ts";
import { watchPullRequests } from "../src/pull-request-watch.ts";
import { createPullList } from "../src/pull-list.ts";
import { TemporaryProblem } from "../src/temporary-problem.ts";
import { temporaryDirectory } from "./helpers.ts";
import { finished, packageJob, ready } from "./rebuild-setup.ts";

/** 150 pull requests, of which number 5 and 120 are open. */
function setUp(failsOnPage?: number) {
  const asked: string[] = [];
  const pull = (number: number, isAlone = false) => ({
    number, html_url: `https://github.com/owner/target/pull/${number}`, state: [5, 120].includes(number) ? "open" : "closed", merged_at: number % 2 === 0 && number !== 120 ? "2026-12-21T18:00:00Z" : null,
    draft: false, merge_commit_sha: null, body: "", ...(isAlone ? { mergeable: true } : {}),
    base: { ref: "master", repo: { full_name: "owner/target" } }, head: { ref: `nightshift/job-${number}`, sha: `commit-${number}`, repo: { full_name: "owner/target" } },
  });
  const github = createGitHub({
    repo: "owner/target", waitSeconds: 1,
    gh: async (args) => {
      const address = args.at(-1)!.replace("repos/owner/target/", "");
      asked.push(address);
      const answer = (stdout: unknown) => ({ exitCode: 0, stdout: JSON.stringify(stdout), stderr: "", timedOut: false });
      const alone = /^pulls\/(\d+)$/.exec(address)?.[1];
      if (alone !== undefined) {
        return answer(pull(Number(alone), true));
      }
      const page = Number(new URLSearchParams(address.split("?")[1]).get("page"));
      if (page === failsOnPage) {
        return { exitCode: 1, stdout: "", stderr: "gh: HTTP 502", timedOut: false };
      }
      return answer(Array.from({ length: 150 }, (_, index) => pull(150 - index)).slice(100 * (page - 1), 100 * page));
    },
  });
  return { github, asked };
}

test("150 pull requests take two questions, and the list is read only once", async () => {
  const { github, asked } = setUp();
  const list = createPullList(github);
  expect([await list.find(150), await list.find(1), await list.find(151)]).toMatchObject([{ isMerged: true, mergeable: null }, { isOpen: false, isMerged: false }, undefined]);
  expect([await list.findClosed(2), await list.findClosed(120)]).toMatchObject([{ isMerged: true }, undefined]);
  expect(asked).toEqual([1, 2].map((page) => `pulls?state=all&sort=created&direction=desc&per_page=100&page=${page}`));
});

test("a list that fails on its second page still answers for the first one", async () => {
  const { github, asked } = setUp(2);
  const list = createPullList(github);
  expect(await list.find(120)).toMatchObject({ isOpen: true });
  await expect(list.find(5)).rejects.toThrow(TemporaryProblem);
  expect(await list.findClosed(4)).toBeUndefined();
  expect(asked).toHaveLength(2);
});

test("without a list, nothing is known from it", async () => {
  expect(await createPullList({}).find(1)).toBeUndefined();
});

test("the recheck asks only about the open ones alone", async () => {
  const { github, asked } = setUp();
  const records = Array.from({ length: 150 }, (_, index) => finished(ready(packageJob(`job-${index + 1}`, "1.1.0"), index + 1)));
  const reports = await watchPullRequests({
    checkpoints: { list: async () => records }, github, place: { githubRepo: "owner/target", baseBranch: "master" }, patiently: (work) => work(), stateFolder: await temporaryDirectory(),
    readGate: async () => ({ passed: true, newIssues: { total: 0, issues: [] } }),
  });
  expect(reports).toHaveLength(150);
  expect(reports.filter(({ state }) => state === "open").map(({ number }) => number)).toEqual([5, 120]);
  expect(reports.filter(({ state }) => state === "merged")).toHaveLength(74);
  expect(asked.filter((address) => address.startsWith("pulls/"))).toEqual(["pulls/5", "pulls/120"]);
});
