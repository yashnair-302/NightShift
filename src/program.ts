import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { tmpdir } from "node:os";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/** Without these, a program can only use its own saved login, and learns no secret of ours. */
const REMOVED_VARIABLES = /^(ANTHROPIC|CLAUDE|GH_|GITHUB_|SONAR)/i;
const MOST_BYTES = 64 * 1024 * 1024;

export function cleanEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !REMOVED_VARIABLES.test(name)));
}

export interface ProgramOptions {
  timeLimitMs: number;
  input?: string;
  /** Sent as input instead of `input`. */
  inputFile?: string;
  /** Only this many bytes from the end of the output are kept. */
  mostBytes?: number;
}

export interface ProgramRun {
  /** -1 if it did not start or was stopped. */
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Why the program could not be started. */
  startProblem?: string;
}

export type RunProgram = (args: readonly string[], options: ProgramOptions) => Promise<ProgramRun>;

function keepEnd(stream: Readable, mostBytes: number): () => string {
  const chunks: Buffer[] = [];
  let size = 0;
  stream.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
    size += chunk.length;
    while (size - chunks[0]!.length >= mostBytes) {
      size -= chunks.shift()!.length;
    }
  });
  return () => Buffer.concat(chunks).toString("utf8");
}

/** Runs a program by its full path, without a shell and without our secrets. It never throws. */
export function createProgram(executable: string, leadingArguments: readonly string[] = []): RunProgram {
  return (args, { timeLimitMs, input = "", inputFile, mostBytes = MOST_BYTES }) => new Promise((resolve) => {
    const child = spawn(executable, [...leadingArguments, ...args], {
      cwd: tmpdir(), env: cleanEnvironment(), windowsHide: true, stdio: "pipe",
    });
    const stdout = keepEnd(child.stdout, mostBytes);
    const stderr = keepEnd(child.stderr, mostBytes);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeLimitMs);
    const finish = (exitCode: number, startProblem?: string): void => {
      clearTimeout(timer);
      resolve({ exitCode, stdout: stdout(), stderr: stderr(), timedOut, ...(startProblem === undefined ? {} : { startProblem }) });
    };
    child.on("error", (error: NodeJS.ErrnoException) => finish(-1, error.code ?? error.message));
    child.on("close", (code) => finish(code ?? -1));
    // A child of the stopped program may hold the output open, so its end is not waited for.
    child.on("exit", () => timedOut && finish(-1));
    // The program may end without reading its input; its exit code already tells what happened.
    child.stdin.on("error", () => {});
    if (inputFile === undefined) {
      child.stdin.end(input);
    } else {
      pipeline(createReadStream(inputFile), child.stdin).catch(() => {});
    }
  });
}
