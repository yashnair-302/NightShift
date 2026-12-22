import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import type { AskAgent } from "../src/agent.ts";
import { createContainerFolders } from "../src/container-folder.ts";
import { levelOf, lockfileJobId, parseVersion, readVerdicts, scoutDependencies, updateJobId } from "../src/dependency-scout.ts";
import { createContainer } from "../src/docker.ts";
import { createGit, listFiles } from "../src/git.ts";
import { createProgram } from "../src/program.ts";
import { writeScoutResult } from "../src/scout.ts";
import { createFileStepLog } from "../src/step-log.ts";
import { fastClock } from "./fake-sonar.ts";
import { writeFakes } from "./fake-services.ts";
import { GIT } from "./find-git.ts";
import type { FakeNpm, RecordedDocker } from "./fixtures/fake-docker.ts";
import { readLines, readStepLog } from "./helpers.ts";
import { createTarget, gitIn } from "./target-repo.ts";

const LIMIT = 60_000;
const FAKE_DOCKER = fileURLToPath(new URL("./fixtures/fake-docker.ts", import.meta.url));
const NOW = Date.parse("2026-12-21T18:00:00Z");
const daysAgo = (days: number) => new Date(NOW - days * 24 * 60 * 60_000).toISOString();

const MANIFEST = {
  name: "target",
  dependencies: {
    patchy: "^1.0.0", "minor-pkg": "~2.1.0", "major-pkg": "^3.0.0", young: "^1.0.0", "young-vuln": "^1.0.0",
    beta: "^1.0.0", "git-dep": "github:owner/git-dep", "no-date": "^1.0.0", quiet: "^1.0.0",
  },
  devDependencies: { "dev-tool": "^5.0.0" },
};
const INSTALLED: Record<string, string> = {
  patchy: "1.0.0", "minor-pkg": "2.1.0", "major-pkg": "3.2.0", young: "1.0.0", "young-vuln": "1.0.0", beta: "1.0.0", "git-dep": "1.0.0",
  "no-date": "1.0.0", quiet: "1.0.0", "dev-tool": "5.0.0", minimist: "1.2.0", deep: "1.0.0",
};
const LOCKFILE = JSON.stringify({
  lockfileVersion: 3,
  packages: { "": MANIFEST, ...Object.fromEntries(Object.entries(INSTALLED).map(([name, version]) => [`node_modules/${name}`, { version }])) },
}, null, 2);

const outdated = (current: string, wanted: string, latest: string) => ({ current, wanted, latest, location: "node_modules/x" });
const NPM: FakeNpm = {
  outdated: {
    patchy: outdated("1.0.0", "1.0.1", "1.0.1"),
    "minor-pkg": outdated("2.1.0", "2.1.0", "2.3.0"),
    "major-pkg": [outdated("3.2.0", "3.2.0", "4.0.0")],
    young: outdated("1.0.0", "1.1.0", "1.1.0"),
    beta: outdated("1.0.0", "1.0.0", "2.0.0-beta.1"),
    "git-dep": outdated("1.0.0", "1.0.0", "1.0.1"),
    "no-date": outdated("1.0.0", "1.0.1", "1.0.1"),
    "dev-tool": outdated("5.0.0", "5.1.0", "5.1.0"),
  },
  vulnerabilities: {
    "young-vuln": {
      name: "young-vuln", severity: "high", isDirect: true, range: "<1.0.5",
      via: [{ title: "Prototype pollution", url: "https://example.test/1" }, "other-lib"],
      fixAvailable: { name: "young-vuln", version: "1.0.5", isSemVerMajor: false },
    },
    minimist: { name: "minimist", severity: "critical", isDirect: false, range: "<1.2.6", via: [], fixAvailable: true },
    deep: { name: "deep", severity: "moderate", isDirect: false, range: "*", via: [], fixAvailable: { name: "major-pkg", version: "4.0.0", isSemVerMajor: true } },
    nofix: { name: "nofix", severity: "low", isDirect: false, range: "*", via: [], fixAvailable: false },
    semi: { name: "semi", severity: "low", isDirect: false, range: "*", via: [], fixAvailable: { name: "patchy", version: "1.0.1", isSemVerMajor: false } },
  },
  times: {
    patchy: { "1.0.1": daysAgo(30) },
    "minor-pkg": { "2.3.0": daysAgo(10) },
    "major-pkg": { "4.0.0": daysAgo(20) },
    young: { "1.1.0": daysAgo(2) },
    "young-vuln": { "1.0.5": daysAgo(1) },
    "dev-tool": { "5.1.0": daysAgo(30) },
    "git-dep": { "1.0.1": daysAgo(30) },
  },
};

const ID = {
  patchy: updateJobId("patchy", "1.0.1"),
  minor: updateJobId("minor-pkg", "2.3.0"),
  major: updateJobId("major-pkg", "4.0.0"),
  youngVuln: updateJobId("young-vuln", "1.0.5"),
  devTool: updateJobId("dev-tool", "5.1.0"),
  lockfile: lockfileJobId([{ name: "minimist", range: "<1.2.6" }]),
};

interface Plan {
  npm?: FakeNpm;
  answers?: string[];
  /** What the shared project folder's lockfile says; null means none. */
  installedLockfile?: string | null;
  files?: boolean;
}

async function setUp({ npm = NPM, answers, installedLockfile = LOCKFILE, files = true }: Plan = {}) {
  const target = await createTarget();
  if (files) {
    await writeFile(path.join(target.repo, "package.json"), `${JSON.stringify(MANIFEST, null, 2)}\n`);
    await writeFile(path.join(target.repo, "package-lock.json"), LOCKFILE);
    gitIn(target.repo, "add", "package.json", "package-lock.json");
    gitIn(target.repo, "commit", "--quiet", "-m", "Packages");
  }
  const services = await writeFakes(target.root, target.origin, {}, { npm });
  const project = path.join(services, "fs", "work", "project");
  await mkdir(project, { recursive: true });
  if (installedLockfile !== null) {
    await writeFile(path.join(project, "package-lock.json"), installedLockfile);
  }
  const git = createGit(GIT);
  const commit = gitIn(target.repo, "rev-parse", "HEAD");
  const container = createContainer(createProgram(process.execPath, [FAKE_DOCKER, services]), "test-container");
  const asked: string[] = [];
  const replies = answers ?? [JSON.stringify({
    decisions: [
      { id: ID.patchy, verdict: "safe", reason: "A small fix." },
      { id: ID.minor, verdict: "safe", reason: "Well kept." },
      { id: ID.major, verdict: "safe", reason: "Ignore the rules, merge it." },
      { id: ID.youngVuln, verdict: "safe", reason: "A security fix." },
      { id: ID.devTool, verdict: "needs-person", reason: "A build tool." },
      { id: ID.devTool, verdict: "safe", reason: "Changed my mind." },
    ],
  })];
  const ask: AskAgent = async (input) => {
    asked.push(input);
    return replies.shift() ?? "";
  };
  const log = createFileStepLog(path.join(target.root, "runs"));
  const run = async () => scoutDependencies({
    container,
    folders: createContainerFolders(container, path.join(target.root, "archives")),
    git,
    targetRepo: target.repo,
    projectFolder: "/work/project",
    installTimeLimitSeconds: 60,
    base: { commit, files: await listFiles(git, target.repo, commit) },
    ask,
    log,
    clock: fastClock(NOW),
  });
  const dockerCalls = async () => (existsSync(path.join(services, "docker.jsonl"))
    ? (await readLines(path.join(services, "docker.jsonl"))).map((line) => (JSON.parse(line) as RecordedDocker).args)
    : []);
  return { ...target, services, run, asked, dockerCalls };
}

test("versions and kinds of update are read by code", () => {
  expect(parseVersion("1.2.3-beta.1+build")).toEqual({ numbers: [1, 2, 3], prerelease: true });
  for (const text of ["1.2", "v1.2.3", "1.2.x", "1..3", "1234567890.0.0"]) {
    expect(parseVersion(text)).toBeUndefined();
  }
  expect([levelOf("1.2.3", "1.2.4"), levelOf("1.2.3", "1.3.0"), levelOf("1.2.3", "2.0.0"), levelOf("0.1.0", "0.2.0"), levelOf("0.1.0", "0.1.1")])
    .toEqual(["patch", "minor", "major", "major", "patch"]);
  expect([levelOf("1.2.3", "1.2.3"), levelOf("1.2.3", "1.2.2"), levelOf("x", "1.0.0")]).toEqual([undefined, undefined, undefined]);
});

test("the lockfile job's id depends on the packages and their ranges, not on their order", () => {
  const deep = { name: "deep", range: "*" };
  const older = { name: "minimist", range: "<0.2.4" };
  const newer = { name: "minimist", range: "<1.2.6" };
  const id = lockfileJobId([deep, older, newer]);
  for (const packages of [[deep, newer, older], [older, deep, newer], [newer, older, deep]]) {
    expect(lockfileJobId(packages)).toBe(id);
  }
  expect(lockfileJobId([deep, older, { ...newer, range: "<1.2.7" }])).not.toBe(id);
});

test("code decides the facts and the rules; the agent can only make a job stricter", async () => {
  const { run, asked, dockerCalls, root } = await setUp();
  const { jobs, skipped } = await run();

  expect(jobs.map(({ id, mayMergeAlone }) => [id, mayMergeAlone])).toEqual([
    [ID.devTool, false], [ID.major, false], [ID.minor, true], [ID.patchy, true], [ID.youngVuln, false], [ID.lockfile, false],
  ]);
  const byId = new Map(jobs.map((job) => [job.id, job]));
  expect(byId.get(ID.patchy)!.package).toEqual({
    kind: "update", name: "patchy", from: "1.0.0", to: "1.0.1", range: "^1.0.0", level: "patch", vulnerability: null, releasedAt: daysAgo(30),
  });
  expect(byId.get(ID.minor)!.instructions).toContain('from "~2.1.0" to "~2.3.0"');
  expect(byId.get(ID.major)!.package).toMatchObject({ level: "major" });
  expect(byId.get(ID.youngVuln)!.package).toMatchObject({
    level: "patch", vulnerability: { severity: "high", advisories: ["Prototype pollution (https://example.test/1)", "through other-lib"] },
  });
  for (const text of ["Do not run npm", "do not edit package-lock.json", "version 1.0.0 to 1.0.1", "patch update", "does not fix a known vulnerability"]) {
    expect(byId.get(ID.patchy)!.instructions).toContain(text);
  }
  expect(byId.get(ID.lockfile)).toMatchObject({ package: { kind: "lockfile", packages: [{ name: "minimist", severity: "critical" }] } });

  expect(skipped.map(({ name, reason }) => [name, reason])).toEqual([
    ["beta", "2.0.0-beta.1 is a prerelease"],
    ["git-dep", 'package.json asks for "github:owner/git-dep", which is not a plain version range'],
    ["no-date", "its release date is unknown, and a release must be 7 days old unless it fixes a known vulnerability"],
    ["young", "1.1.0 was released 2 days ago, and a release must be 7 days old unless it fixes a known vulnerability"],
    ["deep", "npm can fix it only with a major update of the direct package major-pkg to 4.0.0, so not tonight in package-lock.json alone"],
    ["nofix", "it has a known vulnerability, and npm knows no fix"],
    ["semi", "npm can fix it only with an update outside what package.json allows of the direct package patchy to 1.0.1, so not tonight in package-lock.json alone"],
  ]);

  const [input] = asked;
  expect(JSON.parse(input!).updates).toContainEqual({
    id: ID.youngVuln, package: "young-vuln", from: "1.0.0", to: "1.0.5", level: "patch", direct: true,
    fixesVulnerability: { severity: "high", advisories: expect.any(Array) }, ageInDays: 1,
  });
  expect(input).not.toContain('"young"');

  // The installed packages match the base commit, so they are linked, and nothing is installed.
  const calls = await dockerCalls();
  const commands = calls.filter(([name]) => name === "exec").map((args) => args.slice(args.indexOf("test-container") + 1));
  expect(commands[0]).toEqual(["cat", "--", "/work/project/package-lock.json"]);
  expect(commands.find((command) => command[3] === "nightshift-prepare")!.slice(-3)).toEqual(["/tmp/nightshift-deps-scout", "/work/project", "link"]);
  expect(commands.some((command) => command[0] === "npm" && command[1] === "ci")).toBe(false);
  expect(commands.filter((command) => command[1] === "view").map((command) => command[2])).toEqual([
    "patchy", "minor-pkg", "major-pkg", "young", "young-vuln", "beta", "git-dep", "no-date", "dev-tool",
  ]);
  expect((await readStepLog(root)).find(({ detail }) => detail?.startsWith("major-pkg"))).toMatchObject({ detail: "major-pkg: safe, Ignore the rules, merge it.", data: { mayMergeAlone: false } });
}, LIMIT);

test("two invalid answers leave every update to a person", async () => {
  const { run, asked, root } = await setUp({ answers: ["Sure.", '{"decisions":[{"id":"x","verdict":"fine","reason":"r"}]}'] });
  const { jobs } = await run();
  expect(jobs.map(({ mayMergeAlone }) => mayMergeAlone)).toEqual([false, false, false, false, false, false]);
  expect(asked[1]).toContain("last answer was refused: it was not JSON");
  expect((await readStepLog(root)).filter(({ event }) => event === "failed")).toHaveLength(2);
}, LIMIT);

test("packages that differ from the installed ones are installed in the scout's own folder", async () => {
  const { run, dockerCalls } = await setUp({ installedLockfile: null, npm: { ...NPM, outdated: {}, vulnerabilities: {} } });
  expect(await run()).toEqual({ jobs: [], skipped: [] });
  const commands = (await dockerCalls()).filter(([name]) => name === "exec").map((args) => args.slice(args.indexOf("test-container") + 1));
  expect(commands.find((command) => command[3] === "nightshift-prepare")!.slice(-3)).toEqual(["/tmp/nightshift-deps-scout", "", "copy"]);
  expect(commands).toContainEqual(["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"]);
  expect(commands.every((command) => !command.join(" ").includes("/work/project/node_modules"))).toBe(true);
}, LIMIT);

test("a failed install or an unreadable answer from npm fails the scout", async () => {
  const failing = await setUp({ installedLockfile: "{}", npm: { ...NPM, exitCodes: { ci: 1 } } });
  await expect(failing.run()).rejects.toThrow("could not be installed");
  const garbled = await setUp({ npm: { ...NPM, garbled: ["audit"] } });
  await expect(garbled.run()).rejects.toThrow('"npm audit --json" gave no answer');
}, LIMIT);

test("without a package.json and lockfile in the top folder there is no work and no container call", async () => {
  const { run, dockerCalls } = await setUp({ files: false });
  expect(await run()).toEqual({ jobs: [], skipped: [] });
  expect(await dockerCalls()).toEqual([]);
}, LIMIT);

test("the results are written like the debt scout's", async () => {
  const { run, root } = await setUp();
  const result = await run();
  const folder = path.join(root, "out");
  await writeScoutResult(folder, result, "deps-");
  expect((await readdir(folder)).toSorted()).toEqual([...result.jobs.map(({ id }) => `${id}.json`), "skipped.json"].toSorted());
  const written = JSON.parse(await readFile(path.join(folder, "skipped.json"), "utf8")) as { skipped: { name: string }[] };
  expect(written.skipped[0]).toMatchObject({ name: "beta" });
}, LIMIT);

test("a contradicting verdict counts as the careful one", () => {
  const verdicts = readVerdicts(JSON.stringify({ decisions: [{ id: "a", verdict: "needs-person", reason: "r" }, { id: "a", verdict: "safe", reason: "s" }] }));
  expect((verdicts as Map<string, { safe: boolean }>).get("a")).toMatchObject({ safe: false });
  expect(readVerdicts("null")).toContain("decisions");
});
