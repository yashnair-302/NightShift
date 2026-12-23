/*
 * Stands in for Docker, so no test needs a container:
 *   node fake-docker.ts <folder> <docker's own arguments>
 * docker.json in the folder describes the container, and fs/ in the folder is its disk. Every call is recorded in
 * docker.jsonl. The scripts are not run; the names they are given say what to do.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { buffer } from "node:stream/consumers";

export interface FakeCommand {
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  hang?: boolean;
  /** Does the above only while this file holds this text, and passes otherwise. */
  onlyIf?: { file: string; holds: string };
}

export interface FakeDocker {
  running: boolean;
  /** Stops the container as soon as this command runs. */
  stopOn?: string;
  /** Restarts the container as soon as this command runs. */
  restartOn?: string;
  startedAt: string;
  /** What a test command does; by default it passes. `check-a` also fails if a.txt says "broken". */
  commands: Record<string, FakeCommand>;
  /** What npm does. It never reaches a registry. */
  npm?: FakeNpm;
}

export interface FakeNpm {
  /** What `npm outdated --json` prints. */
  outdated?: Record<string, unknown>;
  /** The vulnerabilities that `npm audit --json` prints. */
  vulnerabilities?: Record<string, unknown>;
  /** What `npm view <name> time --json` prints, by package name. */
  times?: Record<string, Record<string, string>>;
  /** Exit codes of `npm ci`, `npm install` and `npm audit fix`; 0 by default. */
  exitCodes?: { ci?: number; install?: number; fix?: number };
  /** Files that `npm install` and `npm audit fix` also write, which must never come back. */
  extraFiles?: Record<string, string>;
  /** Subcommands that print an error instead of JSON. */
  garbled?: string[];
}

export interface RecordedDocker {
  args: string[];
  env: Record<string, string>;
}

const [folder = "", ...args] = process.argv.slice(2);
const file = path.join(folder, "docker.json");
const state = JSON.parse(readFileSync(file, "utf8")) as FakeDocker;
const onDisk = (place: string): string => path.join(folder, "fs", ...place.split("/"));

function fail(stderr: string, exitCode: number): never {
  process.stderr.write(`${stderr}\n`);
  process.exit(exitCode);
}

/** Unpacks the plain files of a tar archive. */
function unpack(archive: Buffer, target: string): void {
  for (let start = 0; archive[start]; ) {
    const field = (from: number, length: number) => archive.toString("utf8", start + from, start + from + length).split("\0")[0]!;
    const size = Number.parseInt(field(124, 12), 8);
    if (field(156, 1) === "0") {
      const place = path.join(target, field(0, 100));
      mkdirSync(path.dirname(place), { recursive: true });
      writeFileSync(place, archive.subarray(start + 512, start + 512 + size));
    }
    start += 512 + Math.ceil(size / 512) * 512;
  }
}

function runCommand(command: string, workdir: string): void {
  const planned = state.commands[command] ?? {};
  const { onlyIf } = planned;
  const applies = onlyIf === undefined || readFileSync(path.join(onDisk(workdir), onlyIf.file), "utf8").includes(onlyIf.holds);
  const { exitCode = 0, stdout = "", stderr = "", hang = false } = applies ? planned : {};
  if (hang) {
    setTimeout(() => {}, 600_000);
    return;
  }
  const isBroken = command === "check-a" && readFileSync(path.join(onDisk(workdir), "a.txt"), "utf8").includes("broken");
  process.stdout.write(stdout);
  process.stderr.write(isBroken ? "a.txt is broken\n" : stderr);
  process.exitCode = isBroken ? 1 : exitCode;
}

/** Writes what npm would leave behind: the lockfile, but also other files and a changed package.json. */
function writeLockfile(place: string, lockfile: object, npm: FakeNpm): void {
  writeFileSync(path.join(place, "package-lock.json"), `${JSON.stringify(lockfile, null, 2)}\n`);
  for (const [name, contents] of Object.entries(npm.extraFiles ?? {})) {
    mkdirSync(path.dirname(path.join(place, name)), { recursive: true });
    writeFileSync(path.join(place, name), contents);
  }
}

function runNpm([subcommand = "", ...rest]: string[], place: string): void {
  const npm = state.npm ?? {};
  const print = (value: unknown, found: boolean) => {
    process.stdout.write(JSON.stringify(value));
    process.exitCode = found ? 1 : 0;
  };
  const read = (name: string) => JSON.parse(readFileSync(path.join(place, name), "utf8")) as Record<string, unknown>;
  if (npm.garbled?.includes(subcommand)) {
    fail("npm ERR! network request failed", 1);
  } else if (subcommand === "ci") {
    mkdirSync(path.join(place, "node_modules"), { recursive: true });
    writeFileSync(path.join(place, "node_modules", ".installed"), "yes");
    process.exitCode = npm.exitCodes?.ci ?? 0;
  } else if (subcommand === "outdated") {
    print(npm.outdated ?? {}, Object.keys(npm.outdated ?? {}).length > 0);
  } else if (subcommand === "audit" && rest[0] === "fix") {
    writeLockfile(place, { ...read("package-lock.json"), auditFixed: true }, npm);
    process.exitCode = npm.exitCodes?.fix ?? 0;
  } else if (subcommand === "audit") {
    const vulnerabilities = npm.vulnerabilities ?? {};
    print({ auditReportVersion: 2, vulnerabilities }, Object.keys(vulnerabilities).length > 0);
  } else if (subcommand === "install" && rest.includes("--package-lock-only")) {
    writeLockfile(place, { lockfileVersion: 3, packages: { "": { dependencies: read("package.json")["dependencies"] } } }, npm);
    writeFileSync(path.join(place, "package.json"), "{\"changed\": \"by npm\"}\n");
    process.exitCode = npm.exitCodes?.install ?? 0;
  } else if (subcommand === "view" && npm.times?.[rest[0]!] !== undefined) {
    const time = npm.times[rest[0]!]!;
    // With more than one field, npm names each of them.
    print(rest.includes("versions") ? { time, versions: Object.keys(time) } : time, false);
  } else {
    fail(`npm: unknown command ${subcommand} ${rest.join(" ")}`, 1);
  }
}

function runCat(file: string, workdir: string | undefined): void {
  const place = file.startsWith("/") ? onDisk(file) : path.join(onDisk(workdir ?? "/"), file);
  if (!existsSync(place)) {
    fail(`cat: ${file}: No such file or directory`, 1);
  }
  process.stdout.write(readFileSync(place));
}

const entry: RecordedDocker = { args, env: process.env as Record<string, string> };
appendFileSync(path.join(folder, "docker.jsonl"), `${JSON.stringify(entry)}\n`);
if (!state.running) {
  fail("Error response from daemon: the container is not running", 1);
}
if (args[0] === "container" && args[1] === "inspect") {
  process.stdout.write(`true false ${state.startedAt}\n`);
} else if (args[0] === "exec") {
  const rest = args.slice(args.indexOf("test-container") + 1);
  const [target = "", project = ""] = rest.slice(4);
  if (rest[3] === "nightshift-clean") {
    rmSync(onDisk(project), { recursive: true, force: true });
  } else if (rest[3] === "nightshift-prepare") {
    if (existsSync(onDisk(target))) {
      fail("mkdir: File exists", 1);
    }
    unpack(await buffer(process.stdin), path.join(onDisk(target), "repo"));
  } else {
    const command = rest[0]!;
    if (state.stopOn === command || state.restartOn === command) {
      writeFileSync(file, JSON.stringify({ ...state, running: state.stopOn !== command, startedAt: "later" }));
      process.exit(137);
    }
    const workdir = args.includes("--workdir") ? args[args.indexOf("--workdir") + 1] : undefined;
    if (command === "npm") {
      runNpm(rest.slice(1), onDisk(workdir!));
    } else if (command === "cat") {
      runCat(rest.at(-1)!, workdir);
    } else {
      runCommand(command, workdir!);
    }
  }
} else {
  fail(`unknown command ${args.join(" ")}`, 125);
}
