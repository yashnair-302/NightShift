import path from "node:path";
import { expect, test } from "vitest";
import type { AskAgent } from "../src/agent.ts";
import { groupOf, orderJobs, plainOrder, readOrder } from "../src/foreman.ts";
import type { Job, PackageUpdate, Severity } from "../src/job.ts";
import { SetupError } from "../src/setup-error.ts";
import { createFileStepLog } from "../src/step-log.ts";
import { readStepLog, temporaryDirectory } from "./helpers.ts";

const update = (name: string, level: PackageUpdate["level"], severity?: Severity): Job => ({
  id: `deps-${name}`, title: `Update ${name}`, instructions: "Update it.",
  package: {
    kind: "update", name, from: "1.0.0", to: "1.0.1", range: "^1.0.0", level,
    vulnerability: severity === undefined ? null : { severity, advisories: [] }, releasedAt: null,
  },
});
const debt = (id: string, file: string, sonarType: string, risky = false): Job =>
  ({ id, title: id, instructions: "Fix it.", file, sonarType, ...(risky ? { risky } : {}) });

const LOCKFILE: Job = { id: "deps-lockfile", title: "Lockfile", instructions: "npm", package: { kind: "lockfile", packages: [{ name: "x", severity: "low" }] } };
const JOBS: Job[] = [
  debt("debt-risky", "a.ts", "CODE_SMELL", true),
  debt("debt-smell", "a.ts", "CODE_SMELL"),
  update("major", "major"),
  LOCKFILE,
  update("minor", "minor"),
  debt("debt-bug", "b.ts", "BUG"),
  update("moderate", "patch", "moderate"),
  update("critical", "major", "critical"),
  debt("debt-smell-2", "c.ts", "CODE_SMELL"),
];
const PLAIN = ["deps-critical", "deps-moderate", "debt-bug", "deps-minor", "debt-smell", "debt-smell-2", "deps-major", "deps-lockfile", "debt-risky"];

async function setUp(answer: string | Error) {
  const root = await temporaryDirectory();
  const asked: string[] = [];
  const ask: AskAgent = async (input) => {
    asked.push(input);
    if (answer instanceof Error) {
      throw answer;
    }
    return answer;
  };
  const log = createFileStepLog(path.join(root, "runs"));
  return { root, asked, run: (jobs: Job[] = JOBS) => orderJobs(jobs, ask, log) };
}

const ids = (jobs: readonly Job[]) => jobs.map(({ id }) => id);

test("code puts the jobs in fixed groups, vulnerable packages by severity", () => {
  expect(ids(plainOrder(JOBS))).toEqual(PLAIN);
  expect(JOBS.map(groupOf)).toEqual([5, 3, 4, 4, 2, 1, 0, 0, 3]);
  expect(groupOf({ id: "hand", title: "t", instructions: "i" })).toBe(3);
});

test("a good answer may reorder inside a group and hold back a job that touches the same file, and the change is logged", async () => {
  const order = PLAIN.filter((id) => id !== "debt-smell").map((id) => (id === "deps-critical" ? "deps-moderate" : id === "deps-moderate" ? "deps-critical" : id));
  const { run, asked, root } = await setUp(JSON.stringify({ order, hold: [{ id: "debt-smell", reason: "It touches a.ts, like the risky one." }] }));
  const result = await run();
  expect(ids(result.order)).toEqual(order);
  expect(result.held).toMatchObject([{ job: { id: "debt-smell" }, reason: "It touches a.ts, like the risky one." }]);
  expect(asked[0]).toContain('"files":["package.json","package-lock.json"]');
  expect((await readStepLog(root)).at(-1)).toMatchObject({
    step: "foreman", event: "changed-order", detail: expect.stringContaining("moved inside their group: deps-moderate, deps-critical; held back debt-smell"),
  });
});

test.each<[string, string]>([
  ["not JSON", "Do the bugs first."],
  ["no order", '{"hold":[]}'],
  ["a hold without a reason", JSON.stringify({ order: PLAIN.slice(1), hold: [{ id: PLAIN[0] }] })],
  ["an unknown job", JSON.stringify({ order: [...PLAIN, "debt-invented"] })],
  ["a job twice", JSON.stringify({ order: [...PLAIN, PLAIN[0]] })],
  ["a job left out", JSON.stringify({ order: PLAIN.slice(1) })],
  ["mixed groups", JSON.stringify({ order: ["debt-bug", ...PLAIN.filter((id) => id !== "debt-bug")] })],
  ["a hold without a shared file", JSON.stringify({ order: PLAIN.filter((id) => id !== "debt-bug"), hold: [{ id: "debt-bug", reason: "Later." }] })],
])("a wrong answer (%s) means the plain order, and the log says why", async (_name, answer) => {
  const { run, root } = await setUp(answer);
  const result = await run();
  expect(ids(result.order)).toEqual(PLAIN);
  expect(result.held).toEqual([]);
  expect((await readStepLog(root)).at(-1)).toMatchObject({ event: "failed", detail: expect.stringContaining("the plain order is used") });
});

test("a missing answer means the plain order, but a setup problem stops the shift", async () => {
  expect(ids((await (await setUp(new Error("Claude Code exited with code 1"))).run()).order)).toEqual(PLAIN);
  await expect((await setUp(new SetupError("Not logged in"))).run()).rejects.toThrow(SetupError);
});

test("one job or none needs no agent", async () => {
  const { run, asked } = await setUp("never read");
  expect(ids((await run([LOCKFILE])).order)).toEqual(["deps-lockfile"]);
  expect((await run([])).order).toEqual([]);
  expect(asked).toEqual([]);
});

test("a code block around the answer is accepted", () => {
  expect(readOrder(`\`\`\`json\n${JSON.stringify({ order: PLAIN })}\n\`\`\``, plainOrder(JOBS))).toMatchObject({ held: [] });
});
