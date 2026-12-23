/* The approve command: what it asks, what it saves, and when it starts anything. Without git and without any service. */
import { PassThrough } from "node:stream";
import { describe, expect, test } from "vitest";
import { createTerminal, runApprove, type Started } from "../src/approve.ts";
import { DEBT, conflict, failed, ISSUE, jestExtended, LATE, person, refused, setUpSolutions, tsJest, updateJob } from "./solution-setup.ts";
import type { Job } from "../src/job.ts";

const OTHER: Job = { ...DEBT, id: "debt-b", file: "src/b.ts", title: "Fix typescript:S1 in src/b.ts" };
const FOUR = [failed(updateJob(jestExtended), conflict()), refused(updateJob(tsJest)), refused(DEBT), failed(OTHER, LATE)];

async function setUp(answers: string[], { states = FOUR, isShiftRunning = false, started = [] as Started, world = {} as Parameters<typeof setUpSolutions>[1] } = {}) {
  const set = await setUpSolutions(states, { issues: [ISSUE, { ...ISSUE, key: "2", file: "src/b.ts" }], ...world });
  const lines: string[] = [];
  const terminal = person(...answers);
  /** What was chosen for now when the start came. */
  const starts: string[][] = [];
  const choicesNow = async () => Object.fromEntries((await set.choices.read()).choices.map(({ jobId, choice }) => [jobId, choice]));
  await runApprove({
    approvals: set.start(), terminal, isShiftRunning, say: (line) => void lines.push(line),
    start: async (keys) => {
      starts.push((await set.choices.read()).choices.filter(({ key }) => keys.includes(key)).map(({ jobId }) => jobId));
      return started;
    },
  });
  return { ...set, terminal, lines, text: lines.join("\n"), starts, saved: await choicesNow() };
}

test("four solutions get four different answers, and only the one for now starts", async () => {
  const started = [{ title: "Update jest-extended from 4.0.2 to 7.0.0", text: "Solved once you merge pull request 38: https://github.com/owner/target/pull/38" }];
  const { text, saved, starts, terminal } = await setUp(["1", "2", "3", "4", "yes"], { started });
  expect(starts).toEqual([["deps-jest-extended"]]);
  // Only a run that holds the state makes it "now", so a crash before that loses nothing.
  expect(saved).toEqual({ "deps-jest-extended": "next", "deps-ts-jest": "next", "debt-b": "no" });
  expect(terminal.asked).toEqual(["Your answer: ", "Your answer: ", "Your answer: ", "Your answer: ", "Start now? yes / no: "]);
  for (const words of [
    "Only changes on the base branch on GitHub count.", "There are 4 solutions to decide about.", "Solution 1 of 4: Update jest-extended from 4.0.2 to 7.0.0",
    "The problem: This update needs newer versions of other packages than your project uses, so it could not be installed. It needs typescript 5.0.0 or newer, and your project uses 4.9.5.",
    "Suggested solution: Update both packages in one change", "Suggested solution: Try the same work again with one clear rule: type checking, tests and checks must stay switched on.",
    "allow the tests more time: up to 20 minutes for one run", "1 solve it now, 2 solve it in the next shift, 3 decide later, 4 no",
    "Your choices:\n- Update jest-extended from 4.0.2 to 7.0.0: now\n- Update ts-jest from 29.1.1 to 29.4.15: in the next shift\n- Fix what SonarQube found in src/a.ts: decide later\n- Fix what SonarQube found in src/b.ts: no",
    "Update jest-extended from 4.0.2 to 7.0.0: Solved once you merge pull request 38: https://github.com/owner/target/pull/38",
  ]) {
    expect(text).toContain(words);
  }
});

test.each(["", " ", "5", "yes", "11", "one", "1 2", "now"])("the answer %j is no approval and no refusal", async (answer) => {
  const { text, saved, open } = await setUp([answer], { states: [refused(DEBT)] }).then(async (set) => ({ ...set, open: (await set.start().list()).open }));
  expect(text).toContain("That was not 1, 2, 3 or 4, so it is left for later.");
  expect(saved).toEqual({});
  expect(open).toHaveLength(1);
});

test("at the end of the input the rest stays as it was, and nothing starts", async () => {
  const { text, saved, starts } = await setUp(["1"]);
  expect(text).toContain("The input ended, so the rest is left as it was.");
  // Nobody confirmed the start, so the yes counts for the next shift.
  expect([saved, starts]).toEqual([{ "deps-jest-extended": "next" }, []]);
});

test.each(["no", "", "maybe"])("the answer %j to the last question starts nothing and keeps the choice", async (answer) => {
  const { text, saved, starts } = await setUp(["1", answer], { states: [refused(DEBT)] });
  expect(text).toContain("Nothing starts now. Your choices are kept for the next shift.");
  expect([saved, starts]).toEqual([{ "debt-a": "next" }, []]);
});

test("while a shift runs it still asks, and solve it now is saved for the next shift", async () => {
  const { text, saved, starts, terminal } = await setUp(["1", "4"], { states: [refused(updateJob(tsJest)), refused(DEBT)], isShiftRunning: true });
  expect(text).toContain("A shift is running now. You can still answer, but nothing starts before the next shift.");
  expect(text).toContain("1 solve it in the next shift, because a shift is running now, 2 solve it");
  expect(text).toContain("- Update ts-jest from 29.1.1 to 29.4.15: in the next shift");
  expect(text).toContain("A shift is running, so nothing starts now. Your choices are kept for the next shift.");
  expect([saved, starts, terminal.asked]).toEqual([{ "deps-ts-jest": "next", "debt-a": "no" }, [], ["Your answer: ", "Your answer: "]]);
});

test.each<[Started, string]>([["shift runs", "A shift is running, so nothing starts now."], ["night cut off", "The last shift was cut off before its end, so it must go on first."]])(
  "a start that is not possible (%s) says why", async (started, words) => {
    expect((await setUp(["1", "yes"], { states: [refused(DEBT)], started })).text).toContain(words);
  },
);

test("someone else's pull request for the same package needs a yes of its own, which is saved", async () => {
  const world = {
    pulls: { 41: { headBranch: "mine", headRepo: "someone/target" } }, files: { 41: [{ path: "package.json", patch: '+    "ts-jest": "^29.4.0"' }] },
  };
  const states = [refused(updateJob(tsJest))];
  const first = await setUp(["2", "no"], { states, world });
  expect(first.text).toContain("Pull request 41 by someone else already changes the same package.");
  expect(first.saved).toEqual({});
  const second = await setUp(["2", "yes"], { states, world });
  expect((await second.choices.read()).choices).toMatchObject([{ choice: "next", despite: [41] }]);
});

test("solved, unsure, approved before and damaged are said in simple words", async () => {
  const solved = await setUp([], { states: [refused(DEBT)], world: { issues: [] } });
  expect(solved.text).toContain("Fix what SonarQube found in src/a.ts: Already solved, nothing to do.");
  expect(solved.text).toContain("There is no solution to decide about.");
  const unsure = await setUp(["3"], { states: [refused(DEBT)], world: { analysed: "older" } });
  expect(unsure.text).toContain("It could not be checked whether this problem is still there. The work starts only once that is known.");
  const again = await setUp(["2"], { states: [refused(DEBT)] });
  const lines: string[] = [];
  await runApprove({ approvals: again.start(), terminal: person(""), isShiftRunning: false, say: (line) => void lines.push(line), start: async () => [] });
  expect(lines.join("\n")).toContain("You approved this before, and it has not been used yet.");
  // An answer that is not clear takes an approval back, and never makes one.
  expect((await again.choices.read()).choices).toEqual([]);
});

describe("the terminal", () => {
  const setUpInput = () => {
    const [input, output] = [new PassThrough(), new PassThrough()];
    return { input, output, terminal: createTerminal(input as never, output as never) };
  };

  test("gives the line that was typed, and undefined once the input ends", async () => {
    const { input, terminal } = setUpInput();
    const first = terminal.ask("? ");
    input.write("2\n");
    expect(await first).toBe("2");
    const second = terminal.ask("? ");
    input.end();
    expect(await second).toBeUndefined();
  });

  test("a pipe is no terminal", () => {
    expect(setUpInput().terminal.isInteractive).toBeFalsy();
  });
});
