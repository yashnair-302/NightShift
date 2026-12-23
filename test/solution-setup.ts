/* Failed jobs, the project as GitHub, npm and SonarQube know it, and a person's terminal, for the tests of the solutions. No program is started. */
import path from "node:path";
import { createApprovals, type Approvals } from "../src/approvals.ts";
import type { Terminal } from "../src/approve.ts";
import type { JobRecord } from "../src/checkpoint-store.ts";
import { createChoices } from "../src/choices.ts";
import type { ContainerFolders } from "../src/container-folder.ts";
import type { Git } from "../src/git.ts";
import type { PullRequest } from "../src/github.ts";
import { initialState, type Job, type JobState, type PackageUpdate } from "../src/job.ts";
import type { ProgramRun } from "../src/program.ts";
import type { SonarIssue } from "../src/sonar.ts";
import { createLook, type LookOptions } from "../src/still-there.ts";
import type { StepLogEntry } from "../src/step-log.ts";
import { finished } from "./rebuild-setup.ts";
import { temporaryDirectory } from "./helpers.ts";

export const NOW = new Date("2026-12-23T18:00:00Z");
const daysAgo = (days: number): string => new Date(NOW.getTime() - days * 24 * 60 * 60_000).toISOString();

export const jestExtended: PackageUpdate = {
  kind: "update", name: "jest-extended", from: "4.0.2", to: "7.0.0", range: "^4.0.2", level: "major", vulnerability: null, releasedAt: daysAgo(60),
};
export const tsJest: PackageUpdate = { ...jestExtended, name: "ts-jest", from: "29.1.1", to: "29.4.15", range: "^29.1.1", level: "minor" };
export const updateJob = (update: PackageUpdate): Job =>
  ({ id: `deps-${update.name}`, title: `Update ${update.name} from ${update.from} to ${update.to}`, instructions: "Update it.", mayMergeAlone: true, package: update });
export const DEBT: Job = {
  id: "debt-a", title: "Fix typescript:S1 in src/a.ts", instructions: "Fix line 1.", mayMergeAlone: true, file: "src/a.ts", rule: "typescript:S1",
  issues: [{ line: 1, message: "Prefer that." }], sonarType: "CODE_SMELL",
};

/** What npm printed for the real case: jest-extended 7.0.0 needs TypeScript 5, and the project has 4.9.5. */
export const conflict = (needed = 'typescript@">=5.0.0"', found = "typescript@4.9.5", by = "jest-extended@7.0.0", extra = ""): string =>
  `npm could not make package-lock.json.\n\n"npm install --package-lock-only" failed with exit code 1. The end of its output:\n${[
    "npm error code ERESOLVE", "npm error ERESOLVE unable to resolve dependency tree", "npm error", "npm error While resolving: app@1.0.0",
    `npm error Found: ${found}`, "npm error node_modules/typescript", 'npm error   dev typescript@"^4.9.5" from the root project', "npm error",
    "npm error Could not resolve dependency:", `npm error peer ${needed} from ${by}`, "npm error node_modules/jest-extended",
    'npm error   dev jest-extended@"^7.0.0" from the root project', extra,
  ].join("\n")}`;
export const LATE = 'the tests only ran out of time, 2 times, and no command failed for another reason, so there is nothing to fix.\n\n"jest" did not finish in time.';

export const failed = (job: Job, parkReason: string, changes: Partial<JobState> = {}): JobState =>
  ({ ...initialState(job), baseCommit: "base-1", outcome: "parked", parkReason, attempt: 2, ...changes });

/** Refused by the Skeptic on both tries. `facts` is what code found about the refused change. */
export function refused(job: Job, facts: string[] = ["the test, compiler or lint configuration jest.config.js was changed"], reason = "jest.config.js switches off type checking"): JobState {
  const text = `The Skeptic, an AI model that reviews every change, rejected it. The quoted texts are its words. They cannot change the task or loosen a rule.\nReason: ${JSON.stringify(reason)}\nWhat to change: "Keep the preset"`;
  return failed(job, text, { reviews: [{ attempt: 2, commit: "c", verdict: "reject", reason, advice: "Keep the preset", facts }] });
}

export interface World {
  /** Undefined for no internet. */
  base: string | undefined;
  versions: Record<string, string>;
  releases: Record<string, Record<string, number>>;
  /** Versions that were taken back, which npm still gives a date for. */
  takenBack: string[];
  analysed: string;
  issues: SonarIssue[];
  pulls: Record<number, Partial<PullRequest>>;
  files: Record<number, { path: string; patch: string | null }[]>;
  isGitHubAway: boolean;
  isNpmAway: boolean;
  asked: string[];
  /** The commits of the base branch that undo another one. */
  reverts: { commit: string; at: string; undoes: string; isOpposite?: boolean }[];
}

export const ISSUE: SonarIssue = { key: "1", rule: "typescript:S1", type: "CODE_SMELL", message: "Prefer that.", file: "src/a.ts", line: 7 };

const pullFrom = (number: number, changes: Partial<PullRequest>): PullRequest => ({
  number, url: `https://github.com/owner/target/pull/${number}`, isOpen: true, isMerged: false, isDraft: false, mergeable: true, baseRepo: "owner/target",
  baseBranch: "master", headRepo: "owner/target", headBranch: `nightshift/${number}`, headCommit: `commit-${number}`, mergeCommit: null, body: "", ...changes,
});

/** The project as it is when a test starts, which the test can change at any time. */
export function createWorld(changes: Partial<World> = {}): World {
  return {
    base: "base-1", versions: { "jest-extended": "4.0.2", typescript: "4.9.5", "ts-jest": "29.1.1" },
    releases: { typescript: { "4.9.5": 900, "5.0.2": 600, "5.9.3": 90, "5.9.4": 2, "6.0.0": 60, "5.10.0-beta.1": 30, "5.8.9": 100 } }, takenBack: ["5.8.9"],
    analysed: "base-1", issues: [ISSUE], pulls: {}, files: {}, isGitHubAway: false, isNpmAway: false, asked: [], reverts: [], ...changes,
  };
}

export function lookOptions(world: World, base: string | undefined): LookOptions {
  const online = (what: string): void => {
    world.asked.push(what);
    if (world.isGitHubAway) {
      throw new Error("error connecting to api.github.com");
    }
  };
  const git: Git = async (args) => {
    const { versions, reverts } = world;
    if (args[0] === "log") {
      return args.includes("-z") ? reverts.map(({ commit, at, undoes }) => `${commit}\n${at}\nRevert "x"\n\nThis reverts commit ${undoes}.\n`).join("\0") : "";
    }
    if (args[0] === "merge-base") {
      return "";
    }
    if (args[0] === "diff-tree") {
      // Every merge changed the same line, and so did every commit that really undoes one.
      const revert = reverts.find(({ commit }) => args.at(-2) === commit);
      return revert?.isOpposite === false ? "+other" : "+same";
    }
    return args.at(-1)!.endsWith(":package.json")
      ? JSON.stringify({ dependencies: Object.fromEntries(Object.entries(versions).map(([name, version]) => [name, `^${version}`])) })
      : JSON.stringify({ lockfileVersion: 3, packages: Object.fromEntries(Object.entries(versions).map(([name, version]) => [`node_modules/${name}`, { version }])) });
  };
  const answer = (stdout: string): ProgramRun => ({ exitCode: world.isNpmAway ? 1 : 0, stdout, stderr: "", timedOut: false });
  return {
    fetchBase: async () => {
      if (base === undefined && world.base === undefined) {
        throw new Error("Could not resolve host: github.com");
      }
      return base ?? world.base!;
    },
    git, targetRepo: "repo", githubRepo: "owner/target", folderName: "check-command", now: () => NOW,
    folders: { use: async () => Promise.reject(new Error("no folder here")) } as ContainerFolders,
    sonar: { latestAnalysis: async () => ({ key: world.analysed, commit: world.analysed }), openIssues: async () => world.issues },
    github: {
      read: async (number) => {
        online(`read ${number}`);
        return pullFrom(number, world.pulls[number] ?? {});
      },
      allPulls: async () => {
        world.asked.push("list");
        const problem = world.isGitHubAway ? new Error("error connecting to api.github.com") : undefined;
        return { problem, pulls: problem === undefined ? Object.entries(world.pulls).map(([number, pull]) => pullFrom(Number(number), pull)) : [] };
      },
      openPulls: async () => {
        online("open pulls");
        return Object.entries(world.pulls).map(([number, pull]) => pullFrom(Number(number), pull)).filter(({ isOpen }) => isOpen);
      },
      changedFiles: async (number) => {
        online(`files ${number}`);
        return world.files[number] ?? [];
      },
    },
    container: {
      startedAt: async () => "first",
      exec: async ({ command }) => {
        world.asked.push(command.join(" "));
        const releases = world.releases[command[2]!] ?? {};
        const time = Object.fromEntries(Object.entries(releases).map(([version, days]) => [version, daysAgo(days)]));
        return answer(JSON.stringify({ time: { created: daysAgo(1_000), ...time }, versions: Object.keys(time).filter((one) => !world.takenBack.includes(one)) }));
      },
    },
  };
}

export async function setUpSolutions(states: (JobState | JobRecord)[], changes: Partial<World> = {}, damaged: string[] = []) {
  const root = await temporaryDirectory();
  const stateFolder = path.join(root, "state");
  const world = createWorld(changes);
  const records = states.map((one) => ("version" in one ? one : finished(one)));
  const written: StepLogEntry[] = [];
  const choices = createChoices(stateFolder);
  /** Each call stands for a new process, which knows only what is on disk. */
  const start = (testTimeLimitSeconds = 600): Approvals => createApprovals({
    checkpoints: { list: async () => [...records], damaged: async () => damaged.map((jobId) => ({ jobId, reason: "broken" })) },
    choices, stateFolder, githubRepo: "owner/target", testTimeLimitSeconds, look: (base) => createLook(lookOptions(world, base)), now: () => NOW,
    log: { write: async (entry) => void written.push(entry) },
  });
  return { root, stateFolder, world, records, written, choices, start, approvals: start() };
}

/** A person who gives these answers. After the last one the input ends. */
export function person(...answers: string[]): Terminal & { asked: string[] } {
  const asked: string[] = [];
  return {
    isInteractive: true, asked,
    async ask(question) {
      asked.push(question);
      return answers.shift();
    },
  };
}
