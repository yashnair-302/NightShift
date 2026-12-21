/*
 * Stands in for Tirion, so no test calls an AI model:
 *   node fake-tirion.ts <plan folder> <Tirion's own arguments>
 * The n-th run does what the n-th entry of plan.json says. Every run is recorded in runs.jsonl.
 */
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { GIT } from "../find-git.ts";

const SCRIPT = fileURLToPath(import.meta.url);

export interface FakeRun {
  /** Files to write, by path in the worktree. */
  write?: Record<string, string>;
  remove?: string[];
  /** Git commands to run in the worktree. */
  git?: string[][];
  report?: Record<string, unknown>;
  stderr?: string;
  exitCode?: number;
  /**
   * Never end, and keep writing late-*.txt files, also from a child process. This happens in a detached copy
   * with the same arguments: Windows ends a direct child of Node together with its parent, and the tests
   * need a Tirion that survives the crew.
   */
  hang?: boolean;
}

export interface RecordedRun {
  pid: number;
  childPid: number | null;
  args: string[];
  env: Record<string, string>;
  stdin: string;
}

function keepWriting(file: string): void {
  setInterval(() => {
    try {
      appendFileSync(file, "still here\n");
    } catch {
      // The folder is being reset; a real program would carry on too.
    }
  }, 20);
}

function record(folder: string, run: Pick<RecordedRun, "childPid" | "args" | "stdin">): void {
  const entry: RecordedRun = { pid: process.pid, env: process.env as Record<string, string>, ...run };
  appendFileSync(path.join(folder, "runs.jsonl"), `${JSON.stringify(entry)}\n`);
}

function worktreeIn(args: string[]): string {
  return args[args.indexOf("--cd") + 1]!;
}

function hang(folder: string, args: string[]): void {
  const file = (name: string) => path.join(worktreeIn(args), name);
  const child = spawn(process.execPath, [SCRIPT, "child", file("late-child.txt")], { stdio: "ignore" });
  keepWriting(file("late-parent.txt"));
  record(folder, { childPid: child.pid ?? null, args, stdin: "" });
}

async function main(folder: string, args: string[]): Promise<void> {
  const stdin = await text(process.stdin);
  const worktree = worktreeIn(args);
  const runs = path.join(folder, "runs.jsonl");
  const count = existsSync(runs) ? readFileSync(runs, "utf8").trim().split("\n").length : 0;
  const plan = (JSON.parse(readFileSync(path.join(folder, "plan.json"), "utf8")) as FakeRun[])[count] ?? {};

  for (const [file, contents] of Object.entries(plan.write ?? {})) {
    mkdirSync(path.dirname(path.join(worktree, file)), { recursive: true });
    writeFileSync(path.join(worktree, file), contents);
  }
  plan.remove?.forEach((file) => rmSync(path.join(worktree, file), { recursive: true }));
  plan.git?.forEach((command) => execFileSync(GIT, command, { cwd: worktree, stdio: "ignore" }));

  if (plan.hang) {
    spawn(process.execPath, [SCRIPT, "hang", folder, ...args], { stdio: "ignore", detached: true });
    return;
  }
  record(folder, { childPid: null, args, stdin });
  process.stderr.write(plan.stderr ?? "");
  process.stdout.write(JSON.stringify({ schema_version: 1, ...plan.report }));
  process.exitCode = plan.exitCode ?? 0;
}

const [first = "", ...rest] = process.argv.slice(2);
if (first === "child") {
  keepWriting(rest[0]!);
} else if (first === "hang") {
  hang(rest[0]!, rest.slice(1));
} else {
  await main(first, rest);
}
