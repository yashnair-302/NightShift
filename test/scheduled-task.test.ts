import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { describe, expect, test } from "vitest";
import type { ProgramRun, RunProgram } from "../src/program.ts";
import { createTasks, escapeXml, quoteArgument, taskName, taskXml, type TaskPlan } from "../src/scheduled-task.ts";
import { lockAddress } from "../src/state-lock.ts";
import { systemTasks } from "../src/system.ts";

const PLAN: TaskPlan = {
  user: String.raw`PC\Jörg & न`, system: String.raw`C:\Windows\System32`, node: String.raw`C:\Program Files\nodejs\node.exe`,
  script: String.raw`D:\Ein Täst & Co\न\it's\dist\main.js`, root: String.raw`D:\Ein Täst & Co\न\it's`,
  now: new Date("2026-12-23T16:30:00.500Z"), end: new Date("2026-12-24T00:30:00Z"),
};

/** The text of an element, read back without the code under test. */
function read(xml: string, name: string): string {
  const inside = xml.split(`<${name}>`)[1]!.split(`</${name}>`)[0]!;
  return inside.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&");
}

/** Splits a command line as Windows programs do. */
function split(line: string): string[] {
  const words: string[] = [];
  let word = "";
  let isQuoted = false;
  for (let index = 0; index < line.length; index += 1) {
    let slashes = 0;
    while (line[index + slashes] === "\\") {
      slashes += 1;
    }
    const isBeforeQuote = line[index + slashes] === '"';
    if (slashes > 0) {
      word += "\\".repeat(isBeforeQuote ? Math.floor(slashes / 2) : slashes);
      index += slashes - 1;
      if (isBeforeQuote && slashes % 2 === 1) {
        word += '"';
        index += 1;
      }
    } else if (line[index] === '"') {
      isQuoted = !isQuoted;
    } else if (line[index] === " " && !isQuoted) {
      words.push(word);
      word = "";
    } else {
      word += line[index];
    }
  }
  return [...words, word];
}

test("difficult paths come out of the XML and the command line as they went in", () => {
  const xml = taskXml(PLAN);
  expect(read(xml, "Command")).toBe(String.raw`C:\Windows\System32\conhost.exe`);
  expect(split(read(xml, "Arguments"))).toEqual(["--headless", PLAN.node, PLAN.script, "guard", PLAN.root]);
  expect(read(xml, "WorkingDirectory")).toBe(PLAN.root);
  expect(read(xml, "UserId")).toBe(PLAN.user);
  expect(xml).toContain("D:\\Ein Täst &amp; Co\\न\\it&apos;s");
});

test("the task repeats every minute, needs no administrator, runs on battery and goes away by itself", () => {
  const xml = taskXml(PLAN);
  const lines = [
    "<Interval>PT1M</Interval>", "<StartBoundary>2026-12-23T16:31:00Z</StartBoundary>", "<EndBoundary>2026-12-24T12:30:00Z</EndBoundary>",
    "<LogonType>InteractiveToken</LogonType>", "<RunLevel>LeastPrivilege</RunLevel>", "<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>", "<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "<StartWhenAvailable>true</StartWhenAvailable>", "<DeleteExpiredTaskAfter>PT0S</DeleteExpiredTaskAfter>", "<Priority>5</Priority>",
  ];
  lines.forEach((line) => expect(xml).toContain(line));
  expect(xml).not.toContain("LogonTrigger");
});

test.each([
  ["plain", '"plain"'], ["with space", '"with space"'], [String.raw`C:\folder` + "\\", String.raw`"C:\folder\\"`], ['a"b', String.raw`"a\"b"`],
  [String.raw`a\"b`, String.raw`"a\\\"b"`], ["", '""'],
])("%s is quoted for a Windows program", (text, quoted) => {
  expect(quoteArgument(text)).toBe(quoted);
  expect(split(quoted)).toEqual([text]);
});

test("a path that Windows would change or that XML cannot hold is refused", () => {
  expect(() => taskXml({ ...PLAN, root: String.raw`D:\%TEMP%\x` })).toThrow("Windows would change this path");
  expect(() => taskXml({ ...PLAN, root: String.raw`D:\$(Arg0)` })).toThrow("Windows would change this path");
  expect(taskXml({ ...PLAN, root: String.raw`D:\100% sure` })).toContain("100% sure");
  expect(() => escapeXml("a\u0001b")).toThrow("cannot hold");
});

test("the task has the name of the lock", async () => {
  const name = await taskName("state");
  expect(name).toMatch(/^nightshift-[0-9a-f]{32}$/);
  expect((await lockAddress("state", "win32")).endsWith(name)).toBe(true);
});

describe("schtasks", () => {
  const answer = (changes: Partial<ProgramRun> = {}): ProgramRun => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, ...changes });
  const calls = (...answers: ProgramRun[]) => {
    const asked: string[][] = [];
    const files: string[] = [];
    const program: RunProgram = async (args) => {
      asked.push([...args]);
      const file = args[args.indexOf("/XML") + 1];
      if (args.includes("/XML")) {
        files.push(file!, await readFile(file!, "utf16le"));
      }
      return answers.shift() ?? answer();
    };
    return { asked, files, tasks: createTasks(program) };
  };

  test("gets the XML in a file as UTF-16, which is gone afterwards", async () => {
    const { asked, files, tasks } = calls();
    await tasks.create("nightshift-1", taskXml(PLAN));
    expect(asked).toEqual([["/Create", "/TN", "nightshift-1", "/XML", files[0], "/F"]]);
    expect(files[1]).toBe(`\uFEFF${taskXml(PLAN)}`);
    expect(existsSync(files[0]!)).toBe(false);
  });

  test("a refusal says why", async () => {
    await expect(calls(answer({ exitCode: 1, stderr: "Access is denied." })).tasks.create("n", "x")).rejects.toThrow("Access is denied.");
    await expect(calls(answer({ exitCode: -1, startProblem: "ENOENT" })).tasks.create("n", "x")).rejects.toThrow("ENOENT");
    await expect(calls(answer({ exitCode: -1, timedOut: true })).tasks.create("n", "x")).rejects.toThrow("no answer in time");
  });

  test("removing a task that is not there is fine, and one that stays is a problem", async () => {
    await calls().tasks.remove("n");
    await calls(answer({ exitCode: 1 }), answer({ exitCode: 1 })).tasks.remove("n");
    await expect(calls(answer({ exitCode: 1, stderr: "Zugriff verweigert" }), answer()).tasks.remove("n")).rejects.toThrow("Zugriff verweigert");
    await expect(calls(answer({ exitCode: -1, startProblem: "ENOENT" })).tasks.remove("n")).rejects.toThrow("ENOENT");
  });
});

test("no test can reach the real tasks", () => {
  expect(() => systemTasks.create("n", "x")).toThrow("A test tried to create a real scheduled task");
  expect(() => systemTasks.remove("n")).toThrow("A test tried to remove a real scheduled task");
});
