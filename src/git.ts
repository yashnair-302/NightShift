import { execFile } from "node:child_process";
import { devNull } from "node:os";
import { cleanEnvironment } from "./program.ts";

/** The target repo is third-party code, so none of its hooks may run, and nothing may keep running afterwards. */
const SAFE_CONFIG = [
  `core.hooksPath=${devNull}`,
  "core.fsmonitor=false",
  "core.longpaths=true",
  "commit.gpgSign=false",
  "gc.auto=0",
  "maintenance.auto=false",
].flatMap((setting) => ["-c", setting]);

const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

export interface GitOptions {
  cwd: string;
  env?: Record<string, string>;
  input?: string;
  /** For commands that use the network; without it a command may take as long as it likes. */
  timeLimitMs?: number;
}

/** A GIT_DIR or similar in our own environment would point git at another repo. */
function gitEnvironment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const inherited = Object.entries(cleanEnvironment()).filter(([name]) => !/^GIT_/i.test(name));
  // Nobody is there to answer a sign-in window either.
  return { ...Object.fromEntries(inherited), GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", ...extra };
}

/** Runs one git command with hooks off and returns what it printed. */
export type Git = (args: readonly string[], options: GitOptions) => Promise<string>;

/** Every file in a commit, by path, with git's file mode. */
export async function listFiles(git: Git, repo: string, commit: string): Promise<Map<string, string>> {
  const output = await git(["ls-tree", "-r", "-z", commit], { cwd: repo });
  return new Map(output.split("\0").filter((entry) => entry !== "").map((entry) => {
    const tab = entry.indexOf("\t");
    return [entry.slice(tab + 1), entry.slice(0, entry.indexOf(" "))];
  }));
}

/** Whether a commit is in the history of another one. A commit that this repo does not have is not. */
export async function containsCommit(git: Git, repo: string, commit: string, tip: string): Promise<boolean> {
  if (!/^[0-9a-f]{40,64}$/.test(commit)) {
    return false;
  }
  try {
    await git(["merge-base", "--is-ancestor", commit, tip], { cwd: repo });
    return true;
  } catch {
    return false;
  }
}

/** `executable` is a full path, so that nothing else called git on the PATH can be started by mistake. */
export function createGit(executable: string): Git {
  return (args, { cwd, env, input, timeLimitMs = 0 }) => new Promise((resolve, reject) => {
    const options = { cwd, env: gitEnvironment(env), maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true, timeout: timeLimitMs };
    const child = execFile(executable, [...SAFE_CONFIG, ...args], options, (error, stdout, stderr) => {
      if (error === null) {
        resolve(stdout);
      } else {
        const reason = timeLimitMs > 0 && error.killed ? "operation timed out" : stderr.trim() || error.message;
        reject(new Error(`git ${args[0]} failed: ${reason}`, { cause: error }));
      }
    });
    // Git may end without reading its input; its exit code already tells what happened.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input ?? "");
  });
}
