import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { runCli } from "../src/cli.ts";
import { loadJob, loadSettings, readAutoMerge } from "../src/settings.ts";
import { seamsFor, writeFakes } from "./fake-services.ts";
import type { FakeDocker } from "./fixtures/fake-docker.ts";
import type { FakeGitHub } from "./fixtures/fake-gh.ts";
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

test.each(["reportIssue", "groupSmallUpdates"])("a settings file from before %s existed means false, and a wrong value is refused", async (name) => {
  const { file } = await setUp({ [name]: undefined });
  expect(await loadSettings(file)).toMatchObject({ [name]: false });
  const wrong = await setUp({ [name]: "yes" });
  await expect(loadSettings(wrong.file)).rejects.toThrow(`"${name}" must be true or false`);
});

test("the example file has exactly the known settings", async () => {
  const example = JSON.parse(await readFile("settings.example.json", "utf8")) as object;
  expect(Object.keys(example)).toEqual(Object.keys(settingsFor({ repo: "", worktreesFolder: "" })));
  expect(example).toMatchObject({ autoMerge: false, reportIssue: false, groupSmallUpdates: true, maxMergeFiles: null, maxMergeLines: null, flakyCheckSeconds: 900 });
});

test.each(["maxMergeFiles", "maxMergeLines"])("%s may be null for no limit, or a whole number", async (name) => {
  for (const [value, isAccepted] of [[null, true], [1, true], [0, false], [1.5, false], ["2", false], [false, false]] as const) {
    const { file } = await setUp({ [name]: value });
    const result = await loadSettings(file).then(() => "", (reason: Error) => reason.message);
    expect(result.includes(`"${name}" must be a whole number of at least 1, or null for no limit`)).toBe(!isAccepted);
  }
});

test.each([[0, true], [900, true], [-1, false], [1.5, false], ["900", false]])("flakyCheckSeconds %j is accepted: %s", async (flakyCheckSeconds, isAccepted) => {
  const { file } = await setUp({ flakyCheckSeconds });
  const result = await loadSettings(file).then(() => "", (reason: Error) => reason.message);
  expect(result.includes('"flakyCheckSeconds" must be 0, or a whole number of seconds')).toBe(!isAccepted);
  expect(result === "").toBe(isAccepted);
});

test("every wrong value is reported at once", async () => {
  const { file } = await setUp({
    targetRepo: "relative", baseBranch: "--force", gitExecutable: "git", model: undefined, effort: "huge", timeLimitSeconds: 0, typo: 1,
    sonarProjectKey: "a b", authorName: "A <a@b>", authorEmail: "nobody", claudeExecutable: "claude", gateTimeLimitSeconds: 1.5,
    githubRepo: "https://github.com/owner/target", ghExecutable: "gh", dockerExecutable: "docker", containerName: "--all",
    containerProjectFolder: "/work/../etc", testCommands: ["npm test"], maxMergeFiles: 0, autoMerge: "false", maxMergeLines: undefined,
  });
  const error = await loadSettings(file).catch((reason: Error) => reason.message);
  for (const text of [
    '"targetRepo" must be a full path', '"baseBranch" must be a name', '"model" is missing',
    '"gitExecutable" must be a full path',
    '"effort" must be one of', '"timeLimitSeconds" must be a whole number', '"typo" is not a setting',
    '"sonarProjectKey" must be', '"authorName" must be', '"authorEmail" must be', '"claudeExecutable" must be a full path',
    '"gateTimeLimitSeconds" must be', '"githubRepo" must be a GitHub repo', '"ghExecutable" must be a full path',
    '"dockerExecutable" must be a full path', '"containerName" must be', '"containerProjectFolder" must be',
    '"testCommands" must be a list of commands', '"maxMergeFiles" must be', '"maxMergeLines" is missing', '"autoMerge" must be true or false',
  ]) {
    expect(error).toContain(text);
  }
});

test("a folder clash and missing programs are explained", async () => {
  const { file, root, repo } = await setUp();
  const values = JSON.parse(await readFile(file, "utf8")) as object;
  const attempt = async (changes: object) => {
    await writeFile(file, JSON.stringify({ ...values, ...changes }));
    return loadSettings(file).catch((reason: Error) => reason.message);
  };
  const none = path.join(root, "none.exe");
  const missing = await attempt({ ghExecutable: none, dockerExecutable: none, tirionExecutable: none });
  for (const name of ["ghExecutable", "dockerExecutable", "tirionExecutable"]) {
    expect(missing).toContain(`"${name}" was not found`);
  }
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
  await writeFile(file, JSON.stringify({ id: "job-1", title: "Fix", instructions: "Fix it.", rule: 5 }));
  await expect(loadJob(file)).rejects.toThrow('a text for "rule"');
  await writeFile(file, JSON.stringify({ id: "job-1", title: "Fix", instructions: "Fix it.", issues: [{ line: "1" }] }));
  await expect(loadJob(file)).rejects.toThrow('a list for "issues"');
  await writeFile(file, JSON.stringify({ id: "job-1", title: "Fix", instructions: "Fix it.", replaces: { number: 1 } }));
  await expect(loadJob(file)).rejects.toThrow('must not have "replaces"');
  await writeFile(file, JSON.stringify({ id: "job-1", title: "Fix", instructions: "Fix it.", repeats: { jobId: "job-0" } }));
  await expect(loadJob(file)).rejects.toThrow('must not have "repeats"');
  await writeFile(file, JSON.stringify({ id: "job-1", title: "Fix", instructions: "Fix it.", earlierTry: { jobId: "job-0" } }));
  await expect(loadJob(file)).rejects.toThrow('must not have "earlierTry"');
  await writeFile(file, JSON.stringify({ id: "job-1", title: "Fix", instructions: "Fix it.", approved: { key: "k", solution: { kind: "time", seconds: 1 } } }));
  await expect(loadJob(file)).rejects.toThrow('must not have "approved"');
  await expect(readAutoMerge(file)).rejects.toThrow('true or false for "autoMerge"');
});

test("the command line explains a setup problem and exits with 2", async () => {
  const print = vi.spyOn(console, "error").mockImplementation(() => {});
  const { root, file } = await setUp({ autoMerge: undefined });
  expect(await runCli([], root)).toBe(2);
  expect(await runCli([file], root)).toBe(2);
  expect(print.mock.calls.map(([text]) => String(text))).toEqual([
    expect.stringContaining("Usage:"), expect.stringContaining('"autoMerge" is missing'),
  ]);
  print.mockRestore();
});

test.each<[string, Partial<FakeGitHub>, Partial<FakeDocker>, string[]]>([
  ["another account", { login: "someone" }, {}, ['signed in as someone, but "githubRepo" belongs to owner']],
  ["a repo that cannot be used", {
    repo: { full_name: "owner/target", archived: true, default_branch: "main", permissions: { push: false } },
  }, {}, ["is archived", "may not push", "the default branch of owner/target is main"]],
  ["no sign-in and no container", { failures: [{ on: "user", stderr: "To get started with GitHub CLI, please run:  gh auth login", exitCode: 4 }] },
    { running: false }, ['Run "gh auth login"', "container test-container does not answer"]],
  ["an unknown repo", { failures: [{ on: "repos/owner/target", stderr: "gh: Not Found (HTTP 404)" }] }, {}, ['"githubRepo" cannot be read']],
])("%s stops the crew at the start, with an explanation", async (_name, github, docker, texts) => {
  const print = vi.spyOn(console, "error").mockImplementation(() => {});
  const { root, file, origin } = await setUp();
  const seams = seamsFor(await writeFakes(root, origin, github, docker), "");
  expect(await runCli([file], root, seams)).toBe(2);
  const message = String(print.mock.calls[0]![0]);
  for (const text of texts) {
    expect(message).toContain(text);
  }
  print.mockRestore();
}, 30_000);

test("an origin that is not the fork stops the crew, and its address is not shown", async () => {
  const print = vi.spyOn(console, "error").mockImplementation(() => {});
  const { root, file, repo, origin } = await setUp();
  const { isExpectedAddress: _unused, ...seams } = seamsFor(await writeFakes(root, origin), "");
  const attempt = async (...command: string[]) => {
    gitIn(repo, "remote", "set-url", ...command);
    return [await runCli([file], root, seams), String(print.mock.calls.at(-1)?.[0])];
  };
  const tokenAddress = "https://user:hidden-value@github.com/owner/target.git";
  expect(await attempt("origin", tokenAddress)).toEqual([2, expect.stringContaining('fetch address of "origin"')]);
  expect(JSON.stringify(print.mock.calls)).not.toContain("hidden-value");
  expect(await attempt("origin", "https://github.com/original/target.git")).toEqual([2, expect.stringContaining("must be exactly")]);
  gitIn(repo, "remote", "set-url", "origin", "https://github.com/Owner/target.git");
  expect(await attempt("--push", "origin", "https://github.com/original/target.git")).toEqual([
    2, expect.stringContaining('push address of "origin"'),
  ]);
  print.mockClear();
  gitIn(repo, "remote", "set-url", "--push", "origin", "https://github.com/owner/target");
  expect(await runCli([file], root, seams)).toBe(0);
  print.mockRestore();
}, 60_000);

test("the command line runs a job from its files", async () => {
  const print = vi.spyOn(console, "log").mockImplementation(() => {});
  const { root, file, repo, origin } = await setUp();
  const { tirionArguments: _unused, ...seams } = seamsFor(await writeFakes(root, origin), "");
  const jobFile = path.join(root, "job.json");
  await writeFile(jobFile, JSON.stringify({ id: "job-1", title: "Fix", instructions: "Fix it." }));

  // The executable here is Node itself. It does not know Tirion's options, so both attempts fail.
  expect(await runCli([file, jobFile], root, seams)).toBe(0);
  expect(print).toHaveBeenCalledWith(expect.stringContaining("job-1: parked (Tirion exited with code"));
  expect(gitIn(repo, "rev-list", "--count", "nightshift/job-1")).toBe("1");
  print.mockRestore();
}, 30_000);
