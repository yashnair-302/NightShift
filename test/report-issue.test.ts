import { expect, test } from "vitest";
import { createGitHub, GitHubRefusal } from "../src/github.ts";
import { writeReport } from "../src/night-report.ts";
import type { ProgramRun, RunProgram } from "../src/program.ts";
import { ensureIssue, issueTitle } from "../src/report-issue.ts";
import { createPatience } from "../src/temporary-problem.ts";
import { fastClock } from "./fake-sonar.ts";
import { job, openReport, ready, setUp, START } from "./night.ts";

interface FakeIssue { number: number; state: string; user: { login: string } | null; title: string; body: string; pull_request?: object }

const answer = (value: unknown): ProgramRun => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "", timedOut: false });
const failure = (stderr: string): ProgramRun => ({ exitCode: 1, stdout: "", stderr, timedOut: false });

/** Stands in for `gh` in memory. `failPost` says what goes wrong with the next new issue, after or before it is there. */
function fakeHub(issues: FakeIssue[] = [], failPost: { stderr: string; isLost: boolean }[] = []) {
  const calls: string[] = [];
  const gh: RunProgram = async (args, { input }) => {
    const [method, address] = [args[4]!, args[5]!];
    calls.push(`${method} ${address.split("?")[0]}`);
    if (address === "user") {
      return answer({ login: "owner" });
    }
    if (method === "GET") {
      const query = new URLSearchParams(address.split("?")[1]);
      const [size, page] = [Number(query.get("per_page")), Number(query.get("page"))];
      return answer(issues.slice(size * (page - 1), size * page));
    }
    const request = JSON.parse(input!) as { title: string; body: string };
    if (method === "PATCH") {
      const issue = issues.find(({ number }) => number === Number(address.split("/").at(-1)))!;
      return answer(Object.assign(issue, request));
    }
    const problem = failPost.shift();
    if (problem?.isLost === false) {
      return failure(problem.stderr);
    }
    const issue = { number: issues.length + 1, state: "open", user: { login: "owner" }, ...request };
    issues.push(issue);
    return problem === undefined ? answer(issue) : failure(problem.stderr);
  };
  const clock = fastClock(START);
  return { issues, calls, options: { github: createGitHub({ gh, repo: "owner/target", waitSeconds: 1, clock }), patiently: createPatience(clock) } };
}

async function factsOf(title = "Fix it") {
  const state = ready(job("debt-a", { title }), 17);
  return (await writeReport((await setUp({ states: [state], recheck: [openReport(state)] })).place)).facts;
}

test("one issue with items 1 to 4, and a second look opens no other one", async () => {
  const facts = await factsOf("Ask @someone about #5");
  const { issues, options } = fakeHub();
  expect(await ensureIssue(facts, { ...options, mayUpdate: false })).toBe("opened issue 1");
  expect(await ensureIssue(facts, { ...options, mayUpdate: false })).toBe("issue 1 is already there");
  expect(await ensureIssue(facts, { ...options, mayUpdate: true })).toBe("issue 1 is already there");
  expect(issues).toHaveLength(1);
  const { title, body } = issues[0]!;
  expect(title).toBe(issueTitle(facts));
  expect(title).toMatch(/^NightShift report, \d{4}-\d\d-\d\d \d\d:\d\d$/);
  for (const text of ["1 change is ready to merge", "## What to do now", "1. Merge pull request 17.", "### Ready to merge (1)", "## What went wrong"]) {
    expect(body).toContain(text);
  }
  expect(body).not.toMatch(/@someone|#5/);
});

test("an answer that was lost does not lead to a second issue", async () => {
  const { issues, options } = fakeHub([], [{ stderr: "unexpected EOF", isLost: true }]);
  expect(await ensureIssue(await factsOf(), { ...options, mayUpdate: false })).toBe("issue 1 is already there");
  expect(issues).toHaveLength(1);
});

test("only the shift itself updates its own open issue, and never someone else's or a closed one", async () => {
  const facts = await factsOf();
  const { issues, options, calls } = fakeHub();
  await ensureIssue(facts, { ...options, mayUpdate: false });
  const { body } = issues[0]!;
  const changed = { ...facts, troubles: [{ time: facts.lastSign, kind: "gap" as const, text: "nothing was logged for 1 h 5 min" }] };
  expect(await ensureIssue(changed, { ...options, mayUpdate: false })).toBe("issue 1 is already there");
  expect(issues[0]!.body).toBe(body);
  expect(await ensureIssue(changed, { ...options, mayUpdate: true })).toBe("updated issue 1");
  expect(issues[0]!.body).toContain("NightShift gave no sign of life for 1 h 5 min.");

  issues[0]!.state = "closed";
  expect(await ensureIssue(facts, { ...options, mayUpdate: true })).toBe("issue 1 is already there");
  expect(calls.filter((call) => call.startsWith("PATCH"))).toHaveLength(1);

  // Someone copied the text, and a pull request holds it too.
  issues[0]!.user = { login: "stranger" };
  issues.push({ number: 2, state: "open", user: { login: "owner" }, title: "x", body, pull_request: {} }, { number: 3, state: "open", user: null, title: "x", body });
  expect(await ensureIssue(facts, { ...options, mayUpdate: true })).toBe("opened issue 4");
  expect(calls.filter((call) => call.startsWith("PATCH"))).toHaveLength(1);
});

test("the shift's issue is found behind more than one page of others", async () => {
  const facts = await factsOf();
  const others = Array.from({ length: 100 }, (_, index): FakeIssue => ({ number: index + 1, state: "open", user: { login: "owner" }, title: "x", body: "other" }));
  const { issues, options } = fakeHub(others);
  await ensureIssue(facts, { ...options, mayUpdate: false });
  expect(await ensureIssue(facts, { ...options, mayUpdate: false })).toBe("issue 101 is already there");
  expect(issues).toHaveLength(101);
});

test("a fork without issues gives a refusal that says so", async () => {
  const { options, issues } = fakeHub([], [{ stderr: "gh: Issues has been disabled in this repository. (HTTP 410)", isLost: false }]);
  const refusal = await ensureIssue(await factsOf(), { ...options, mayUpdate: false }).catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(GitHubRefusal);
  expect((refusal as Error).message).toContain("disabled");
  expect(issues).toEqual([]);
});
