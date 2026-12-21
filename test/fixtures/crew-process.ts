/*
 * Runs one job in its own process, for the crash test:
 *   node crew-process.ts <root> <attempt to hang in, or 0> <pass|fail tests>
 */
import { appendFileSync } from "node:fs";
import path from "node:path";
import { createFileCheckpointStore } from "../../src/checkpoint-store.ts";
import { startCrew } from "../../src/crew.ts";
import type { Fixer, TestRunner } from "../../src/ports.ts";
import { createFileStepLog } from "../../src/step-log.ts";
import { recordingPorts } from "../recording-ports.ts";

const [root = "", hangInAttempt, testResult] = process.argv.slice(2);
const record = (line: string): void => appendFileSync(path.join(root, "calls.txt"), `${line}\n`);

const fixer: Fixer = {
  async fix({ attempt }) {
    if (attempt === Number(hangInAttempt)) {
      record("hanging");
      await new Promise((resolve) => setTimeout(resolve, 600_000));
    }
    return { status: "committed", commit: `fix-${attempt}` };
  },
};
const tests: TestRunner = {
  run: async () => (testResult === "fail" ? { passed: false, reason: "a test failed" } : { passed: true }),
};

const results = await startCrew([{ id: "crash-job", title: "Survive a crash", instructions: "Fix it." }], {
  ports: recordingPorts(record, { fixer, tests }),
  checkpoints: createFileCheckpointStore(path.join(root, "state")),
  log: createFileStepLog(path.join(root, "runs")),
});
console.log(JSON.stringify(results));
