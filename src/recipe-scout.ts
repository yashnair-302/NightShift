/* Finds the updates of one part of a project with its recipe: what the project uses, and which releases its registry names. */
import { archiveFiles, type ContainerFolders, type WorkFolder } from "./container-folder.ts";
import { describeRun } from "./container-tests.ts";
import { MIN_AGE_DAYS, type SkippedPackage } from "./dependency-scout.ts";
import type { Git } from "./git.ts";
import type { PackageUpdate } from "./job.ts";
import { variablesFor, type Part } from "./project.ts";
import { isSafeName, readEntries, stepOf, type Entry, type Read } from "./recipe-reader.ts";
import type { Listing, Recipe } from "./recipes.ts";

const DAY_MS = 24 * 60 * 60_000;
const REQUEST_LIMIT_MS = 30_000;
const MOST_REDIRECTS = 3;
const MOST_BYTES = 32 * 1024 * 1024;
/** Registries such as crates.io refuse a request that does not say who asks. */
const HEADERS = { accept: "application/json", "user-agent": "NightShift (https://github.com/yashnair-302/NightShift)" };

export interface PartPlace {
  folders: ContainerFolders;
  git: Git;
  targetRepo: string;
  installTimeLimitSeconds: number;
}

export const placeOf = ({ id, recipe, folder }: Part): NonNullable<PackageUpdate["place"]> => ({ recipe: id, tool: recipe.tool, folder });

export const variablesOf = (part: Part) => ({ variables: (cache: string) => variablesFor({ parts: [part] }, cache) });

/** Runs a listing in the folder of the part. Some tools end with 1 when they found something. */
export async function readListing(folder: WorkFolder, part: Part, listing: Listing, limitMs: number): Promise<Read> {
  const run = await folder.run(listing.command, limitMs, undefined, part.folder);
  const isDone = !run.timedOut && (run.exitCode === 0 || run.exitCode === 1);
  const read = isDone ? readEntries(run.stdout, listing) : undefined;
  if (read === undefined || (run.exitCode === 1 && read.entries.length === 0)) {
    await folder.assertSameContainer();
    throw new Error(`the packages of ${part.recipe.tool} could not be listed. ${describeRun(listing.command, run)}`);
  }
  return read;
}

export async function installFor(folder: WorkFolder, { recipe, folder: place }: Part, limitMs: number): Promise<void> {
  if (recipe.install.length === 0) {
    return;
  }
  const run = await folder.run(recipe.install, limitMs, undefined, place);
  if (run.exitCode !== 0) {
    await folder.assertSameContainer();
    throw new Error(`The packages could not be installed. ${describeRun(recipe.install, run)}`);
  }
}

/** The files of a commit in a new folder of the container, with the packages if the recipe needs them for its listing. */
export function inPart<T>(
  { folders, git, targetRepo, installTimeLimitSeconds }: PartPlace, part: Part, { name, commit }: { name: string; commit: string }, work: (folder: WorkFolder, limitMs: number) => Promise<T>,
): Promise<T> {
  const limitMs = installTimeLimitSeconds * 1_000;
  return folders.use({ name, archive: (file) => archiveFiles(git, targetRepo, commit, file), linkPackagesFrom: null, ...variablesOf(part) }, async (folder) => {
    if (part.recipe.listsAfterInstall === true) {
      await installFor(folder, part, limitMs);
    }
    return work(folder, limitMs);
  });
}

/** The version of each package that a commit uses. */
export async function versionsInUse(place: PartPlace, part: Part, at: { name: string; commit: string }): Promise<Map<string, string>> {
  const listing = part.recipe.inUse ?? part.recipe.list;
  if (listing === undefined) {
    return new Map();
  }
  const { entries } = await inPart(place, part, at, (folder, limitMs) => readListing(folder, part, listing, limitMs));
  return new Map(entries.map(({ name, version }) => [name, version]));
}

const addressFor = (template: string, name: string): string => {
  const encoded = name.split("/").map(encodeURIComponent).join("/");
  return template.replaceAll("{name}", encoded).replaceAll("{lowername}", encoded.toLowerCase());
};

/** The answer of a registry as text. Only its own redirects are followed, for example to the usual spelling of a name. */
async function ask(address: string): Promise<string> {
  let url = new URL(address);
  for (let count = 0; count <= MOST_REDIRECTS; count += 1) {
    const response = await fetch(url, { headers: HEADERS, redirect: "manual", signal: AbortSignal.timeout(REQUEST_LIMIT_MS) });
    const next = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
    if (next !== null) {
      const target = new URL(next, url);
      if (target.origin !== url.origin) {
        throw new Error("the package registry sent the request to another place");
      }
      url = target;
      continue;
    }
    if (response.status !== 200) {
      throw new Error(`the package registry answered with status ${response.status}`);
    }
    const text = await response.text();
    if (text.length > MOST_BYTES) {
      throw new Error("the answer of the package registry is too long");
    }
    return text;
  }
  throw new Error("the package registry sent the request around in a circle");
}

/** Every release that the registry names. */
export const readReleases = async ({ address, ...reader }: NonNullable<Recipe["releases"]>, name: string): Promise<Entry[]> =>
  readEntries(await ask(addressFor(address, name)), reader, name).entries;

/**
 * The update to take: the newest small step that is old enough, else a small one that must still wait, else the newest major one. A release
 * without a date is only taken if there is no other, and then it waits.
 */
export function chooseRelease(from: string, releases: readonly { version: string; date?: string }[], now: Date): Pick<PackageUpdate, "to" | "level" | "releasedAt"> | undefined {
  const steps = releases.flatMap(({ version, date }) => {
    const level = stepOf(from, version);
    return level === undefined ? [] : [{ to: version, level, releasedAt: date ?? null }];
  });
  const isOld = ({ releasedAt }: { releasedAt: string | null }): boolean => releasedAt !== null && now.getTime() - Date.parse(releasedAt) >= MIN_AGE_DAYS * DAY_MS;
  const newest = (found: typeof steps): (typeof steps)[number] | undefined =>
    found.reduce<(typeof steps)[number] | undefined>((best, one) => (best === undefined || stepOf(best.to, one.to) !== undefined ? one : best), undefined);
  const small = steps.filter(({ level }) => level !== "major");
  const major = steps.filter(({ level }) => level === "major");
  return newest(small.filter(isOld)) ?? newest(small) ?? newest(major.filter(isOld)) ?? newest(major);
}

export interface PartUpdates {
  updates: PackageUpdate[];
  skipped: Omit<SkippedPackage, "id">[];
}

const updateFrom = (part: Part, name: string, from: string, chosen: Pick<PackageUpdate, "to" | "level" | "releasedAt">): PackageUpdate =>
  ({ kind: "update", name, from, ...chosen, range: from, vulnerability: null, place: placeOf(part) });

/** Every package of the part for which there is a newer release. Whether it is old enough is decided by the scout, as for npm. */
export async function findPartUpdates(place: PartPlace, part: Part, commit: string, now: Date): Promise<PartUpdates> {
  const { recipe } = part;
  const result: PartUpdates = { updates: [], skipped: [] };
  const listing = recipe.list;
  if (listing === undefined || recipe.update === undefined) {
    return result;
  }
  const { entries, others, refused } = await inPart(place, part, { name: "deps-scout", commit }, (folder, limitMs) => readListing(folder, part, listing, limitMs));
  const where = part.folder === "" ? recipe.tool : `${recipe.tool} in ${part.folder}`;
  if (others > 0 && "line" in recipe.update) {
    result.skipped.push({ name: `${others} other lines of ${where}`, reason: "they ask for packages in a form that NightShift does not update", place: placeOf(part) });
  }
  if (refused > 0) {
    result.skipped.push({ name: `${refused} packages of ${where}`, reason: "its name is not a plain package name", place: placeOf(part) });
  }
  const seen = new Set<string>();
  for (const { name, version, to, date } of entries.filter((entry) => isSafeName(entry.name))) {
    if (seen.has(name)) {
      continue;
    }
    seen.add(name);
    try {
      const releases = to === undefined ? await (recipe.releases === undefined ? [] : readReleases(recipe.releases, name)) : [{ version: to, ...(date === undefined ? {} : { date }) }];
      const chosen = chooseRelease(version, releases, now);
      if (chosen !== undefined) {
        result.updates.push(updateFrom(part, name, version, chosen));
      }
    } catch {
      result.skipped.push({ name, reason: "the package registry gave no usable answer about it", place: placeOf(part) });
    }
  }
  return result;
}
