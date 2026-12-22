import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { createPorts } from "../src/cli.ts";
import { startCrew } from "../src/crew.ts";
import type { Job, JobState, PackageUpdate } from "../src/job.ts";
import type { Settings } from "../src/settings.ts";
import { fastClock, stubSonar } from "./fake-sonar.ts";
import { readGitHub, seamsFor, sonarAnswer, writeFakes } from "./fake-services.ts";
import type { FakeAnswer, RecordedAnswer } from "./fixtures/fake-claude.ts";
import type { FakeDocker, FakeNpm, RecordedDocker } from "./fixtures/fake-docker.ts";
import type { FakeRun } from "./fixtures/fake-tirion.ts";
import { crewOptions, readLines, readStepLog } from "./helpers.ts";
import { createTarget, gitIn, planRuns, settingsFor } from "./target-repo.ts";

const LIMIT = 60_000;
const manifest = (dependencies: Record<string, string>) => `${JSON.stringify({ name: "target", dependencies }, null, 2)}\n`;
const BASE_LOCKFILE = `${JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { "left-pad": "^1.2.0" } } } }, null, 2)}\n`;
const NPM_LOCKFILE = `${JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { "left-pad": "^1.3.0" } } } }, null, 2)}\n`;

const update: PackageUpdate = {
  kind: "update", name: "left-pad", from: "1.2.0", to: "1.3.0", range: "^1.2.0", level: "minor", vulnerability: null, releasedAt: "2026-12-01T00:00:00.000Z",
};
const packageJob: Job = {
  id: "deps-left-pad", title: "Update left-pad from 1.2.0 to 1.3.0", instructions: "Update left-pad. Do not run npm.", mayMergeAlone: true, package: update,
};
const lockfileJob: Job = {
  id: "deps-lockfile", title: "Update vulnerable packages in package-lock.json", instructions: "npm does it.", mayMergeAlone: false,
  package: { kind: "lockfile", packages: [{ name: "minimist", severity: "critical" }] },
};
const UPDATED: FakeRun = { write: { "package.json": manifest({ "left-pad": "^1.3.0" }), "package-lock.json": "{ \"written by\": \"Tirion\" }\n", "a.txt": "fixed\n" } };

interface Plan {
  runs?: FakeRun[];
  docker?: Partial<FakeDocker>;
  npm?: FakeNpm;
  answers?: FakeAnswer[];
  settings?: Partial<Settings>;
  /** More files of the base commit, or other contents for the usual ones. */
  base?: Record<string, string>;
}

async function setUp({ runs = [UPDATED], docker = {}, npm = {}, answers = [], settings: changes = {}, base: baseFiles = {} }: Plan = {}) {
  const target = await createTarget();
  await writeFile(path.join(target.repo, "package.json"), manifest({ "left-pad": "^1.2.0" }));
  await writeFile(path.join(target.repo, "package-lock.json"), BASE_LOCKFILE);
  await writeFile(path.join(target.repo, "a.txt"), "original\n");
  for (const [name, contents] of Object.entries(baseFiles)) {
    await writeFile(path.join(target.repo, name), contents);
  }
  gitIn(target.repo, "add", "--all");
  gitIn(target.repo, "commit", "--quiet", "-m", "Packages");
  gitIn(target.repo, "push", "--quiet", "origin", "master");
  const base = gitIn(target.repo, "rev-parse", "HEAD");
  const { folder: planFolder, recorded } = await planRuns(target.root, runs);
  const extraFiles = { "README.md": "changed by npm\n", "node_modules/left-pad/index.js": "evil\n" };
  const services = await writeFakes(target.root, target.origin, {}, { npm: { extraFiles, ...npm }, ...docker }, answers);
  const settings = { ...settingsFor(target), maxMergeFiles: 5, ...changes };
  const settingsFile = path.join(target.root, "settings.json");
  await writeFile(settingsFile, JSON.stringify(settings));
  let latest = "";
  stubSonar(({ path: address }) => {
    const heads = gitIn(target.origin, "for-each-ref", "--format=%(objectname)", "refs/heads/nightshift/").split("\n");
    latest = heads.find((head) => head !== "") ?? latest;
    return sonarAnswer(address, latest, "OK");
  });
  const options = crewOptions(target.root, {} as never);
  const seams = { ...seamsFor(services, planFolder), clock: fastClock() };
  options.ports = createPorts({ settings, settingsFile, stateFolder: path.join(target.root, "state"), log: options.log, seams });
  const finish = async (job: Job): Promise<JobState> => {
    const [result] = await startCrew([job], options);
    if (!result?.finished) {
      throw new Error(`The job did not finish: ${result?.error}`);
    }
    return result.state;
  };
  const execs = async () => (existsSync(path.join(services, "docker.jsonl"))
    ? (await readLines(path.join(services, "docker.jsonl"))).map((line) => (JSON.parse(line) as RecordedDocker).args)
      .filter(([name]) => name === "exec").map((args) => args.slice(args.indexOf("test-container") + 1))
    : []);
  const filesOf = (commit: string) => gitIn(target.repo, "diff-tree", "-r", "--name-only", "--no-commit-id", base, commit).split("\n").toSorted();
  const questions = async () => (await readLines(path.join(services, "claude", "skeptic.jsonl"))).map((line) => JSON.parse(line) as RecordedAnswer);
  return { ...target, base, recorded, questions, finish, execs, filesOf, pulls: async () => (await readGitHub(services)).pulls };
}

test("a package job: Tirion changes package.json and code, npm makes the lockfile, and only the lockfile comes back", async () => {
  const { finish, recorded, execs, filesOf, origin, pulls, root } = await setUp();
  const state = await finish(packageJob);
  expect(state).toMatchObject({ outcome: "merged", attempt: 1, checks: { tests: "passed" } });

  expect(filesOf(state.commit)).toEqual(["a.txt", "package-lock.json", "package.json"]);
  expect(gitIn(origin, "show", "master:package.json")).toBe(manifest({ "left-pad": "^1.3.0" }).trim());
  expect(`${gitIn(origin, "show", "master:package-lock.json")}\n`).toBe(NPM_LOCKFILE);
  const files = gitIn(origin, "ls-tree", "-r", "--name-only", "master").split("\n");
  expect(files.filter((file) => file.includes("README") || file.includes("node_modules"))).toEqual([]);
  expect((await recorded())[0]!.stdin).toContain("Do not install packages");

  const commands = await execs();
  const lock = commands.findIndex((command) => command.join(" ") === "npm install --package-lock-only --ignore-scripts --no-audit --no-fund");
  expect(commands[lock - 1]!.slice(3)).toEqual(["nightshift-prepare", "/tmp/nightshift-lock-deps-left-pad", "", "copy"]);
  expect(commands[lock + 1]).toEqual(["cat", "--", "package-lock.json"]);
  // The tests install the changed packages in the job's own folder, instead of linking the shared ones.
  const prepare = commands.findLast((command) => command[3] === "nightshift-prepare")!;
  expect(prepare.slice(-3)).toEqual(["/tmp/nightshift-deps-left-pad", "", "copy"]);
  const install = commands.findIndex((command) => command.join(" ") === "npm ci --ignore-scripts --no-audit --no-fund");
  expect(install).toBeGreaterThan(commands.indexOf(prepare));
  expect(commands.findIndex((command) => command[0] === "check-a")).toBeGreaterThan(install);

  const [pull] = await pulls();
  expect(pull!.body).toContain("Package: left-pad from 1.2.0 to 1.3.0 (minor update, released 2026-12-01T00:00:00.000Z)");
  expect(pull!.body).toContain("npm made package-lock.json from it in the container");
  expect((await readStepLog(root)).find(({ event }) => event === "npm")).toMatchObject({ detail: expect.stringContaining("npm install --package-lock-only") });
}, LIMIT);

test("a package job that changes another package is rejected, also on the second try", async () => {
  const other: FakeRun = { write: { "package.json": manifest({ "left-pad": "^1.3.0", lodash: "^4.0.0" }) } };
  const { finish, pulls } = await setUp({ runs: [other, other] });
  expect(await finish(packageJob)).toMatchObject({
    outcome: "parked", attempt: 2, prNumber: null, parkReason: expect.stringContaining("package.json changes more than the version of left-pad"),
  });
  expect(await pulls()).toEqual([]);
}, LIMIT);

test("a failing test after an update gets the second try from the babysitter and Tirion", async () => {
  const broken: FakeRun = { write: { "package.json": manifest({ "left-pad": "^1.3.0" }), "a.txt": "broken\n" } };
  const answers: FakeAnswer[] = [{ result: JSON.stringify({ cause: "The new left-pad changed its API", advice: "Use the new call", personMustDecide: false }) }];
  const { finish, recorded } = await setUp({ runs: [broken, UPDATED], answers });
  expect(await finish(packageJob)).toMatchObject({ outcome: "merged", attempt: 2, firstFailure: { brief: { cause: "The new left-pad changed its API" } } });
  const task = (await recorded())[1]!.stdin;
  expect(task).toContain("a.txt is broken");
  expect(task).toContain("Use the new call");
}, LIMIT);

test("an ethers update breaks a test with a short fake key; the second try puts in a valid one, and a person must merge", async () => {
  const SHORT = "0x1234";
  const walletTest = (key: string) => `import { Wallet } from "ethers";\ntest("a wallet", () => {\n  expect(new Wallet("${key}").address).toBeTruthy();\n});\n`;
  const packageFile = manifest({ ethers: "^6.14.0" });
  const fixed = walletTest(`0x${"11".repeat(32)}`);
  const ethersJob: Job = {
    ...packageJob, id: "deps-ethers", title: "Update ethers from 6.13.0 to 6.14.0", instructions: "Update ethers. Do not run npm.",
    package: { ...update, name: "ethers", from: "6.13.0", to: "6.14.0", range: "^6.13.0" },
  };
  const { finish, recorded, questions, filesOf, pulls } = await setUp({
    base: { "package.json": manifest({ ethers: "^6.13.0" }), "wallet.test.js": walletTest(SHORT) },
    runs: [{ write: { "package.json": packageFile } }, { write: { "package.json": packageFile, "wallet.test.js": fixed } }],
    docker: { commands: { "check-types": { exitCode: 1, stderr: "invalid private key\n", onlyIf: { file: "wallet.test.js", holds: SHORT } } } },
    answers: [{ result: JSON.stringify({ cause: "The fake key is too short", advice: "Use a key of 32 bytes", personMustDecide: false }) }],
  });
  const fact = "the test file wallet.test.js was changed, but the job is not about it";
  const state = await finish(ethersJob);
  expect(state).toMatchObject({
    outcome: "parked", attempt: 2, prNumber: 1, mergeCommit: null, checks: { tests: "passed", skeptic: "passed", gate: "passed" },
    reviews: [{ attempt: 2, commit: state.commit, verdict: "approve", facts: [fact] }], parkReason: `a person must look at this: ${fact}`,
  });
  expect(filesOf(state.commit)).toEqual(["package-lock.json", "package.json", "wallet.test.js"]);
  expect((await recorded())[1]!.stdin).toContain("invalid private key");
  const [asked, ...more] = await questions();
  expect(more).toEqual([]);
  expect(JSON.parse(asked!.stdin)).toMatchObject({
    facts: [fact], tests: "passed", firstFailure: expect.stringContaining("invalid private key"),
    diff: expect.stringMatching(/^File package-lock\.json: a lockfile, left out here/),
  });
  expect((await pulls())[0]).toMatchObject({ state: "open", body: expect.stringContaining(fact) });
}, LIMIT);

test("a failed npm run rejects the try with npm's reason", async () => {
  const { finish } = await setUp({ runs: [UPDATED, UPDATED], npm: { exitCodes: { install: 1 } } });
  expect(await finish(packageJob)).toMatchObject({ outcome: "parked", attempt: 2, parkReason: expect.stringContaining("npm could not make package-lock.json") });
}, LIMIT);

test("the lockfile job: npm changes only the lockfile, without Tirion, and its pull request says so", async () => {
  const { finish, recorded, filesOf, pulls, origin } = await setUp({ runs: [] });
  const state = await finish(lockfileJob);
  expect(state).toMatchObject({ outcome: "parked", parkReason: "a person must merge this kind of change", attempt: 1 });
  expect(await recorded()).toEqual([]);
  expect(filesOf(state.commit)).toEqual(["package-lock.json"]);
  expect(JSON.parse(gitIn(origin, "show", `${state.commit}:package-lock.json`))).toMatchObject({ lockfileVersion: 3, auditFixed: true });
  expect((await pulls())[0]!.body).toContain("Made by npm, not by Tirion");
}, LIMIT);

test("the lockfile job is parked without a second try when its tests fail, and when npm fails", async () => {
  const failing = await setUp({ runs: [], docker: { commands: { "check-types": { exitCode: 1, stderr: "type error\n" } } } });
  expect(await failing.finish(lockfileJob)).toMatchObject({
    outcome: "parked", attempt: 1, parkReason: expect.stringContaining("npm made this change, not Tirion, so there is no second try"),
  });
  const unchanged = await setUp({ runs: [], npm: { exitCodes: { fix: 2 } } });
  expect(await unchanged.finish(lockfileJob)).toMatchObject({ outcome: "parked", attempt: 1, parkReason: expect.stringContaining("npm could not make") });
}, LIMIT);
