import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";
import { createFileCheckpointStore } from "../src/checkpoint-store.ts";
import type { CrewOptions } from "../src/crew.ts";
import type { Ports } from "../src/ports.ts";
import { createFileStepLog, type StepLogEntry } from "../src/step-log.ts";

export async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "nightshift-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return directory;
}

export function crewOptions(root: string, ports: Ports): CrewOptions {
  return {
    ports,
    checkpoints: createFileCheckpointStore(path.join(root, "state")),
    log: createFileStepLog(path.join(root, "runs")),
  };
}

export async function readLines(file: string): Promise<string[]> {
  return (await readFile(file, "utf8")).split("\n").filter((line) => line !== "");
}

export async function readStepLog(root: string): Promise<(StepLogEntry & { time: string })[]> {
  const lines = await readLines(path.join(root, "runs", "steps.jsonl"));
  return lines.map((line) => JSON.parse(line) as StepLogEntry & { time: string });
}
