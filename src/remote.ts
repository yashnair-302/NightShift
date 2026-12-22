import type { Git } from "./git.ts";
import { SetupError } from "./setup-error.ts";
import { TemporaryProblem } from "./temporary-problem.ts";

const NETWORK_LIMIT_MS = 5 * 60_000;
/** For a look that is worth no long wait. */
const QUICK_LIMIT_MS = 30_000;
/** The errors below are recognised by their English words. */
const ENGLISH = { LC_ALL: "C.UTF-8", LANGUAGE: "en" };

const SIGN_IN_TROUBLE = /authentication failed|could not read (username|password)|permission denied|terminal prompts disabled|returned error: 40[13]/i;
const NETWORK_TROUBLE = /could not resolve|failed to connect|couldn't connect|connection (was |timed |refused|reset|closed)|timed out|early eof|hung up|rpc failed|ssl_error|tls handshake|returned error: (429|5\d\d)/i;

/** Another NightShift command, such as `scout`, fetches the same branch at this moment. */
const LOCKED_REF = /cannot lock ref/i;

export type IsExpectedAddress = (address: string, repo: string) => boolean;

/** Whether an address is exactly this repo on github.com, without a user name or token in it. */
export const isGitHubAddress: IsExpectedAddress = (address, repo) => {
  const name = repo.toLowerCase();
  const allowed = [`https://github.com/${name}`, `git@github.com:${name}`, `ssh://git@github.com/${name}`];
  const given = address.toLowerCase();
  return allowed.some((start) => given === start || given === `${start}.git`);
};

export interface RemoteOptions {
  git: Git;
  targetRepo: string;
  /** The fork, as `owner/name`. */
  githubRepo: string;
  baseBranch: string;
  isExpectedAddress?: IsExpectedAddress;
}

/** The target's `origin`. A lost connection is a TemporaryProblem, and every method can be repeated. */
export interface Remote {
  /** Throws a SetupError unless `origin` is the fork, for reading and for pushing. */
  checkAddress(): Promise<void>;
  /** Fetches the base branch, without touching the owner's own branches, and returns its commit. */
  fetchBase(): Promise<string>;
  /** One quick look at the base branch's commit on GitHub. It fetches nothing. */
  peekBase(): Promise<string | undefined>;
  /** The commit of a branch on GitHub, or undefined if there is no such branch. */
  headOf(branch: string): Promise<string | undefined>;
  /** Pushes one commit, never by force. Returns why it was refused, or undefined if it worked. */
  push(commit: string, branch: string): Promise<string | undefined>;
  deleteBranch(branch: string): Promise<void>;
}

const isRefusal = (message: string): boolean => /\[(remote )?rejected\]/.test(message);

function explain(error: unknown): Error {
  const { message } = error as Error;
  if (isRefusal(message)) {
    return error as Error;
  }
  if (SIGN_IN_TROUBLE.test(message)) {
    return new SetupError(`Git cannot sign in to GitHub. Run "gh auth setup-git", or sign in to git again. ${message}`);
  }
  return NETWORK_TROUBLE.test(message) || LOCKED_REF.test(message) ? new TemporaryProblem(message) : (error as Error);
}

export function createRemote(options: RemoteOptions): Remote {
  const { git, targetRepo, githubRepo, baseBranch, isExpectedAddress = isGitHubAddress } = options;
  const run = (args: string[]) => git(args, { cwd: targetRepo });
  const online = async (args: string[], timeLimitMs = NETWORK_LIMIT_MS): Promise<string> => {
    try {
      return await git(args, { cwd: targetRepo, env: ENGLISH, timeLimitMs });
    } catch (error) {
      throw explain(error);
    }
  };
  // The settings of the owner's repo could otherwise add tags or submodules to a push.
  const push = (refspec: string) =>
    online(["push", "--no-follow-tags", "--recurse-submodules=no", "--no-signed", "origin", refspec]);

  const checkAddress = async (): Promise<void> => {
    for (const direction of [[], ["--push"]]) {
      const output = await run(["remote", "get-url", "--all", ...direction, "origin"]).catch(() => "");
      const addresses = output.split(/\r?\n/).filter((line) => line !== "");
      if (addresses.length !== 1 || !isExpectedAddress(addresses[0]!, githubRepo)) {
        // The address itself is not shown, because it could hold a token.
        throw new SetupError(`The ${direction.length === 0 ? "fetch" : "push"} address of "origin" in the target repo must be exactly https://github.com/${githubRepo}.git, without a user name.`);
      }
    }
  };

  const headOf = async (branch: string, timeLimitMs?: number): Promise<string | undefined> => {
    const ref = `refs/heads/${branch}`;
    const lines = (await online(["ls-remote", "origin", ref], timeLimitMs)).split(/\r?\n/);
    return lines.map((line) => line.split("\t")).find(([, name]) => name === ref)?.[0];
  };

  return {
    checkAddress,
    async fetchBase() {
      await checkAddress();
      const ref = `refs/remotes/origin/${baseBranch}`;
      try {
        await online([
          "fetch", "--quiet", "--no-tags", "--no-prune", "--no-recurse-submodules", "--no-write-fetch-head",
          "origin", `+refs/heads/${baseBranch}:${ref}`,
        ]);
      } catch (error) {
        throw (error as Error).message.includes("find remote ref")
          ? new SetupError(`"baseBranch" does not exist on GitHub: ${baseBranch}`)
          : error;
      }
      return (await run(["rev-parse", "--verify", `${ref}^{commit}`])).trim();
    },
    async peekBase() {
      await checkAddress();
      return headOf(baseBranch, QUICK_LIMIT_MS);
    },
    headOf: (branch) => headOf(branch),
    async push(commit, branch) {
      if (branch === baseBranch) {
        throw new Error("The crew never pushes to the base branch.");
      }
      await checkAddress();
      try {
        await push(`${commit}:refs/heads/${branch}`);
        return undefined;
      } catch (error) {
        const { message } = error as Error;
        if (isRefusal(message)) {
          return message;
        }
        throw error;
      }
    },
    async deleteBranch(branch) {
      if (branch === baseBranch) {
        throw new Error("The crew never deletes the base branch.");
      }
      await checkAddress();
      await push(`:refs/heads/${branch}`);
    },
  };
}
