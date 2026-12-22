/*
 * Runs one job in its own process, for the crash test:
 *   node crew-process.ts <root> <fix attempt to hang in, "brief", "review", "push", or 0> <pass|fail tests>
 */
import { appendFileSync } from "node:fs";
import path from "node:path";
import { createFileCheckpointStore } from "../../src/checkpoint-store.ts";
import { startCrew } from "../../src/crew.ts";
import type { Babysitter, Fixer, PullRequests, Skeptic, TestRunner } from "../../src/ports.ts";
import { createFileStepLog } from "../../src/step-log.ts";
import { recordingPorts } from "../recording-ports.ts";
import { allStubPorts } from "../stub-ports.ts";

const [root = "", hangIn, testResult] = process.argv.slice(2);
const record = (line: string): void => appendFileSync(path.join(root, "calls.txt"), `${line}\n`);

async function hangAt(moment: string): Promise<void> {
  if (moment === hangIn) {
    record("hanging");
    await new Promise((resolve) => setTimeout(resolve, 600_000));
  }
}

const fixer: Fixer = {
  async fix({ attempt }) {
    await hangAt(String(attempt));
    return { status: "committed", commit: `fix-${attempt}` };
  },
};
const tests: TestRunner = {
  run: async () => (testResult === "fail" ? { passed: false, reason: "a test failed" } : { passed: true }),
};
const babysitter: Babysitter = {
  async brief() {
    record("brief");
    await hangAt("brief");
    return { cause: "a cause", advice: "some advice", needsPerson: false };
  },
};
const skeptic: Skeptic = {
  async review({ commit }, attempt) {
    await hangAt("review");
    return { passed: true, review: { attempt, commit, verdict: "approve", reason: "Nothing is wrong.", advice: "", facts: [] } };
  },
};
const stubs = allStubPorts().pullRequests;
const pullRequests: PullRequests = {
  ...stubs,
  async publish(...args) {
    await hangAt("push");
    return stubs.publish(...args);
  },
};

const results = await startCrew([{ id: "crash-job", title: "Survive a crash", instructions: "Fix it." }], {
  ports: recordingPorts(record, { fixer, tests, babysitter, skeptic, pullRequests }),
  checkpoints: createFileCheckpointStore(path.join(root, "state")),
  log: createFileStepLog(path.join(root, "runs")),
});
console.log(JSON.stringify(results));
