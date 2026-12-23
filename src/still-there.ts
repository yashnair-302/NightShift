/*
 * Whether a problem that the crew could not solve is still there, on the newest commit of the base branch. Code finds out
 * alone and asks no model. What cannot be found out is "not known", and never "solved".
 */
import { directPackages, isPlainName, levelOf, MIN_AGE_DAYS, parseVersion } from "./dependency-scout.ts";
import { archiveFiles, type ContainerFolders } from "./container-folder.ts";
import type { Container } from "./docker.ts";
import type { Git } from "./git.ts";
import type { GitHub, PullRequest } from "./github.ts";
import { updatesOf, type Job, type PackageUpdate } from "./job.ts";
import { LOCKFILE, MANIFEST } from "./lockfile.ts";
import { createPullList, type ListingGitHub } from "./pull-list.ts";
import { groupIssues, jobFrom } from "./scout.ts";
import type { SonarClient } from "./sonar.ts";
import type { Part } from "./project.ts";
import { stepOf } from "./recipe-reader.ts";
import { versionsInUse } from "./recipe-scout.ts";
import { oneLine } from "./text.ts";
import { createHistory, type History } from "./undone.ts";

const NPM_LIMIT_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const CREW_BRANCH = "nightshift/";

export type Standing = "solved" | "there" | "not known";

export interface DirectPackage {
  /** What package.json asks for. */
  range: string;
  /** The version in the lockfile, else the one in the range. Undefined if neither is a plain version. */
  installed: string | undefined;
  /** The version in the lockfile alone. */
  locked: string | undefined;
}

export interface Release {
  version: string;
  releasedAt: string;
}

/** One look at the project. It asks for each thing only once, also if the answer was an error. */
export interface Look {
  /** The newest commit of the base branch. It throws if nobody can say. */
  base(): Promise<string>;
  standing(job: Job): Promise<Standing>;
  /** A direct package on the base branch, or undefined if there is no such one. */
  direct(name: string): Promise<DirectPackage | undefined>;
  /** The releases that are old enough for the crew, without trial versions. */
  releases(name: string): Promise<Release[]>;
  /** The job for the issues that a debt job is about, with today's lines, or undefined if there are none. */
  debtJob(job: Job): Promise<Job | undefined>;
  /** Whether it is open, merged or closed. It never says whether there is a conflict. */
  pull(number: number): Promise<PullRequest>;
  /** What the base branch tells about earlier merges. */
  history(): Promise<History>;
  /** The open pull requests that change one of these packages and that the crew did not make. */
  pullsOfPeople(names: readonly string[]): Promise<number[]>;
}

export interface LookOptions {
  /** Gets the newest commit of the base branch, or gives the one that a plan is made for. */
  fetchBase: () => Promise<string>;
  git: Git;
  targetRepo: string;
  sonar: Pick<SonarClient, "latestAnalysis" | "openIssues">;
  github: Pick<GitHub, "read" | "openPulls" | "changedFiles"> & ListingGitHub;
  /** The fork, as `owner/name`. */
  githubRepo: string;
  container: Pick<Container, "startedAt" | "exec">;
  folders: ContainerFolders;
  /** The name of the folder in the container. A shift and a command that work at the same time need different ones. */
  folderName: string;
  now: () => Date;
  /** What other tools than npm need to look at the packages of a commit. Without it, nobody can say anything about them. */
  /** Keeps an answer from the container for a while, so that a look every minute does not ask it every minute. */
  remember?: <T>(about: string, ask: () => Promise<T>) => Promise<T>;
  tools?: { partOf: (place: NonNullable<PackageUpdate["place"]>) => Part | undefined; installTimeLimitSeconds: number; isPackageFile: (file: string) => boolean };
}

type Json = Record<string, unknown>;
const objectOr = (value: unknown): Json => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {});

function parseJson(text: string, what: string): Json {
  try {
    return objectOr(JSON.parse(text));
  } catch {
    throw new Error(`${what} is not JSON`);
  }
}

const plainIn = (range: string): string => (range.startsWith("^") || range.startsWith("~") ? range.slice(1) : range);

/** Whether a version is the wanted one or newer. Undefined if it cannot be read. */
function hasReached(version: string | undefined, wanted: string): boolean | undefined {
  if (version === undefined || parseVersion(version) === undefined || parseVersion(wanted) === undefined) {
    return undefined;
  }
  return levelOf(version, wanted) === undefined;
}

/** Whether the changed lines of a package.json name one of these packages. Without a patch nobody knows, which counts as yes. */
function touches({ path, patch }: { path: string; patch: string | null }, names: readonly string[], isPackageFile: (file: string) => boolean): boolean {
  const changed = patch?.split("\n").filter((line) => line.startsWith("+") || line.startsWith("-"));
  if (path !== MANIFEST) {
    return isPackageFile(path) && (changed === undefined || changed.some((line) => names.some((name) => line.includes(name))));
  }
  return changed === undefined || changed.some((line) => names.some((name) => line.slice(1).trim().startsWith(`${JSON.stringify(name)}:`)));
}

/** Gives the first answer to every later question about the same thing. */
function createMemory() {
  const known = new Map<string, Promise<unknown>>();
  return <T>(about: string, ask: () => Promise<T>): Promise<T> => {
    const answer = known.get(about) ?? ask();
    known.set(about, answer);
    return answer as Promise<T>;
  };
}

export function createLook(options: LookOptions): Look {
  const { fetchBase, git, targetRepo, sonar, github, githubRepo, container, folders, folderName, now, tools, remember = (_about, ask) => ask() } = options;
  const once = createMemory();
  const list = createPullList(github);
  const base = () => once("base", fetchBase);
  const fileAt = (name: string) => once(`file ${name}`, async () => parseJson(await git(["cat-file", "blob", `${await base()}:${name}`], { cwd: targetRepo }), name));

  const direct = async (name: string): Promise<DirectPackage | undefined> => {
    const range = directPackages(await fileAt(MANIFEST)).get(name);
    if (range === undefined) {
      return undefined;
    }
    const { version } = objectOr(objectOr((await fileAt(LOCKFILE))["packages"])[`node_modules/${name}`]);
    const isPlain = (one: unknown): one is string => typeof one === "string" && parseVersion(one) !== undefined;
    const locked = isPlain(version) ? version : undefined;
    return { range, installed: locked ?? [plainIn(range)].find(isPlain), locked };
  };

  /** npm needs only the two package files for this, so nothing is installed. */
  const vulnerable = () => once("audit", async () => {
    const commit = await base();
    return remember(`audit ${commit}`, () => folders.use({
      name: folderName, archive: (file) => archiveFiles(git, targetRepo, commit, file, [MANIFEST, LOCKFILE]), linkPackagesFrom: null,
    }, async (folder) => {
      const run = await folder.run(["npm", "audit", "--json"], NPM_LIMIT_MS);
      const answer = run.timedOut ? {} : parseJson(run.stdout, "npm's answer");
      if (typeof answer["vulnerabilities"] !== "object") {
        throw new Error("npm did not say which packages are vulnerable");
      }
      return new Set(Object.keys(objectOr(answer["vulnerabilities"])));
    }));
  });

  /** Only the scan of exactly the newest commit counts, as for the debt scout. */
  const issues = () => once("issues", async () => {
    const analysis = await sonar.latestAnalysis();
    if (analysis?.commit !== (await base())) {
      throw new Error("SonarQube has not looked at the newest commit yet");
    }
    const found = await sonar.openIssues();
    if ((await sonar.latestAnalysis())?.key !== analysis.key) {
      throw new Error("a new scan finished while the issues were read");
    }
    return found;
  });

  const debtJob = async ({ file, rule }: Job): Promise<Job | undefined> => {
    const candidate = groupIssues(await issues()).find((one) => one.file === file && one.rule === rule);
    return candidate && { ...jobFrom(candidate), mayMergeAlone: false };
  };

  /** The same for an update with another tool, which says itself which version the newest commit uses. */
  const standingOfPlaced = async ({ name, to }: PackageUpdate, place: NonNullable<PackageUpdate["place"]>): Promise<Standing> => {
    const part = tools?.partOf(place);
    if (tools === undefined || part === undefined) {
      return "not known";
    }
    const inUse = await once(`in use ${place.recipe} ${place.folder}`, async () => {
      const commit = await base();
      return remember(`in use ${commit} ${place.recipe} ${place.folder}`, () => versionsInUse({ ...tools, folders, git, targetRepo }, part, { name: folderName, commit }));
    });
    const version = inUse.get(name);
    if (version === undefined || version === to) {
      // Some tools only list packages that are not up to date, and others may have it no more.
      return version === to ? "solved" : "not known";
    }
    if (stepOf(version, to) !== undefined) {
      return "there";
    }
    return stepOf(to, version) === undefined ? "not known" : "solved";
  };

  const findStanding = async (job: Job): Promise<Standing> => {
    const { package: change, file, rule } = job;
    if (change?.kind === "update" && change.place !== undefined) {
      return standingOfPlaced(change, change.place);
    }
    if (change?.kind === "lockfile") {
      const found = await vulnerable();
      return change.packages.some(({ name }) => found.has(name)) ? "there" : "solved";
    }
    if (change !== undefined) {
      const reached = await Promise.all(updatesOf(job).map(async ({ name, to }) => {
        const found = await direct(name);
        return found === undefined ? true : hasReached(found.installed, to);
      }));
      if (reached.includes(false)) {
        return "there";
      }
      return reached.includes(undefined) ? "not known" : "solved";
    }
    if (file === undefined || rule === undefined) {
      return "not known";
    }
    return (await debtJob(job)) === undefined ? "solved" : "there";
  };

  return {
    base,
    direct,
    debtJob,
    // Whatever goes wrong, such as a lost connection, only means that nobody knows.
    standing: (job) => findStanding(job).catch(() => "not known" as const),
    releases: (name) => once(`releases ${name}`, () => remember(`releases ${name}`, async () => {
      if (!isPlainName(name)) {
        throw new Error("npm is not asked about a package with this name");
      }
      await container.startedAt();
      const run = await container.exec({ command: ["npm", "view", name, "time", "versions", "--json"], folder: "/", timeLimitMs: NPM_LIMIT_MS });
      if (run.exitCode !== 0) {
        throw new Error(`npm did not say which versions of ${oneLine(name, 60)} there are`);
      }
      const { time, versions } = parseJson(run.stdout, "npm's answer");
      // "time" also names versions that were taken back, and a package with one version gives no list.
      const published = new Set(Array.isArray(versions) ? (versions as unknown[]) : [versions]);
      const oldest = now().getTime() - MIN_AGE_DAYS * DAY_MS;
      return Object.entries(objectOr(time)).flatMap(([version, date]): Release[] => {
        const released = typeof date === "string" ? Date.parse(date) : Number.NaN;
        const isFine = published.has(version) && parseVersion(version)?.prerelease === false && released <= oldest;
        return isFine ? [{ version, releasedAt: new Date(released).toISOString() }] : [];
      });
    })),
    pull: (number) => once(`pull ${number}`, async () => (await list.find(number)) ?? github.read(number)),
    history: () => once("history", async () => createHistory(git, targetRepo, githubRepo, await base())),
    pullsOfPeople: async (names) => {
      const pulls = await once("open pulls", () => github.openPulls());
      const theirs = pulls.filter(({ headRepo, baseRepo, headBranch }) => headRepo !== baseRepo || !headBranch.startsWith(CREW_BRANCH));
      const found: number[] = [];
      for (const { number } of names.length === 0 ? [] : theirs) {
        const files = await once(`files ${number}`, () => github.changedFiles(number));
        if (files.some((file) => touches(file, names, tools?.isPackageFile ?? (() => false)))) {
          found.push(number);
        }
      }
      return found;
    },
  };
}
