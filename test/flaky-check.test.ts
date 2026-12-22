import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { createBaseTests, type BaseTests, type CommandResult } from "../src/base-tests.ts";
import type { Container, ContainerCommand } from "../src/docker.ts";
import { createFlakyChecks, readFlakyState } from "../src/flaky-check.ts";
import { flakyFactsIn } from "../src/flaky-story.ts";
import type { Git } from "../src/git.ts";
import type { ProgramRun } from "../src/program.ts";
import { SetupError } from "../src/setup-error.ts";
import type { LoggedEntry } from "../src/step-log.ts";
import { fastClock } from "./fake-sonar.ts";
import { temporaryDirectory } from "./helpers.ts";

const MINUTE = 60_000;
const NOW = Date.parse("2026-12-21T18:00:00Z");
const good = (name: string): CommandResult => ({ command: [name], passed: true, failure: null });
const bad = (name: string, failure = `${name} broke`): CommandResult => ({ command: [name], passed: false, failure });

interface Plan {
  /** What each check gives; the last entry stays. */
  results?: (CommandResult[] | Error)[];
  everySeconds?: number;
  minutes?: number;
  longestMinutes?: number;
  fetchMinutes?: number;
  commits?: string[];
}

async function setUp({ results = [[good("a")]], everySeconds = 900, minutes = 120, longestMinutes = 20, fetchMinutes = 0, commits = ["c1"] }: Plan = {}) {
  const file = path.join(await temporaryDirectory(), "flaky-tests.json");
  const clock = fastClock(NOW);
  const entries: LoggedEntry[] = [];
  const ran: string[] = [];
  const next = <T>(list: T[]): T => (list.length > 1 ? list.shift()! : list[0]!);
  const tests: BaseTests = {
    longestMs: longestMinutes * MINUTE,
    async run(commit) {
      ran.push(commit);
      const result = next(results);
      if (result instanceof Error) {
        throw result;
      }
      return result;
    },
  };
  const start = () => createFlakyChecks({
    file, everySeconds, until: new Date(NOW + minutes * MINUTE), clock, tests,
    fetchBase: async () => {
      await clock.sleep(fetchMinutes * MINUTE);
      return next(commits);
    },
    log: { write: async (entry) => void entries.push({ ...entry, time: clock.now().toISOString() }) },
  });
  const facts = async (isFinished = true) => flakyFactsIn(entries, (await readFlakyState(file)).counts, isFinished);
  return { file, clock, ran, entries, start, checks: start(), facts };
}

describe("the flaky test check", () => {
  test("counts each command, and only one that both passed and failed is flaky", async () => {
    const { checks, clock, facts, file } = await setUp({ results: [[good("a"), bad("b"), good("c")], [bad("a"), bad("b"), good("c")], [good("a"), bad("b"), good("c")]] });
    for (let round = 0; round < 3; round += 1) {
      await checks.runIfDue();
      await clock.sleep(15 * MINUTE);
    }
    expect((await readFlakyState(file)).counts).toMatchObject([
      { commit: "c1", command: ["a"], passed: 2, failed: 1, failures: [{ text: "a broke" }] },
      { command: ["b"], passed: 0, failed: 3 },
      { command: ["c"], passed: 3, failed: 0, failures: [] },
    ]);
    expect(await facts()).toMatchObject({ checks: 3, commits: 1, whyNone: null, failing: [{ command: ["a"] }, { command: ["b"] }] });
  });

  test("starts at most once in the given time, also after a restart", async () => {
    const { checks, start, clock, ran } = await setUp();
    await checks.runIfDue();
    await checks.runIfDue();
    await clock.sleep(14 * MINUTE);
    await start().runIfDue();
    expect(ran).toHaveLength(1);
    expect(await start().nextAt()).toEqual(new Date(NOW + 15 * MINUTE));
    await clock.sleep(MINUTE);
    await start().runIfDue();
    expect(ran).toHaveLength(2);
  });

  test("does not start when it could still run at the end time", async () => {
    const { checks, clock, ran, facts } = await setUp({ minutes: 21 });
    await clock.sleep(MINUTE);
    expect(await checks.nextAt()).toEqual(new Date(NOW + MINUTE));
    await clock.sleep(1);
    expect(await checks.nextAt()).toBeUndefined();
    await checks.runIfDue();
    await checks.runIfDue();
    expect(ran).toEqual([]);
    expect((await facts()).whyNone).toBe(
      "when there was nothing else to do, too little time was left before the end of the shift, because one check can take up to 20 minutes",
    );
  });

  test("looks at the time again after a slow fetch", async () => {
    const { checks, ran, facts } = await setUp({ minutes: 21, fetchMinutes: 5 });
    await checks.runIfDue();
    expect(ran).toEqual([]);
    expect((await facts()).whyNone).toContain("too little time was left");
  });

  test("0 switches it off", async () => {
    const { checks, ran, facts } = await setUp({ everySeconds: 0 });
    await checks.begin();
    await checks.runIfDue();
    await checks.skip("another reason");
    expect(await checks.nextAt()).toBeUndefined();
    expect(ran).toEqual([]);
    expect((await facts()).whyNone).toBe('the checks are switched off, because "flakyCheckSeconds" is 0');
  });

  test("a restarted container is no failed test, and the next check waits its time; a stopped one stops the shift", async () => {
    const { checks, clock, file, facts, ran } = await setUp({ results: [new Error("The container was restarted while the tests ran."), new SetupError("The container is not running.")] });
    await checks.runIfDue();
    await checks.runIfDue();
    expect(ran).toHaveLength(1);
    expect((await readFlakyState(file)).counts).toEqual([]);
    expect(await facts()).toMatchObject({ checks: 0, lost: 1, whyNone: "a check gave no result: The container was restarted while the tests ran." });
    await clock.sleep(15 * MINUTE);
    await expect(checks.runIfDue()).rejects.toThrow(SetupError);
  });

  test("keeps the latest failures and commits only, and a broken file counts as empty", async () => {
    const { checks, clock, file } = await setUp({
      minutes: 10_000, commits: Array.from({ length: 27 }, (_, index) => `c${Math.max(0, index - 4)}`),
      results: Array.from({ length: 27 }, (_, index) => [bad("a", `failure ${index}`)]),
    });
    for (let round = 0; round < 5; round += 1) {
      await checks.runIfDue();
      await clock.sleep(15 * MINUTE);
    }
    expect((await readFlakyState(file)).counts).toMatchObject([{ commit: "c0", failed: 5, failures: [{ text: "failure 2" }, { text: "failure 3" }, { text: "failure 4" }] }]);
    for (let round = 0; round < 22; round += 1) {
      await checks.runIfDue();
      await clock.sleep(15 * MINUTE);
    }
    const { counts } = await readFlakyState(file);
    expect([counts.length, counts[0]!.commit, counts.at(-1)!.commit]).toEqual([20, "c3", "c22"]);
    for (const text of ["{", '{"version":1,"lastStartedAt":null,"counts":[{}]}', '{"version":1,"lastStartedAt":"soon","counts":[]}']) {
      await writeFile(file, text);
      expect(await readFlakyState(file)).toEqual({ version: 1, lastStartedAt: null, counts: [] });
    }
    expect(await readFile(file, "utf8")).toContain("soon");
  });
});

describe("why no check ran", () => {
  const entry = (changes: Partial<LoggedEntry>): LoggedEntry => ({ time: new Date(NOW).toISOString(), jobId: "flaky-tests", step: "flaky-tests", attempt: 1, event: "flaky", ...changes });
  const why = (entries: LoggedEntry[], isFinished = true) => flakyFactsIn(entries, [], isFinished).whyNone;

  test("is said for every case", () => {
    expect(why([])).toContain("ran without them");
    expect(why([entry({})])).toBe("the shift had other work until its end");
    expect(why([entry({})], false)).toBe("the shift stopped before it had nothing else to do");
    expect(why([entry({}), entry({ event: "started" })], false)).toBe("a check was started, but the shift stopped before it ended");
    expect(why([entry({}), entry({ data: { why: "one" } }), entry({ data: { why: "two" } }), entry({ data: { why: "one" } })])).toBe("one; also, two");
    expect(why([entry({ data: { commit: "c1", failed: [] } })])).toBeNull();
  });
});

describe("the tests of a base commit", () => {
  const OK: ProgramRun = { exitCode: 0, stdout: "", stderr: "", timedOut: false };

  async function baseTests({ installed = "lock", files = ["a.txt", "package-lock.json"], runs = {} }: { installed?: string; files?: string[]; runs?: Record<string, Partial<ProgramRun>> } = {}) {
    const root = await temporaryDirectory();
    const calls: ContainerCommand[] = [];
    let startedAt = "first";
    const container: Container = {
      startedAt: async () => startedAt,
      async exec(call) {
        calls.push(call);
        const [name = ""] = call.command;
        if (name === "restart") {
          startedAt = "later";
        }
        return { ...OK, ...(name === "cat" ? { stdout: installed } : {}), ...runs[name] };
      },
    };
    const git: Git = async (args) => {
      if (args.includes("ls-tree")) {
        return files.map((file) => `100644 blob 1\t${file}\0`).join("");
      }
      if (!args.includes("cat-file")) {
        return "";
      }
      return args.at(-1)!.endsWith(".gitattributes") ? "a export-ignore" : "lock";
    };
    const tests = createBaseTests({
      container, git, targetRepo: root, projectFolder: "/work", commands: [["check-a"], ["restart"]].slice(0, "restart" in runs ? 2 : 1),
      timeLimitSeconds: 600, installTimeLimitSeconds: 600, temporaryFolder: root,
    });
    return { tests, names: () => calls.map(({ command }) => (command[0] === "sh" ? command.slice(3).join(" ") : command.join(" "))) };
  }

  test("run in a folder of their own with the installed packages, and the folder is removed", async () => {
    const { tests, names } = await baseTests();
    expect(await tests.run("c1")).toEqual([{ command: ["check-a"], passed: true, failure: null }]);
    const clean = "nightshift-clean NIGHTSHIFT_JOB=flaky-tests /tmp/nightshift-flaky-tests";
    expect(names()).toEqual(["cat -- /work/package-lock.json", clean, "nightshift-prepare /tmp/nightshift-flaky-tests /work link", "check-a", clean]);
    expect(tests.longestMs).toBe(40 * MINUTE);
  });

  test("install the packages of the commit first if others are installed, and need no lockfile", async () => {
    const other = await baseTests({ installed: "another lock" });
    await other.tests.run("c1");
    expect(other.names()).toContain("npm ci --ignore-scripts --no-audit --no-fund");
    const none = await baseTests({ files: ["a.txt"] });
    await none.tests.run("c1");
    expect(none.names().some((name) => name.startsWith("npm") || name.startsWith("cat"))).toBe(false);
  });

  test("a failure and a timeout keep the end of the output", async () => {
    const failing = await baseTests({ runs: { "check-a": { exitCode: 1, stdout: "the real reason" } } });
    expect(await failing.tests.run("c1")).toMatchObject([{ passed: false, failure: expect.stringContaining("failed with exit code 1. The end of its output:\nthe real reason") }]);
    const slow = await baseTests({ runs: { "check-a": { exitCode: -1, timedOut: true } } });
    expect(await slow.tests.run("c1")).toMatchObject([{ passed: false, failure: expect.stringContaining("did not finish in time") }]);
  });

  test("what says nothing about the tests is no result", async () => {
    const install = await baseTests({ installed: "another lock", runs: { npm: { exitCode: 1, stderr: "no network" } } });
    await expect(install.tests.run("c1")).rejects.toThrow("The packages could not be installed.");
    await expect((await baseTests({ files: [".gitattributes"] })).tests.run("c1")).rejects.toThrow(".gitattributes");
    await expect((await baseTests({ runs: { restart: { exitCode: 137 } } })).tests.run("c1")).rejects.toThrow("The container was restarted");
    const missing = await baseTests({ runs: { "check-a": { exitCode: 127, stderr: "OCI runtime exec failed" } } });
    await expect(missing.tests.run("c1")).rejects.toThrow(SetupError);
  });
});
