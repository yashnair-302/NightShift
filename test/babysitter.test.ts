import { expect, test } from "vitest";
import { createBabysitter, readBrief } from "../src/babysitter.ts";
import { SetupError } from "../src/setup-error.ts";
import type { StepLogEntry } from "../src/step-log.ts";

const GOOD = { cause: "A typo", advice: "Correct it", personMustDecide: false };

test.each([
  ["Sure, change the name.", "not JSON"],
  ["null", '"cause"'],
  ["[]", '"cause"'],
  [JSON.stringify({ ...GOOD, cause: " " }), '"cause"'],
  [JSON.stringify({ ...GOOD, personMustDecide: "no" }), '"personMustDecide"'],
  [JSON.stringify({ ...GOOD, advice: "" }), '"advice"'],
  [JSON.stringify({ ...GOOD, advice: ["a"], personMustDecide: true }), '"advice"'],
])("the answer %j is unusable", (answer, problem) => {
  expect(readBrief(answer)).toContain(problem);
});

test("a brief is put on one line, cut, and shows hidden characters", () => {
  const answer = { cause: "One\n\ntwo \u202e", advice: "x".repeat(2_000), personMustDecide: false, extra: 1 };
  expect(readBrief(`\`\`\`json\n${JSON.stringify(answer)}\n\`\`\``)).toEqual({
    cause: "One two \\u{202e}", advice: `${"x".repeat(1_500)} [500 more characters]`, needsPerson: false,
  });
  expect(readBrief(JSON.stringify({ ...GOOD, advice: "", personMustDecide: true }))).toMatchObject({ advice: "", needsPerson: true });
});

function setUp(ask: (input: string) => Promise<string>, patch = async () => "p".repeat(15_000)) {
  const entries: StepLogEntry[] = [];
  const patched: string[] = [];
  const inputs: string[] = [];
  const babysitter = createBabysitter({
    changes: {
      files: async () => ["a", "b", "c"].map((path) => ({ path, mode: "100644", oldMode: "100644" })),
      patch: (_from, _to, path) => {
        patched.push(path);
        return patch();
      },
      size: async () => ({ files: 1, added: 1, removed: 1, binaryFiles: [] }),
    },
    ask: (input) => {
      inputs.push(input);
      return ask(input);
    },
    log: { write: async (entry) => void entries.push(entry) },
  });
  const job = { id: "job-1", title: "Fix", instructions: "i".repeat(10_000) };
  const change = { job, worktreePath: "", baseCommit: "base", commit: "commit", checks: {} };
  return { entries, patched, inputs, brief: () => babysitter.brief({ change, reason: "r".repeat(50_000), attempt: 1 }) };
}

test("the job, the diff and the reason are each cut", async () => {
  const { brief, inputs, patched } = setUp(async () => JSON.stringify(GOOD));
  expect(await brief()).toEqual({ cause: "A typo", advice: "Correct it", needsPerson: false });
  const { job, diff, reason } = JSON.parse(inputs[0]!) as Record<string, string>;
  expect(job).toHaveLength(4_000 + " [6005 more characters]".length);
  // The files share the room equally, so each one is there.
  expect(diff!.match(/^File [abc]:$/gm)).toHaveLength(3);
  expect(diff!.match(/p{6600,6700} \[\d{4} more characters\]\n/g)).toHaveLength(3);
  expect(diff!.length).toBeLessThan(20_100);
  expect(reason).toHaveLength(12_000 + " [38000 more characters]".length);
  expect(patched).toEqual(["a", "b", "c"]);
});

test("an unusable answer is asked for once more, with what was wrong", async () => {
  const answers = ["no", JSON.stringify(GOOD)];
  const { brief, inputs, entries } = setUp(async () => answers.shift()!);
  expect(await brief()).toMatchObject({ cause: "A typo" });
  expect(inputs[1]).toContain("last answer was refused: it was not JSON");
  expect(entries).toEqual([]);
});

test("no failure of the babysitter stops the job, and each is logged", async () => {
  const fail = async (): Promise<never> => {
    throw new SetupError("trouble");
  };
  for (const { brief, entries } of [setUp(fail), setUp(async () => JSON.stringify(GOOD), fail)]) {
    expect(await brief()).toBeNull();
    expect(entries).toEqual([
      { jobId: "job-1", step: "retry", attempt: 1, event: "failed", detail: expect.stringMatching(/^no brief, .*trouble$/) },
    ]);
  }
});
