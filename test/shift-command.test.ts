import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { runCli } from "../src/cli.ts";
import { updateJobId } from "../src/dependency-scout.ts";
import type { QueueEntry } from "../src/queue.ts";
import { fastClock, stubSonar } from "./fake-sonar.ts";
import { seamsFor, sonarAnswer, writeFakes } from "./fake-services.ts";
import type { FakeAnswer } from "./fixtures/fake-claude.ts";
import type { FakeDocker } from "./fixtures/fake-docker.ts";
import { readStepLog } from "./helpers.ts";
import { createTarget, gitIn, planRuns, settingsFor } from "./target-repo.ts";

const LIMIT = 120_000;
const NOW = Date.parse("2026-12-21T18:00:00Z");
const manifest = (range: string) => `${JSON.stringify({ name: "target", dependencies: { "left-pad": range } }, null, 2)}\n`;
const LOCKFILE = JSON.stringify({
  lockfileVersion: 3, packages: { "": { dependencies: { "left-pad": "^1.2.0" } }, "node_modules/left-pad": { version: "1.2.0" } },
});
const JOB_ID = updateJobId("left-pad", "1.3.0");

async function setUp(docker: Partial<FakeDocker> = {}) {
  const target = await createTarget();
  await writeFile(path.join(target.repo, "package.json"), manifest("^1.2.0"));
  await writeFile(path.join(target.repo, "package-lock.json"), LOCKFILE);
  await writeFile(path.join(target.repo, "a.txt"), "original\n");
  gitIn(target.repo, "add", "--all");
  gitIn(target.repo, "commit", "--quiet", "-m", "Packages");
  gitIn(target.repo, "push", "--quiet", "origin", "master");
  const { folder: planFolder, recorded } = await planRuns(target.root, [{ write: { "package.json": manifest("^1.3.0") } }]);
  const answers: FakeAnswer[] = [{ result: JSON.stringify({ decisions: [{ id: JOB_ID, verdict: "safe", reason: "A small step." }] }) }];
  const npm = {
    outdated: { "left-pad": { current: "1.2.0", wanted: "1.3.0", latest: "1.3.0" } },
    times: { "left-pad": { "1.3.0": new Date(NOW - 30 * 24 * 60 * 60_000).toISOString() } },
  };
  const services = await writeFakes(target.root, target.origin, {}, { npm, ...docker }, answers);
  await mkdir(path.join(services, "fs", "work", "project"), { recursive: true });
  await writeFile(path.join(services, "fs", "work", "project", "package-lock.json"), LOCKFILE);
  const file = path.join(target.root, "settings.json");
  await writeFile(file, JSON.stringify(settingsFor(target)));
  stubSonar(({ path: address }) => {
    const master = gitIn(target.origin, "rev-parse", "master");
    if (address === "api/project_analyses/search") {
      return { analyses: [{ key: master, revision: master }] };
    }
    const branch = gitIn(target.origin, "for-each-ref", "--format=%(objectname)", `refs/heads/nightshift/${JOB_ID}`);
    return sonarAnswer(address, branch || master);
  });
  const print = vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => {
    print.mockRestore();
    errors.mockRestore();
  });
  const seams = { ...seamsFor(services, planFolder), clock: fastClock(NOW) };
  return { ...target, file, seams, recorded, print, errors, shift: (...args: string[]) => runCli(["shift", file, ...args], target.root, seams) };
}

test("a shift finds a package update, runs and merges it, looks again, waits, and rechecks at the end", async () => {
  const { shift, root, origin, print, recorded } = await setUp();
  expect(await shift("--until", "2026-12-21T18:30:00Z")).toBe(0);

  expect(await recorded()).toHaveLength(1);
  expect(gitIn(origin, "show", "master:package.json")).toBe(manifest("^1.3.0").trim());
  const queue = JSON.parse(await readFile(path.join(root, "state", "queue.json"), "utf8")) as { entries: QueueEntry[] };
  expect(queue.entries).toMatchObject([{ job: { id: JOB_ID, mayMergeAlone: true }, status: "finished", reason: expect.stringContaining("merged") }]);
  const skipped = JSON.parse(await readFile(path.join(root, "state", "scouts", "dependencies", "skipped.json"), "utf8")) as object;
  expect(skipped).toMatchObject({ jobsInOrder: [], skipped: [{ name: "left-pad", reason: expect.stringContaining("does not say which version is installed") }] });

  const log = await readStepLog(root);
  const shiftLines = log.filter(({ jobId }) => jobId === "shift").map(({ step, event }) => `${step} ${event}`);
  expect(shiftLines.slice(0, 4)).toEqual(["shift started", "shift started", "queue finished", "shift started"]);
  expect(shiftLines).toContain("shift waiting");
  expect(shiftLines.at(-1)).toBe("shift finished");
  expect(log.at(-1)!.time).toBe("2026-12-21T18:30:00.000Z");
  const lines = print.mock.calls.map(([line]) => String(line));
  expect(lines.some((line) => line.endsWith("shift finished: 1 jobs ran, 1 merged"))).toBe(true);
  expect(lines.some((line) => line.includes(`job ${JOB_ID}: merged`))).toBe(true);
}, LIMIT);

test("a wrong call, a wrong end time and a setup problem stop the shift with exit code 2", async () => {
  const { shift, errors } = await setUp({ running: false });
  expect(await shift()).toBe(2);
  expect(errors).toHaveBeenLastCalledWith(expect.stringContaining("shift <settings.json> --until"));
  expect(await shift("--until", "soon")).toBe(2);
  expect(errors).toHaveBeenLastCalledWith(expect.stringContaining("needs a time such as 06:00"));
  expect(await shift("--until", "07:00")).toBe(2);
  expect(errors).toHaveBeenLastCalledWith(expect.stringContaining("container test-container does not answer"));
}, LIMIT);
