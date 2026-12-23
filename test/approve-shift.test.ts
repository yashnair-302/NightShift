/* Whole shifts with real git: work that failed, a person's answer, and what it becomes. */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { debtJobId } from "../src/scout.ts";
import { folderName } from "../src/shift-record.ts";
import type { FakeRun } from "./fixtures/fake-tirion.ts";
import { expectSimple } from "./page-words.ts";
import { answer, LIMIT, NIGHT_1, NIGHT_2, QUIET, setUpNight } from "./shift-setup.ts";
import { gitIn } from "./target-repo.ts";

const DEBT = debtJobId("src.ts", "typescript:S7773");
const AGAIN = `${DEBT}-r2`;
const FILES = {
  "package.json": `${JSON.stringify({ name: "target", dependencies: {} }, null, 2)}\n`, "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: {} }),
  "a.txt": "original\n", "src.ts": "const a = parseInt(x);\n",
};
const keep = answer({ decisions: [{ id: DEBT, decision: "keep", reason: "Mechanical." }] });
const HIDDEN: FakeRun = { write: { "src.ts": "const a = parseInt(x); // NOSONAR\n" } };
const GOOD: FakeRun = { write: { "src.ts": "const a = Number.parseInt(x);\n" } };
const TITLE = "Fix what SonarQube found in src.ts";

/** The first night: both tries hide the issue, so a rule in code refuses them. */
async function setUpFailed(tirion: FakeRun[], answers = [keep, QUIET, QUIET]) {
  const night = await setUpNight({ hasIssue: true, files: FILES, answers, tirion: [HIDDEN, HIDDEN, ...tirion], docker: { npm: {} } });
  expect(await night.shift(NIGHT_1, 6)).toBe(0);
  const pageOf = (start: number) => readFile(path.join(night.root, "runs", folderName(new Date(start)), "report.html"), "utf8");
  return { ...night, pageOf };
}

test("solve it now runs a shift of its own for exactly that work, and both pages say what became of it", async () => {
  const night = await setUpFailed([GOOD]);
  const first = await night.pageOf(NIGHT_1);
  expectSimple(first);
  expect(first).toContain("Try the same work again with one clear rule: the problem must be solved and not hidden.");
  expect(first).toContain("node dist/main.js approve settings.json");

  const later = NIGHT_1 + 60 * 60_000;
  expect(await night.approve(later, ["1", "yes"])).toBe(0);
  const { pulls } = await night.github();
  expect(pulls.map(({ number, state, head }) => [number, state, head.ref])).toEqual([[1, "open", `nightshift/${AGAIN}`]]);
  expect(pulls[0]!.body).toContain("A person approved a solution for this work");
  expect(gitIn(night.origin, "show", `nightshift/${AGAIN}:src.ts`)).toBe("const a = Number.parseInt(x);");
  expect(night.print).toHaveBeenCalledWith(`${TITLE}: Solved once you merge pull request 1: https://github.com/owner/target/pull/1`);
  const runs = await night.recorded();
  expect(runs).toHaveLength(3);
  expect(runs[2]!.stdin).toContain("Solve the problem itself: do not add a comment or a setting that hides it from a check.");
  const log = await night.log(later);
  expect(log.filter(({ event }) => event === "used")).toMatchObject([{ jobId: "approvals", data: { jobId: AGAIN } }]);
  expect(log.some(({ step }) => step === "scout" || step === "foreman" || step === "queue")).toBe(false);

  const [old, newest] = [await night.pageOf(NIGHT_1), await night.pageOf(later)];
  expectSimple(old);
  expectSimple(newest);
  expect(old).toContain("This is an old report.");
  expect(old).toContain("Pull request 1 solves it once you merge it.");
  expect(newest).toContain("It was made from a solution that you approved.");
}, LIMIT);

test("solve it in the next shift comes true there once, and a second failure is not offered again", async () => {
  const night = await setUpFailed([HIDDEN, HIDDEN], [keep, QUIET, keep, QUIET]);
  expect(await night.approve(NIGHT_1 + 60 * 60_000, ["2"])).toBe(0);
  expect((await night.github()).pulls).toEqual([]);
  expect(await night.recorded()).toHaveLength(2);

  // The base commit is still the same, on which NightShift tries nothing twice without an approval.
  expect(await night.shift(NIGHT_2, 6)).toBe(0);
  expect(await night.recorded()).toHaveLength(4);
  const page = await night.pageOf(NIGHT_2);
  expectSimple(page);
  expect(page).toContain("The solution that you approved did not work, so it is not offered again.");
  expect(page).not.toContain("node dist/main.js approve settings.json");
  expect(await night.approve(NIGHT_2 + 60 * 60_000, [])).toBe(0);
  expect(night.print).toHaveBeenCalledWith("There is no solution to decide about.");
}, LIMIT);
