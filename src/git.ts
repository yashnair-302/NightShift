import { execFile } from "node:child_process";
import { devNull } from "node:os";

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
}

/** A GIT_DIR or similar left in our own environment would point git at another repo. */
function gitEnvironment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const inherited = Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_"));
  return { ...Object.fromEntries(inherited), GIT_TERMINAL_PROMPT: "0", ...extra };
}

/** Runs one git command with hooks off and returns what it printed. */
export type Git = (args: readonly string[], options: GitOptions) => Promise<string>;

/** `executable` is a full path, so that nothing else called git on the PATH can be started by mistake. */
export function createGit(executable: string): Git {
  return (args, { cwd, env, input }) => new Promise((resolve, reject) => {
    const options = { cwd, env: gitEnvironment(env), maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true };
    const child = execFile(executable, [...SAFE_CONFIG, ...args], options, (error, stdout, stderr) => {
      if (error === null) {
        resolve(stdout);
      } else {
        reject(new Error(`git ${args[0]} failed: ${stderr.trim() || error.message}`, { cause: error }));
      }
    });
    // Git may end without reading its input; its exit code already tells what happened.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input ?? "");
  });
}
