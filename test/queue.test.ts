import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { DamagedCheckpoint } from "../src/checkpoint-store.ts";
import type { Job } from "../src/job.ts";
import { createFileQueue } from "../src/queue.ts";
import { SetupError } from "../src/setup-error.ts";
import { temporaryDirectory } from "./helpers.ts";

const job = (id: string): Job => ({ id, title: id, instructions: "Fix it." });

async function setUp(finishedEarlier: string[] = []) {
  const root = await temporaryDirectory();
  const file = path.join(root, "queue.json");
  const queue = createFileQueue({ file, hasFinished: async (id) => finishedEarlier.includes(id) });
  const statuses = async () => (await queue.entries()).map(({ job: { id }, status, reason }) => [id, status, reason]);
  return { file, queue, statuses };
}

test("jobs are queued in order, claimed, finished or skipped, and the file says so", async () => {
  const { queue, file, statuses } = await setUp();
  expect(await queue.next()).toBeUndefined();
  expect(await queue.plan([job("a"), job("b")], [{ job: job("c"), reason: "held back" }])).toEqual({ queued: ["a", "b"], finishedBefore: [] });
  expect((await queue.next())?.job.id).toBe("a");
  await queue.claim(job("a"));
  await queue.claim(job("a"));
  await queue.finish("a", "merged");
  await queue.claim(job("b"));
  await queue.skip("b", "stopped: no network");
  expect(await statuses()).toEqual([["a", "finished", "merged"], ["b", "skipped", "stopped: no network"], ["c", "skipped", "held back"]]);
  const saved = JSON.parse(await readFile(file, "utf8")) as { version: number; entries: unknown[] };
  expect(saved.version).toBe(1);
  expect(saved.entries[0]).toMatchObject({ job: { id: "a" }, updatedAt: expect.any(String) });
  await expect(queue.finish("z", "x")).rejects.toThrow("not in the queue");
});

test("a finished job never runs or is queued again, also one from an earlier night", async () => {
  const { queue, statuses } = await setUp(["old"]);
  await queue.plan([job("a")], []);
  await queue.claim(job("a"));
  await queue.finish("a", "parked");
  expect(await queue.plan([job("old"), job("a"), job("b")], [])).toEqual({ queued: ["b"], finishedBefore: ["old", "a"] });
  await expect(queue.claim(job("a"))).rejects.toThrow("already finished");
  expect(await statuses()).toEqual([["a", "finished", "parked"], ["b", "queued", null]]);
});

test("a new plan replaces queued and skipped jobs, but keeps the running one first", async () => {
  const { queue, statuses } = await setUp();
  await queue.plan([job("a"), job("b"), job("c")], []);
  await queue.claim(job("b"));
  await queue.plan([job("d"), job("b")], [{ job: job("a"), reason: "held" }]);
  expect(await statuses()).toEqual([["b", "running", null], ["d", "queued", null], ["a", "skipped", "held"]]);
  expect((await queue.next())?.job.id).toBe("b");
});

test("a job whose saved state cannot be read is held back with the reason, and other errors are thrown", async () => {
  const file = path.join(await temporaryDirectory(), "queue.json");
  const withError = (error: Error) => createFileQueue({ file, hasFinished: async (id) => (id === "a" ? Promise.reject(error) : false) });
  const queue = withError(new DamagedCheckpoint("cannot be read"));
  expect(await queue.plan([job("a"), job("b")], [])).toEqual({ queued: ["b"], finishedBefore: [] });
  expect((await queue.entries()).map(({ job: { id }, status, reason }) => [id, status, reason])).toEqual([["b", "queued", null], ["a", "skipped", "cannot be read"]]);
  await expect(withError(new Error("strange")).plan([job("a")], [])).rejects.toThrow("strange");
});

test("a queue keeps what a job repeats, and refuses one that is broken", async () => {
  const { queue } = await setUp();
  const repeats = { jobId: "a", baseCommit: "base-1" };
  await queue.plan([{ ...job("a-r2"), repeats }], []);
  expect((await queue.entries())[0]!.job.repeats).toEqual(repeats);
  await queue.plan([{ ...job("a-r2"), repeats: { ...repeats, jobId: "" } }], []);
  await expect(queue.entries()).rejects.toThrow("not a version 1 queue");
});

test("a job claimed outside a plan is added as running", async () => {
  const { queue, statuses } = await setUp();
  await queue.claim(job("hand"));
  expect(await statuses()).toEqual([["hand", "running", null]]);
});

test("a crash while the queue is written leaves the old queue, and the next write works", async () => {
  const { queue, file, statuses } = await setUp();
  await queue.plan([job("a")], []);
  // The crash came after the temporary file was started, before it replaced the queue.
  await writeFile(`${file}.tmp`, '{"version":1,"entr');
  expect(await statuses()).toEqual([["a", "queued", null]]);
  await queue.claim(job("a"));
  expect(await statuses()).toEqual([["a", "running", null]]);
});

test.each(["{", "[]", '{"version":2,"entries":[]}', '{"version":1,"entries":[{"job":{"id":"Bad id"}}]}'])(
  "a broken queue file %j stops the shift with a clear message",
  async (text) => {
    const { queue, file } = await setUp();
    await writeFile(file, text);
    await expect(queue.next()).rejects.toThrow(SetupError);
    await expect(queue.next()).rejects.toThrow("not a version 1 queue");
  },
);

test("the same job twice in the file is broken too", async () => {
  const { queue, file } = await setUp();
  const entry = { job: job("a"), status: "queued", reason: null, updatedAt: "now" };
  await writeFile(file, JSON.stringify({ version: 1, entries: [entry, entry] }));
  await expect(queue.entries()).rejects.toThrow("not a version 1 queue");
});
