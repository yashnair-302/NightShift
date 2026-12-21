import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { renameWithRetry, writeFileAtomic } from "../src/atomic-file.ts";
import { createFileCheckpointStore } from "../src/checkpoint-store.ts";
import { initialState } from "../src/job.ts";
import { createFileStepLog } from "../src/step-log.ts";
import { createSteps } from "../src/steps.ts";
import { createStubPorts } from "../src/stub-ports.ts";
import { readLines, temporaryDirectory } from "./helpers.ts";

const job = { id: "job-1", title: "Fix one thing", instructions: "Fix it." };
const fileError = (code: string) => Object.assign(new Error(code), { code });

test("an atomic write replaces the file and leaves no temporary file", async () => {
  const directory = await temporaryDirectory();
  const file = path.join(directory, "nested", "a.json");
  await writeFileAtomic(file, "old");
  await writeFileAtomic(file, "new");

  expect(await readFile(file, "utf8")).toBe("new");
  expect(await readdir(path.dirname(file))).toEqual(["a.json"]);
});

test("a rename is tried again while the file is busy", async () => {
  const move = vi.fn().mockRejectedValueOnce(fileError("EPERM")).mockResolvedValue(undefined);
  await renameWithRetry("a", "b", move);
  expect(move).toHaveBeenCalledTimes(2);
});

test("a rename gives up on other errors at once, and on a busy file in the end", async () => {
  const missing = vi.fn().mockRejectedValue(fileError("ENOENT"));
  await expect(renameWithRetry("a", "b", missing)).rejects.toThrow("ENOENT");
  expect(missing).toHaveBeenCalledTimes(1);

  const busy = vi.fn().mockRejectedValue(fileError("EBUSY"));
  await expect(renameWithRetry("a", "b", busy)).rejects.toThrow("EBUSY");
  expect(busy).toHaveBeenCalledTimes(6);
});

test("the store lists saved jobs and ignores a half-written temporary file", async () => {
  const directory = await temporaryDirectory();
  const store = createFileCheckpointStore(directory);
  const record = { version: 1 as const, job, checkpoint: null };
  await store.save(record);
  await writeFile(path.join(directory, "job-job-2.json.tmp"), '{"version":');

  expect(await store.list()).toEqual([record]);
  expect(await store.load("job-2")).toBeUndefined();
});

test("the store is empty before the first save", async () => {
  const directory = await temporaryDirectory();
  expect(await createFileCheckpointStore(path.join(directory, "none")).list()).toEqual([]);
});

test.each([
  ["broken JSON", "{", "not valid JSON"],
  ["null", "null", "not a version 1 record"],
  ["a job without instructions", '{"version":1,"job":{"id":"job-1"},"checkpoint":null}', "not a version 1 record"],
  ["another job", '{"version":1,"job":{"id":"other"},"checkpoint":null}', "not a version 1 record"],
])("the store refuses a file with %s", async (_name, contents, message) => {
  const directory = await temporaryDirectory();
  await writeFile(path.join(directory, "job-job-1.json"), contents);
  await expect(createFileCheckpointStore(directory).load("job-1")).rejects.toThrow(message);
});

test("the store reports a read error that is not a missing file", async () => {
  const directory = await temporaryDirectory();
  await mkdir(path.join(directory, "job-job-1.json"));
  await expect(createFileCheckpointStore(directory).load("job-1")).rejects.toThrow("EISDIR");
});

test.each(["", "../escape", "a:b", "Upper"])("the job id %j is refused", async (id) => {
  const store = createFileCheckpointStore(await temporaryDirectory());
  await expect(async () => store.load(id)).rejects.toThrow("Invalid job id");
});

test("a log line has the time, job id, step and attempt", async () => {
  const directory = await temporaryDirectory();
  const log = createFileStepLog(directory, () => new Date("2026-12-21T18:30:00Z"));
  await log.write({ jobId: "job-1", step: "fix", attempt: 2, event: "started" });

  expect(await readLines(path.join(directory, "steps.jsonl"))).toEqual([
    '{"time":"2026-12-21T18:30:00.000Z","jobId":"job-1","step":"fix","attempt":2,"event":"started"}',
  ]);
});

test("merge refuses a job without a pull request", async () => {
  await expect(createSteps(createStubPorts()).merge(initialState(job))).rejects.toThrow("no pull request");
});
