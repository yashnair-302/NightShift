/* Whole shifts with real git and fake programs, for more than one night. */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { onTestFinished, vi } from "vitest";
import { runCli } from "../src/cli.ts";
import type { TestSeams } from "../src/services.ts";
import type { Settings } from "../src/settings.ts";
import { folderName } from "../src/shift-record.ts";
import { readLog } from "../src/step-log.ts";
import { fastClock, issue, issuePage, stubSonar } from "./fake-sonar.ts";
import { readGitHub, seamsFor, writeFakes } from "./fake-services.ts";
import type { FakeAnswer } from "./fixtures/fake-claude.ts";
import type { FakeDocker } from "./fixtures/fake-docker.ts";
import type { FakeGitHub } from "./fixtures/fake-gh.ts";
import type { FakeRun } from "./fixtures/fake-tirion.ts";
import { person } from "./solution-setup.ts";
import { createTarget, gitIn, planRuns, settingsFor } from "./target-repo.ts";

export const LIMIT = 180_000;
export const NIGHT_1 = Date.parse("2026-12-21T18:00:00Z");
export const NIGHT_2 = NIGHT_1 + 24 * 60 * 60_000;
const minutesAfter = (start: number, minutes: number): string => new Date(start + minutes * 60_000).toISOString();

export const answer = (value: object | string): FakeAnswer => ({ costUsd: 0.01, result: typeof value === "string" ? value : JSON.stringify(value) });
export const safe = (...ids: string[]) => answer({ decisions: ids.map((id) => ({ id, verdict: "safe", reason: "A small step." })) });
export const order = (...ids: string[]) => answer({ order: ids, hold: [] });
export const QUIET = answer("The night was quiet.");

export interface NightPlan {
  answers: FakeAnswer[];
  tirion: FakeRun[];
  /** Files of the first base commit. It needs a package-lock.json, whose packages are the installed ones. */
  files: Record<string, string>;
  /** Whether src.ts has an open SonarQube issue. */
  hasIssue?: boolean;
  /** The numbers of the pull requests whose quality gate fails. */
  failingGates?: number[];
  docker?: Partial<FakeDocker>;
  settings?: Partial<Settings>;
}

export async function setUpNight({ answers, tirion, files, hasIssue = false, failingGates = [], docker = {}, settings = {} }: NightPlan) {
  const target = await createTarget();
  const commitAndPush = async (changed: Record<string, string>, message: string) => {
    for (const [name, contents] of Object.entries(changed)) {
      await writeFile(path.join(target.repo, name), contents);
    }
    gitIn(target.repo, "add", "--all");
    gitIn(target.repo, "commit", "--quiet", "-m", message);
    gitIn(target.repo, "push", "--quiet", "origin", "master");
  };
  await commitAndPush(files, "Start of the night");
  const { folder: planFolder, recorded } = await planRuns(target.root, tirion);
  const services = await writeFakes(target.root, target.origin, { realConflicts: true }, docker, answers);
  await mkdir(path.join(services, "fs", "work", "project"), { recursive: true });
  await writeFile(path.join(services, "fs", "work", "project", "package-lock.json"), files["package-lock.json"]!);
  const file = path.join(target.root, "settings.json");
  await writeFile(file, JSON.stringify({ ...settingsFor(target), autoMerge: false, ...settings }));

  const headOf = (branch: string) => gitIn(target.origin, "for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`);
  stubSonar(async ({ path: address, query }) => {
    if (address === "api/project_analyses/search") {
      return { analyses: [{ key: headOf("master"), revision: headOf("master") }] };
    }
    if (address === "api/project_pull_requests/list") {
      const { pulls } = await readGitHub(services);
      return { pullRequests: pulls.map(({ number, head }) => ({ key: String(number), commit: { sha: headOf(head.ref) }, analysisDate: "today" })) };
    }
    if (address === "api/issues/search") {
      return issuePage(hasIssue && query["pullRequest"] === undefined ? [issue("1", "src.ts")] : []);
    }
    return { projectStatus: { status: failingGates.includes(Number(query["pullRequest"])) ? "ERROR" : "OK", conditions: [] } };
  });
  const print = vi.spyOn(console, "log").mockImplementation(() => {});
  onTestFinished(() => void print.mockRestore());

  const change = async <T>(name: string, changes: Partial<T>) => {
    const place = path.join(services, name);
    await writeFile(place, JSON.stringify({ ...JSON.parse(await readFile(place, "utf8")) as T, ...changes }));
  };
  const shift = (start: number, minutes: number, seams: TestSeams = {}) =>
    runCli(["shift", file, "--until", minutesAfter(start, minutes)], target.root, { ...seamsFor(services, planFolder), clock: fastClock(start), ...seams });
  /** The approve command at that time, with a person who gives these answers. */
  const approve = (start: number, answers: string[], seams: TestSeams = {}) =>
    runCli(["approve", file], target.root, { ...seamsFor(services, planFolder), clock: fastClock(start), terminal: person(...answers), ...seams });
  return {
    ...target, services, recorded, shift, approve, print, headOf, commitAndPush,
    changeGitHub: (changes: Partial<FakeGitHub>) => change<FakeGitHub>("github.json", changes),
    changeDocker: (changes: Partial<FakeDocker>) => change<FakeDocker>("docker.json", changes),
    github: () => readGitHub(services),
    log: (start: number) => readLog(path.join(target.root, "runs", folderName(new Date(start)))),
    report: (start: number) => readFile(path.join(target.root, "runs", folderName(new Date(start)), "report.md"), "utf8"),
  };
}
