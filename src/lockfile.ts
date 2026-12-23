import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { archiveFiles, type ContainerFolders } from "./container-folder.ts";
import type { Git } from "./git.ts";
import type { Job, PackageUpdate } from "./job.ts";
import { isInside, isSamePath, realLocation, unlessMissing } from "./paths.ts";
import { describeRun, LOCKFILE } from "./container-tests.ts";
import { isPartFile, NPM_PROJECT, type Part, type Project } from "./project.ts";
import { fill } from "./recipe-reader.ts";
import { inPart, installFor, readListing } from "./recipe-scout.ts";

export { LOCKFILE };
export const MANIFEST = "package.json";

/** Makes the lockfile from exactly the given package.json, and never runs a package's scripts. */
export const LOCK_ONLY = ["npm", "install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"];
/** Updates vulnerable packages in the lockfile alone, as far as package.json allows. */
export const AUDIT_FIX = ["npm", "audit", "fix", "--package-lock-only", "--ignore-scripts", "--no-fund"];

export interface LockfileRequest {
  job: Job;
  worktreePath: string;
  /** The commit whose lockfile npm starts from. */
  resetTo: string;
}

export type LockfileResult = { made: true; command: string } | { made: false; reason: string };

export interface LockfileMaker {
  /** Writes npm's new package-lock.json into the worktree. Nothing else comes back from the container. */
  make(request: LockfileRequest): Promise<LockfileResult>;
}

export interface LockfileOptions {
  folders: ContainerFolders;
  git: Git;
  targetRepo: string;
  installTimeLimitSeconds: number;
  /** Without it, there are no package files but those of npm. */
  project?: Project;
}

/** A lockfile is a JSON object with a version number, whatever else npm printed. */
export function isLockfile(text: string): boolean {
  try {
    const value = JSON.parse(text) as { lockfileVersion?: unknown } | null;
    return typeof value?.lockfileVersion === "number";
  } catch {
    return false;
  }
}

/** The checksum of every file, so that a change of any of them shows. */
const SUMS = ["find", ".", "-type", "f", "-exec", "sha256sum", "{}", "+"];

/** Reads the output of `sha256sum`. What changes in the build folders does not count. */
function readSums(text: string, buildFolders: readonly string[]): Map<string, string> {
  const lines = text.split("\n").filter((line) => line !== "");
  return new Map(lines.map((line): [string, string] => {
    const place = line.indexOf("./");
    return [line.slice(place + 2), line.slice(0, place)];
  }).filter(([file]) => !file.split("/").slice(0, -1).some((name) => buildFolders.includes(name))));
}

/** The text with the one line that names the old version changed to the new one, or why that cannot be done. */
export function changeLine(text: string, form: string, { name, from, to }: Pick<PackageUpdate, "name" | "from" | "to">): { text: string } | { why: string } {
  const [old = "", next = ""] = [from, to].flatMap((version) => fill([form], { name, version }));
  const lines = text.split("\n");
  const places = lines.flatMap((line, index) => (line.trim() === old ? [index] : []));
  if (places.length !== 1) {
    return { why: `${places.length === 0 ? "no line asks" : "more than one line asks"} for exactly this version of ${name}` };
  }
  return { text: lines.map((line, index) => (index === places[0] ? line.replace(old, () => next) : line)).join("\n") };
}

export function createLockfileMaker({ folders, git, targetRepo, installTimeLimitSeconds, project = NPM_PROJECT }: LockfileOptions): LockfileMaker {
  const limitMs = installTimeLimitSeconds * 1_000;
  const run = (args: string[], input?: string) => git(args, { cwd: targetRepo, ...(input === undefined ? {} : { input }) });
  const fileAt = async (commit: string, name: string): Promise<string | undefined> => {
    try {
      return await run(["cat-file", "blob", `${commit}:${name}`]);
    } catch {
      return undefined;
    }
  };

  /** The new package files go only into the ordinary folder of the worktree, whatever Tirion made there. */
  const writeInto = async (worktreePath: string, name: string, text: string): Promise<void> => {
    const [root, file] = [await realLocation(worktreePath), path.join(worktreePath, name)];
    const real = await realLocation(file);
    if (!isInside(root, real) || !isSamePath(real, path.join(root, name))) {
      throw new Error(`${name} is not an ordinary file in the working copy`);
    }
    await writeFile(file, text);
  };

  const makeLine = async (part: Part, update: PackageUpdate, edit: { file: string; line: string }, { worktreePath, resetTo }: LockfileRequest): Promise<LockfileResult> => {
    const name = path.posix.join(part.folder, edit.file);
    const old = await fileAt(resetTo, name);
    if (old === undefined) {
      return { made: false, reason: `the package files could not be changed: ${name} is missing` };
    }
    // On a second try, the commit holds the new version already.
    const isDone = old.split("\n").some((line) => line.trim() === fill([edit.line], { name: update.name, version: update.to })[0]);
    const changed = isDone ? { text: old } : changeLine(old, edit.line, update);
    if ("why" in changed) {
      return { made: false, reason: `the package files could not be changed: ${changed.why}` };
    }
    await writeInto(worktreePath, name, changed.text);
    return { made: true, command: `changed ${update.name} in ${name}` };
  };

  /** Runs the tool on the files of the commit. Only the package files of the recipe ever come back, and only if nothing else changed. */
  const makeWithTool = async (part: Part, update: PackageUpdate, commands: readonly string[][], { job, worktreePath, resetTo }: LockfileRequest): Promise<LockfileResult> => {
    const { recipe, folder: place } = part;
    const values = { name: update.name, lowername: update.name.toLowerCase(), version: update.to };
    return inPart({ folders, git, targetRepo, installTimeLimitSeconds }, part, { name: `lock-${job.id}`, commit: resetTo }, async (folder): Promise<LockfileResult> => {
      const sums = async () => {
        const run = await folder.run(SUMS, limitMs);
        if (run.exitCode !== 0) {
          await folder.assertSameContainer();
          throw new Error(`the files could not be compared. ${describeRun(SUMS, run)}`);
        }
        return readSums(run.stdout, recipe.buildFolders);
      };
      const before = await sums();
      const filled = commands.map((command) => fill(command, values));
      for (const command of filled) {
        const run = await folder.run(command, limitMs, undefined, place);
        if (run.exitCode !== 0) {
          await folder.assertSameContainer();
          return { made: false, reason: `the package files could not be changed.\n\n${describeRun(command, run)}` };
        }
      }
      const after = await sums();
      const changed = [...new Set([...before.keys(), ...after.keys()])].filter((file) => before.get(file) !== after.get(file));
      const other = changed.find((file) => !isPartFile(part, file) || !after.has(file));
      if (other !== undefined) {
        return { made: false, reason: `${recipe.tool} changed or removed more than the package files that its recipe names: ${other}` };
      }
      const listing = recipe.inUse ?? recipe.list;
      if (listing !== undefined) {
        await (recipe.listsAfterInstall === true && recipe.inUse === undefined ? installFor(folder, part, limitMs) : undefined);
        const version = (await readListing(folder, part, listing, limitMs)).entries.find(({ name }) => name === update.name)?.version;
        if (version !== update.to) {
          return { made: false, reason: `${recipe.tool} chose another version of ${update.name} than ${update.to}: ${version ?? "none"}` };
        }
      }
      // What Tirion did to a package file does not count, so the ones that the tool left alone are put back too.
      for (const file of [...after.keys()].filter((one) => isPartFile(part, one) && !changed.includes(one))) {
        await writeInto(worktreePath, file, (await fileAt(resetTo, file)) ?? "");
      }
      for (const file of changed) {
        const back = await folder.read(file, limitMs);
        if (back.exitCode !== 0) {
          await folder.assertSameContainer();
          return { made: false, reason: `the package files could not be changed: ${file} cannot be read` };
        }
        await writeInto(worktreePath, file, back.stdout);
      }
      return { made: true, command: filled.map((command) => command.join(" ")).join("; ") };
    });
  };

  const makeByRecipe = async (request: LockfileRequest, update: PackageUpdate): Promise<LockfileResult> => {
    const part = project.parts.find(({ id, folder }) => id === update.place!.recipe && folder === update.place!.folder);
    const how = part?.recipe.update;
    if (part === undefined || how === undefined) {
      return { made: false, reason: `the package files could not be changed: the project has no recipe for ${update.place!.tool} any more` };
    }
    return "commands" in how ? makeWithTool(part, update, how.commands, request) : makeLine(part, update, how, request);
  };

  /** A tree of just the two files, so that `git archive` sends nothing else. */
  const treeOf = async (manifest: string, lockfile: string): Promise<string> => {
    const store = async (text: string) => (await run(["hash-object", "-w", "--no-filters", "--stdin"], text)).trim();
    const [one, other] = [await store(manifest), await store(lockfile)];
    return (await run(["mktree"], `100644 blob ${one}\t${MANIFEST}\n100644 blob ${other}\t${LOCKFILE}\n`)).trim();
  };

  return {
    async make(request) {
      const { job, worktreePath, resetTo } = request;
      const change = job.package;
      if (change?.kind === "update" && change.place !== undefined) {
        return makeByRecipe(request, change);
      }
      if (change === undefined) {
        throw new Error(`Job ${job.id} is not a package job.`);
      }
      // Tirion changed package.json in the worktree; the lockfile job keeps the committed one.
      const manifest = change.kind === "lockfile"
        ? await fileAt(resetTo, MANIFEST)
        : await unlessMissing(readFile(path.join(worktreePath, MANIFEST), "utf8"));
      const oldLockfile = await fileAt(resetTo, LOCKFILE);
      if (manifest === undefined || oldLockfile === undefined) {
        return { made: false, reason: `${MANIFEST} or ${LOCKFILE} is missing in the top folder` };
      }
      const tree = await treeOf(manifest, oldLockfile);
      const command = change.kind === "lockfile" ? AUDIT_FIX : LOCK_ONLY;
      return folders.use({
        name: `lock-${job.id}`,
        archive: (file) => archiveFiles(git, targetRepo, tree, file),
        linkPackagesFrom: null,
      }, async (folder): Promise<LockfileResult> => {
        const npm = await folder.run(command, limitMs);
        // npm audit fix ends with 1 when some vulnerabilities are left; the lockfile can still be better.
        const isFine = npm.exitCode === 0 || (change.kind === "lockfile" && npm.exitCode === 1 && !npm.timedOut);
        if (!isFine) {
          await folder.assertSameContainer();
          return { made: false, reason: `npm could not make ${LOCKFILE}.\n\n${describeRun(command, npm)}` };
        }
        const back = await folder.read(LOCKFILE, limitMs);
        if (back.exitCode !== 0 || !isLockfile(back.stdout)) {
          await folder.assertSameContainer();
          return { made: false, reason: `npm left no readable ${LOCKFILE} behind` };
        }
        if (back.stdout === oldLockfile) {
          return { made: false, reason: `npm changed nothing in ${LOCKFILE}` };
        }
        await writeFile(path.join(worktreePath, LOCKFILE), back.stdout);
        return { made: true, command: command.join(" ") };
      });
    },
  };
}
