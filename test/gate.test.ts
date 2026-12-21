import { expect, test } from "vitest";
import { createGateCheck } from "../src/gate.ts";
import { createSonarClient } from "../src/sonar.ts";
import { fastClock, issue, issuePage, PROJECT, stubSonar } from "./fake-sonar.ts";

const WANTED = "a".repeat(40);
const OLD = "b".repeat(40);

type Analysis = { sha?: string; date?: string } | null;

/** Answers each read of the pull request with the next analysis; the last one stays. Null means no pull request. */
function setUp(analyses: Analysis[], statuses: string[] = ["OK"], issues: unknown[] = []) {
  const next = <T>(values: T[]): T => (values.length > 1 ? values.shift()! : values[0]!);
  const requests = stubSonar(({ path }) => {
    if (path === "api/project_pull_requests/list") {
      const analysis = next(analyses);
      const other = { key: "70", commit: { sha: WANTED } };
      return { pullRequests: analysis === null ? [other] : [other, {
        key: "7", analysisDate: analysis.date ?? "first", ...(analysis.sha === undefined ? {} : { commit: { sha: analysis.sha } }),
      }] };
    }
    return path === "api/issues/search" ? issuePage(issues) : {
      projectStatus: {
        status: next(statuses),
        conditions: [
          { status: "ERROR", metricKey: "new_coverage", actualValue: "12.5", errorThreshold: "80" },
          { status: "OK", metricKey: "new_reliability_rating", actualValue: "1", errorThreshold: "1" },
        ],
      },
    };
  });
  const clock = fastClock();
  const waitForGate = createGateCheck({ sonar: createSonarClient({ projectKey: PROJECT, clock }), timeLimitSeconds: 100, clock });
  return { requests, clock, waitForGate };
}

const PASSED = { passed: true, newIssues: { total: 0, issues: [] } };

test("a passed gate on the right commit passes, and can be asked again", async () => {
  const { waitForGate, clock, requests } = setUp([{ sha: WANTED }]);
  expect(await waitForGate(7, WANTED)).toEqual(PASSED);
  expect(await waitForGate(7, WANTED)).toEqual(PASSED);
  expect(clock.slept).toEqual([]);
  // The issues are read between the two looks at the commit, so they belong to it.
  const once = ["project_pull_requests", "qualitygates", "issues", "project_pull_requests"];
  expect(requests.map(({ path }) => path.split("/")[1])).toEqual([...once, ...once]);
});

test("a passed gate names the new issues, at most 20 of them", async () => {
  const issues = Array.from({ length: 25 }, (_, index) => issue(`i${index}`, "src/a.ts", { message: "m".repeat(400) }));
  const { waitForGate, requests } = setUp([{ sha: WANTED }], ["OK"], issues);
  const verdict = await waitForGate(7, WANTED);
  expect(verdict).toMatchObject({ passed: true, newIssues: { total: 25 } });
  const found = verdict.passed ? verdict.newIssues.issues : [];
  expect(found).toHaveLength(20);
  expect(found[0]).toEqual({
    rule: "typescript:S7773", file: "src/a.ts", line: 1, message: `${"m".repeat(300)} [100 more characters]`,
  });
  expect(requests.find(({ path }) => path === "api/issues/search")!.query["pullRequest"]).toBe("7");
});

test("a failed gate names its conditions and the pull request's new issues", async () => {
  const { waitForGate, requests } = setUp([{ sha: WANTED }], ["ERROR"], [issue("a", "src/a.ts", { line: 4 })]);
  const verdict = await waitForGate(7, WANTED);
  expect(verdict).toEqual({ passed: false, reason: expect.stringContaining("new_coverage: is 12.5, the limit is 80") });
  expect(verdict).toEqual({ passed: false, reason: expect.stringContaining("typescript:S7773 in src/a.ts, line 4: Prefer that.") });
  expect(verdict).toEqual({ passed: false, reason: expect.not.stringContaining("new_reliability_rating") });
  expect(requests.find(({ path }) => path === "api/issues/search")!.query["pullRequest"]).toBe("7");
});

test("a very long list of issues is cut short", async () => {
  const issues = Array.from({ length: 60 }, (_, index) => issue(`i${index}`, "a.ts"));
  const verdict = await setUp([{ sha: WANTED }], ["ERROR"], issues).waitForGate(7, WANTED);
  expect(verdict).toEqual({ passed: false, reason: expect.stringContaining("and 10 more") });
});

test("it waits while the pull request is missing, has no commit, is on an old commit, or has no gate yet", async () => {
  const { waitForGate, clock } = setUp([null, {}, { sha: OLD }, { sha: WANTED }], ["NONE", "OK"]);
  // The clock allows 100 seconds, so the four waits end exactly at the last chance.
  expect(await waitForGate(7, WANTED)).toEqual(PASSED);
  expect(clock.slept).toEqual([30_000, 30_000, 30_000, 10_000]);
});

test.each<[string, Analysis, string]>([
  ["an old commit that never changes", { sha: OLD }, "OK"],
  ["a commit id that only starts the same", { sha: WANTED.slice(0, 12) }, "OK"],
  ["a gate that stays NONE", { sha: WANTED }, "NONE"],
])("%s fails after the time limit, with a reason", async (_name, analysis, status) => {
  const { waitForGate, clock } = setUp([analysis], [status]);
  expect(await waitForGate(7, WANTED)).toEqual({ passed: false, isFinal: true, reason: expect.stringContaining("gave no result") });
  expect(clock.slept.reduce((sum, ms) => sum + ms, 0)).toBe(100_000);
});

test("a scan that changes while the gate is read is not trusted", async () => {
  // The commit moves on after the gate was read.
  const moved = setUp([{ sha: WANTED }, { sha: OLD }]);
  expect(await moved.waitForGate(7, WANTED)).toMatchObject({ passed: false, reason: expect.stringContaining("gave no result") });
  // The same commit is scanned again: the first gate (OK) is thrown away, and the second (ERROR) counts.
  const again = setUp([{ sha: WANTED }, { sha: WANTED, date: "second" }], ["OK", "ERROR"]);
  expect(await again.waitForGate(7, WANTED)).toMatchObject({ passed: false, reason: expect.stringContaining("gate failed") });
});

test("a short commit id is refused", async () => {
  await expect(setUp([null]).waitForGate(7, "abc1234")).rejects.toThrow("full commit id");
});
