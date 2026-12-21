import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { runCli } from "../src/cli.ts";
import { loadJob, loadSettings } from "../src/settings.ts";
import { createTarget, gitIn, settingsFor } from "./target-repo.ts";

async function setUp(changes: Record<string, unknown> = {}) {
  const target = await createTarget();
  const file = path.join(target.root, "settings.json");
  await writeFile(file, JSON.stringify({ ...settingsFor(target), ...changes }));
  return { ...target, file };
}

test("good settings are accepted", async () => {
  const target = await setUp();
  expect(await loadSettings(target.file)).toEqual(settingsFor(target));
});

test("the example file has exactly the known settings", async () => {
  const example = JSON.parse(await readFile("settings.example.json", "utf8")) as object;
  expect(Object.keys(example)).toEqual(Object.keys(settingsFor({ repo: "", worktreesFolder: "" })));
});

test("every wrong value is reported at once", async () => {
  const { file } = await setUp({
    targetRepo: "relative", baseBranch: "--force", gitExecutable: "git", model: undefined, effort: "huge", timeLimitSeconds: 0, typo: 1,
    sonarProjectKey: "a b", authorName: "A <a@b>", authorEmail: "nobody", claudeExecutable: "claude", gateTimeLimitSeconds: 1.5,
  });
  const error = await loadSettings(file).catch((reason: Error) => reason.message);
  for (const text of [
    '"targetRepo" must be a full path', '"baseBranch" must be a name', '"model" is missing',
    '"gitExecutable" must be a full path',
    '"effort" must be one of', '"timeLimitSeconds" must be a whole number', '"typo" is not a setting',
    '"sonarProjectKey" must be', '"authorName" must be', '"authorEmail" must be', '"claudeExecutable" must be a full path',
    '"gateTimeLimitSeconds" must be',
  ]) {
    expect(error).toContain(text);
  }
});

test("a missing branch, folder clash and missing Tirion are explained", async () => {
  const { file, root, repo } = await setUp();
  const values = JSON.parse(await readFile(file, "utf8")) as object;
  const attempt = async (changes: object) => {
    await writeFile(file, JSON.stringify({ ...values, ...changes }));
    return loadSettings(file).catch((reason: Error) => reason.message);
  };
  const none = path.join(root, "none.exe");
  const both = await attempt({ baseBranch: "nope", tirionExecutable: none });
  expect(both).toContain('"baseBranch" does not exist');
  expect(both).toContain('"tirionExecutable" was not found');
  expect(await attempt({ claudeExecutable: none })).toContain('"claudeExecutable" was not found');
  if (process.platform === "win32") {
    expect(await attempt({ claudeExecutable: file })).toContain("must be claude.exe itself");
  }
  expect(await attempt({ worktreesFolder: path.join(repo, "inside") })).toContain("must not contain each other");
  expect(await attempt({ worktreesFolder: root })).toContain("must not contain each other");
  expect(await attempt({ worktreesFolder: file })).toContain("is not a folder");
  await mkdir(path.join(repo, "sub"));
  expect(await attempt({ targetRepo: path.join(repo, "sub") })).toContain("must be the top folder");
  expect(await attempt({ targetRepo: path.join(root, "none") })).toContain("is not a git repo");
});

test("a missing or wrong git is explained, without blaming the repo", async () => {
  const { file, root } = await setUp({ gitExecutable: path.resolve("no-such-git.exe") });
  const missing = await loadSettings(file).catch((reason: Error) => reason.message);
  expect(missing).toContain('"gitExecutable" was not found');
  expect(missing).not.toContain("targetRepo");

  const values = JSON.parse(await readFile(file, "utf8")) as object;
  const attempt = async (gitExecutable: string) => {
    await writeFile(file, JSON.stringify({ ...values, gitExecutable }));
    return loadSettings(file).catch((reason: Error) => reason.message);
  };
  expect(await attempt(process.execPath)).toContain('"gitExecutable" does not run as git');
  expect(await attempt(root)).toContain('"gitExecutable" was not found');
});

test("unreadable settings and incomplete jobs are refused", async () => {
  const { file } = await setUp();
  await writeFile(file, "{");
  await expect(loadSettings(file)).rejects.toThrow("Cannot read");
  await writeFile(file, "[]");
  await expect(loadSettings(file)).rejects.toThrow("one JSON object");
  await writeFile(file, JSON.stringify({ id: "job-1", title: "Fix" }));
  await expect(loadJob(file)).rejects.toThrow('needs a "instructions" text');
  await writeFile(file, JSON.stringify({ id: "job-1", title: "Fix", instructions: "Fix it.", mayMergeAlone: "no" }));
  await expect(loadJob(file)).rejects.toThrow('"mayMergeAlone"');
});

test("the command line explains a setup problem and exits with 2", async () => {
  const print = vi.spyOn(console, "error").mockImplementation(() => {});
  const { root, file } = await setUp({ baseBranch: "nope" });
  expect(await runCli([], root)).toBe(2);
  expect(await runCli([file], root)).toBe(2);
  expect(print.mock.calls.map(([text]) => String(text))).toEqual([
    expect.stringContaining("Usage:"), expect.stringContaining('"baseBranch" does not exist'),
  ]);
  print.mockRestore();
});

test("the command line runs a job from its files", async () => {
  const print = vi.spyOn(console, "log").mockImplementation(() => {});
  const { root, file, repo } = await setUp();
  const jobFile = path.join(root, "job.json");
  await writeFile(jobFile, JSON.stringify({ id: "job-1", title: "Fix", instructions: "Fix it." }));

  // The executable here is Node itself. It does not know Tirion's options, so both attempts fail.
  expect(await runCli([file, jobFile], root)).toBe(0);
  expect(print).toHaveBeenCalledWith("job-1: parked");
  expect(gitIn(repo, "rev-list", "--count", "nightshift/job-1")).toBe("1");
  print.mockRestore();
}, 30_000);
