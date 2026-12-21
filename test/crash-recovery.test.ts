import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import path from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test, vi } from "vitest";
import { createFileCheckpointStore } from "../src/checkpoint-store.ts";
import type { JobResult } from "../src/crew.ts";
import { readLines, readStepLog, temporaryDirectory } from "./helpers.ts";

const SCRIPT = fileURLToPath(new URL("./fixtures/crew-process.ts", import.meta.url));

interface CrewProcess {
  root: string;
  hangInAttempt: number;
  tests: "pass" | "fail";
}

function startProcess({ root, hangInAttempt, tests }: CrewProcess) {
  const child = spawn(process.execPath, [SCRIPT, root, String(hangInAttempt), tests], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  onTestFinished(() => void child.kill("SIGKILL"));
  return child;
}

async function killDuringFix(child: ChildProcess, calls: string): Promise<void> {
  await vi.waitFor(async () => {
    expect(existsSync(calls)).toBe(true);
    expect(await readLines(calls)).toContain("hanging");
  }, { timeout: 30_000, interval: 25 });
  const exited = once(child, "exit");
  expect(child.kill("SIGKILL")).toBe(true);
  expect(await exited).toEqual([null, "SIGKILL"]);
}

/** Kills a first process in the given fix attempt, then lets a second one finish the job. */
async function crashAndRestart(hangInAttempt: number, tests: "pass" | "fail") {
  const root = await temporaryDirectory();
  const calls = path.join(root, "calls.txt");
  await killDuringFix(startProcess({ root, hangInAttempt, tests }), calls);
  const before = await readLines(calls);
  const saved = await createFileCheckpointStore(path.join(root, "state")).load("crash-job");

  const restarted = startProcess({ root, hangInAttempt: 0, tests });
  const [output, [exitCode]] = await Promise.all([text(restarted.stdout), once(restarted, "exit")]);
  expect(exitCode).toBe(0);
  const after = (await readLines(calls)).slice(before.length);
  return { root, before, after, saved, results: JSON.parse(output) as JobResult[] };
}

test("a job killed during the fix step resumes there and does not repeat finished steps", async () => {
  const { root, before, after, saved, results } = await crashAndRestart(1, "pass");

  expect(before).toEqual(["claim", "worktree", "fix", "hanging"]);
  expect(saved?.checkpoint?.nextNodeIds).toEqual(["fix"]);
  expect(after).toEqual(["fix", "tests", "skeptic", "push", "babysit", "merge"]);
  expect(results).toMatchObject([{ finished: true, state: { outcome: "merged", attempt: 1 } }]);

  const log = await readStepLog(root);
  const started = log.filter(({ event }) => event === "started").map(({ step }) => step);
  expect(started).toEqual([
    "claim", "worktree", "fix", "fix", "tests", "skeptic", "push", "babysit", "merge", "log",
  ]);
}, 60_000);

test("a restart during the retry does not grant another try", async () => {
  const { before, after, results } = await crashAndRestart(2, "fail");

  expect(before).toEqual(["claim", "worktree", "fix", "tests", "fix", "hanging"]);
  expect(after).toEqual(["fix", "tests"]);
  expect(results).toMatchObject([{ finished: true, state: { outcome: "parked", attempt: 2 } }]);
}, 60_000);
