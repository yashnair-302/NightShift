import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test, vi } from "vitest";
import { SetupError } from "../src/setup-error.ts";
import { lockAddress, lockState } from "../src/state-lock.ts";
import { temporaryDirectory } from "./helpers.ts";
import { gitIn, settingsFor } from "./target-repo.ts";

const LIMIT = 90_000;
const SCRIPT = fileURLToPath(new URL("./fixtures/cli-process.ts", import.meta.url));

async function setUp() {
  const root = await temporaryDirectory();
  const repo = path.join(root, "target");
  await mkdir(repo);
  gitIn(repo, "init", "--quiet", "--initial-branch=master");
  gitIn(repo, "commit", "--quiet", "--allow-empty", "-m", "Start");
  const settings = path.join(root, "settings.json");
  await writeFile(settings, JSON.stringify(settingsFor({ repo, worktreesFolder: path.join(root, "worktrees") })));
  const job = path.join(root, "job.json");
  await writeFile(job, JSON.stringify({ id: "job-1", title: "t", instructions: "i" }));
  const start = (...args: string[]): ChildProcess => {
    // The stand-ins for gh and Docker start in the temporary folder and count their calls there.
    const env = { ...process.env, TEMP: root, TMP: root, TMPDIR: root };
    const child = spawn(process.execPath, [SCRIPT, ...args], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    onTestFinished(() => void child.kill("SIGKILL"));
    return child;
  };
  const finish = async (...args: string[]) => {
    const child = start(...args);
    const [errors, [exitCode]] = await Promise.all([text(child.stderr!), once(child, "exit")]);
    return { errors, exitCode: exitCode as number | null };
  };
  /** How often gh and Docker were asked, which every run does only once it has the lock. */
  const asked = async () => (await readFile(path.join(root, "called.txt"), "utf8").catch(() => "")).split("\n").length - 1;
  const waitForQuestions = (number: number) => vi.waitFor(async () => expect(await asked()).toBe(number), { timeout: 30_000, interval: 25 });
  return { root, settings, job, start, finish, asked, waitForQuestions };
}

test("a second start ends at once with exit code 2 and changes no file, and one right after a kill works", async () => {
  const { root, settings, job, start, finish, asked, waitForQuestions } = await setUp();
  const first = start("shift", settings, "--until", "06:00");
  await waitForQuestions(2);
  const before = await readdir(root);

  // At the same time, because the first one gives up when gh does not answer for long enough.
  const others = [["shift", settings, "--until", "06:00"], [settings, job], [settings]].map((args) => finish(...args));
  for (const { errors, exitCode } of await Promise.all(others)) {
    expect(errors).toContain("Another NightShift run already works with");
    expect(exitCode).toBe(2);
  }
  expect(await readdir(root)).toEqual(before);
  expect(before).not.toContain("runs");
  expect(before).not.toContain("state");
  expect(await asked()).toBe(2);
  // It needs no lock, so it only says that there is nothing to report on.
  expect((await finish("report", settings)).errors).toContain("no shift to report on");

  const exited = once(first, "exit");
  first.kill("SIGKILL");
  await exited;
  start(settings, job);
  await waitForQuestions(4);
}, LIMIT);

test("babysit is not stopped by a running shift", async () => {
  const { settings, root, finish } = await setUp();
  const lock = await lockState(path.join(root, "state"));
  onTestFinished(() => lock.release());
  const { errors, exitCode } = await finish("babysit", settings);
  expect([errors, exitCode]).toEqual(["", 0]);
}, LIMIT);

test("the lock belongs to the real folder, is given back, and makes no file", async () => {
  const root = await temporaryDirectory();
  const folder = path.join(root, "state");
  const lock = await lockState(folder);
  await expect(lockState(folder)).rejects.toThrow(SetupError);
  expect(await readdir(root)).toEqual([]);
  const other = await lockState(path.join(root, "other"));
  await other.release();
  await lock.release();
  await (await lockState(folder)).release();

  const address = await lockAddress(folder);
  await mkdir(folder);
  expect(await lockAddress(folder)).toBe(address);
  expect(await lockAddress(path.join(root, "x", "..", "state"))).toBe(address);
});

test("the address fits each system", async () => {
  const folder = path.join(await temporaryDirectory(), "State");
  const name = "nightshift-[0-9a-f]{32}";
  expect(await lockAddress(folder, "win32")).toMatch(new RegExp(String.raw`^\\\\\.\\pipe\\${name}$`));
  expect((await lockAddress(folder, "linux")).startsWith("\0nightshift-")).toBe(true);
  expect(await lockAddress(folder, "darwin")).toMatch(new RegExp(String.raw`${name}\.sock$`));
  // Only Windows sees no difference between capital and small letters.
  const small = path.join(path.dirname(folder), "state");
  expect(await lockAddress(small, "win32")).toBe(await lockAddress(folder, "win32"));
  expect(await lockAddress(small, "linux")).not.toBe(await lockAddress(folder, "linux"));
});

test("a link to the folder leads to the same lock", async () => {
  const root = await temporaryDirectory();
  await mkdir(path.join(root, "state"));
  await symlink(path.join(root, "state"), path.join(root, "link"), "junction");
  expect(await lockAddress(path.join(root, "link"))).toBe(await lockAddress(path.join(root, "state")));
});
