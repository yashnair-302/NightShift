import { systemClock, type Clock } from "./clock.ts";
import { createShapes, type Json } from "./json.ts";
import { lastLines } from "./outcome.ts";
import type { ProgramRun, RunProgram } from "./program.ts";
import { SetupError } from "./setup-error.ts";
import { TemporaryProblem } from "./temporary-problem.ts";

const REQUEST_LIMIT_MS = 60_000;
const PAGE_SIZE = 100;
/** The app behind SonarQube's own check. It is not read here, because the gate check decides. */
const SONAR_APPS = new Set(["sonarqubecloud", "sonarcloud"]);

const SIGN_IN_TROUBLE = /HTTP 401|gh auth login|authentication token/i;
const NETWORK_TROUBLE = /HTTP (429|5\d\d)|error connecting to|dial tcp|no such host|connection (reset|refused)|timeout|timed out|unexpected EOF|TLS handshake|base branch was modified/i;

const { object, list, text, wholeNumber, flag, optional, wrongShape } = createShapes("GitHub");

/** GitHub answered, and the answer was no. */
export class GitHubRefusal extends Error {
  override name = "GitHubRefusal";
}

export interface PullRequest {
  number: number;
  url: string;
  isOpen: boolean;
  isMerged: boolean;
  isDraft: boolean;
  /** Null while GitHub is still working it out. */
  mergeable: boolean | null;
  baseRepo: string;
  baseBranch: string;
  /** Null if the repo was deleted. */
  headRepo: string | null;
  headBranch: string;
  headCommit: string;
  mergeCommit: string | null;
  body: string;
}

export interface CommitCheck {
  name: string;
  state: "running" | "passed" | "failed" | "stuck";
  /** What the check itself says about its result. */
  detail: string;
}

export interface Issue {
  number: number;
  /** Null if the account was deleted. */
  author: string | null;
  isOpen: boolean;
  body: string;
}

export interface RepoFacts {
  name: string;
  isArchived: boolean;
  canPush: boolean;
  defaultBranch: string;
  isPrivate: boolean;
}

/** Whose login the GitHub CLI uses. */
export interface Account {
  login: string;
  id: number;
  /** Null if the account shows none. */
  name: string | null;
}

export interface MergeRequest {
  number: number;
  commit: string;
  authorEmail: string;
  subject: string;
  body: string;
}

/**
 * One GitHub repo, through `gh` and its saved login. Every call names the repo, so `gh` cannot pick the original
 * project of a fork. It throws a TemporaryProblem, a SetupError or a GitHubRefusal.
 */
export interface GitHub {
  login(): Promise<string>;
  account(): Promise<Account>;
  /** The paths of the files of a branch. GitHub cuts the list of a very large repo. */
  filesOf(branch: string): Promise<string[]>;
  facts(): Promise<RepoFacts>;
  /** The languages of the repo and how many bytes of each it holds. */
  languages(): Promise<Record<string, number>>;
  /** What is left of the hourly allowance of requests. Asking for it costs none. */
  allowance(): Promise<{ remaining: number; resetAt: Date }>;
  /** Every pull request from this branch, also closed ones, the latest first. */
  find(branch: string): Promise<PullRequest[]>;
  read(number: number): Promise<PullRequest>;
  /** Every open pull request, whoever made it. */
  openPulls(): Promise<PullRequest[]>;
  /**
   * Every pull request, also closed ones, the newest first, but never whether it has a conflict. If a later page fails, the ones
   * before it still count, and `problem` says what went wrong.
   */
  allPulls(): Promise<{ pulls: PullRequest[]; problem: Error | undefined }>;
  /** The files that a pull request changes. The patch is null if GitHub does not send one, for example because it is too long. */
  changedFiles(number: number): Promise<{ path: string; patch: string | null }[]>;
  open(request: { title: string; body: string; branch: string; base: string }): Promise<PullRequest>;
  describe(number: number, body: string): Promise<void>;
  /** The texts of all comments, the oldest first. */
  comments(number: number): Promise<string[]>;
  comment(number: number, body: string): Promise<void>;
  /** The issues that this account opened, also closed ones, if they changed since then. Pull requests are left out. */
  issues(author: string, since: string): Promise<Issue[]>;
  openIssue(request: { title: string; body: string }): Promise<Issue>;
  editIssue(number: number, body: string): Promise<void>;
  /** Closes a pull request without merging it. Its branch stays. */
  close(number: number): Promise<void>;
  /** The checks on a commit, without SonarQube's own one. */
  checks(commit: string): Promise<CommitCheck[]>;
  merge(request: MergeRequest): Promise<void>;
}

export interface GitHubOptions {
  gh: RunProgram;
  /** The fork, as `owner/name`. */
  repo: string;
  /** How long to wait at GitHub's rate limit. */
  waitSeconds: number;
  clock?: Clock;
}

function pullRequestFrom(value: Json): PullRequest {
  const base = object(value["base"], "a pull request's base");
  const head = object(value["head"], "a pull request's head");
  const headRepo = optional(head["repo"], "a head repo", object);
  return {
    number: wholeNumber(value["number"], "a pull request's number"),
    url: text(value["html_url"], "a pull request's address"),
    isOpen: value["state"] === "open",
    isMerged: optional(value["merged_at"], "a merge time", text) !== null,
    isDraft: value["draft"] === true,
    mergeable: optional(value["mergeable"], "mergeable", flag),
    baseRepo: text(object(base["repo"], "a base repo")["full_name"], "a base repo's name"),
    baseBranch: text(base["ref"], "a base branch"),
    headRepo: headRepo === null ? null : text(headRepo["full_name"], "a head repo's name"),
    headBranch: text(head["ref"], "a head branch"),
    headCommit: text(head["sha"], "a head commit"),
    mergeCommit: optional(value["merge_commit_sha"], "a merge commit", text),
    body: typeof value["body"] === "string" ? value["body"] : "",
  };
}

function issueFrom(value: Json): Issue {
  const author = optional(value["user"], "an issue's author", object);
  return {
    number: wholeNumber(value["number"], "an issue's number"),
    author: author === null ? null : text(author["login"], "an issue's author"),
    isOpen: value["state"] === "open",
    body: typeof value["body"] === "string" ? value["body"] : "",
  };
}

function stateOfRun(status: unknown, conclusion: unknown): CommitCheck["state"] {
  if (status !== "completed") {
    return "running";
  }
  if (conclusion === "success" || conclusion === "neutral" || conclusion === "skipped") {
    return "passed";
  }
  // The others, such as cancelled or action_required, say nothing about the code.
  return conclusion === "failure" || conclusion === "timed_out" ? "failed" : "stuck";
}

function checkFromRun(run: Json): CommitCheck {
  const output = optional(run["output"], "a check's output", object) ?? {};
  const parts = [run["conclusion"], output["title"], output["summary"], run["details_url"]];
  return {
    name: text(run["name"], "a check's name"),
    state: stateOfRun(run["status"], run["conclusion"]),
    detail: parts.filter((part) => typeof part === "string" && part !== "").join("\n"),
  };
}

function checkFromStatus(status: Json): CommitCheck {
  const states: Record<string, CommitCheck["state"]> = { success: "passed", pending: "running", failure: "failed", error: "failed" };
  const state = states[text(status["state"], "a status")];
  if (state === undefined) {
    throw wrongShape("a status", "a known state");
  }
  const detail = [status["description"], status["target_url"]].filter((part) => typeof part === "string").join("\n");
  return { name: text(status["context"], "a status name"), state, detail };
}

function isSonar(run: Json): boolean {
  const app = optional(run["app"], "a check's app", object);
  return typeof app?.["slug"] === "string" && SONAR_APPS.has(app["slug"]);
}

export function createGitHub({ gh, repo, waitSeconds, clock = systemClock }: GitHubOptions): GitHub {
  const failureOf = (run: ProgramRun): Error => {
    if (run.startProblem !== undefined) {
      return new SetupError(`The GitHub CLI cannot be started (${run.startProblem}). Check "ghExecutable".`);
    }
    if (run.timedOut) {
      return new TemporaryProblem("GitHub did not answer in time.");
    }
    const reason = lastLines(run.stderr) || `gh exited with code ${run.exitCode}`;
    if (/rate limit/i.test(reason)) {
      return new TemporaryProblem(reason, new Date(clock.now().getTime() + waitSeconds * 1_000));
    }
    if (run.exitCode === 4 || SIGN_IN_TROUBLE.test(reason)) {
      return new SetupError(`The GitHub CLI is not signed in. Run "gh auth login". ${reason}`);
    }
    return NETWORK_TROUBLE.test(reason) ? new TemporaryProblem(reason) : new GitHubRefusal(reason);
  };
  const run = async (args: string[], input = ""): Promise<string> => {
    const result = await gh(args, { timeLimitMs: REQUEST_LIMIT_MS, input });
    if (result.exitCode !== 0) {
      throw failureOf(result);
    }
    return result.stdout;
  };
  const api = async (method: "GET" | "POST" | "PATCH", path: string, body?: Json): Promise<unknown> => {
    const args = ["api", "--hostname", "github.com", "--method", method, path];
    const answer = body === undefined ? await run(args) : await run([...args, "--input", "-"], JSON.stringify(body));
    try {
      return JSON.parse(answer);
    } catch {
      throw wrongShape(path, "JSON");
    }
  };
  const inRepo = (path: string): string => `repos/${repo}/${path}`;

  /** Every entry of a list that GitHub sends in pages, either alone or as the field `name`. */
  const pages = async (path: string, name?: string): Promise<Json[]> => {
    const entries: Json[] = [];
    for (let page = 1; ; page += 1) {
      const answer = await api("GET", inRepo(`${path}${path.includes("?") ? "&" : "?"}per_page=${PAGE_SIZE}&page=${page}`));
      const found = name === undefined ? list(answer, path) : list(object(answer, path)[name], name);
      entries.push(...found);
      if (found.length < PAGE_SIZE) {
        return entries;
      }
    }
  };

  return {
    login: async () => text(object(await api("GET", "user"), "the user")["login"], "the login"),
    async account() {
      const user = object(await api("GET", "user"), "the user");
      return { login: text(user["login"], "the login"), id: wholeNumber(user["id"], "the account's number"), name: optional(user["name"], "the account's name", text) };
    },
    async filesOf(branch) {
      const answer = object(await api("GET", inRepo(`git/trees/${encodeURIComponent(branch)}?recursive=1`)), "the files");
      return list(answer["tree"], "the list of files").filter(({ type }) => type === "blob").map((entry) => text(entry["path"], "a file's name"));
    },
    async facts() {
      const answer = object(await api("GET", `repos/${repo}`), "the repo");
      return {
        name: text(answer["full_name"], "the repo's name"),
        isArchived: flag(answer["archived"], "archived"),
        canPush: object(answer["permissions"], "permissions")["push"] === true,
        defaultBranch: text(answer["default_branch"], "the default branch"),
        isPrivate: answer["private"] === true,
      };
    },
    async languages() {
      const answer = object(await api("GET", inRepo("languages")), "the languages");
      return Object.fromEntries(Object.entries(answer).map(([name, bytes]) => [name, wholeNumber(bytes, "the size of a language")]));
    },
    async allowance() {
      const core = object(object(object(await api("GET", "rate_limit"), "the allowance")["resources"], "the resources")["core"], "the core allowance");
      return { remaining: wholeNumber(core["remaining"], "what remains"), resetAt: new Date(wholeNumber(core["reset"], "the reset time") * 1_000) };
    },
    async find(branch) {
      const head = encodeURIComponent(`${repo.split("/")[0]}:${branch}`);
      const found = list(await api("GET", inRepo(`pulls?state=all&head=${head}&per_page=${PAGE_SIZE}`)), "the pull requests");
      return found.map(pullRequestFrom).toSorted((one, other) => other.number - one.number);
    },
    read: async (number) => pullRequestFrom(object(await api("GET", inRepo(`pulls/${number}`)), "the pull request")),
    openPulls: async () => (await pages("pulls?state=open")).map(pullRequestFrom),
    async allPulls() {
      const pulls: PullRequest[] = [];
      try {
        for (let page = 1; ; page += 1) {
          const found = list(await api("GET", inRepo(`pulls?state=all&sort=created&direction=desc&per_page=${PAGE_SIZE}&page=${page}`)), "the pull requests");
          pulls.push(...found.map(pullRequestFrom));
          if (found.length < PAGE_SIZE) {
            return { pulls, problem: undefined };
          }
        }
      } catch (error) {
        return { pulls, problem: error as Error };
      }
    },
    changedFiles: async (number) => (await pages(`pulls/${number}/files`)).map(({ filename, patch }) => ({
      path: text(filename, "a changed file's name"), patch: optional(patch, "a changed file's patch", text),
    })),
    async open({ title, body, branch, base }) {
      return pullRequestFrom(object(await api("POST", inRepo("pulls"), { title, body, head: branch, base }), "the pull request"));
    },
    describe: async (number, body) => void (await api("PATCH", inRepo(`pulls/${number}`), { body })),
    comments: async (number) => (await pages(`issues/${number}/comments`)).map(({ body }) => (typeof body === "string" ? body : "")),
    comment: async (number, body) => void (await api("POST", inRepo(`issues/${number}/comments`), { body })),
    async issues(author, since) {
      const found = await pages(`issues?state=all&creator=${encodeURIComponent(author)}&since=${encodeURIComponent(since)}`);
      return found.filter((issue) => issue["pull_request"] === undefined).map(issueFrom);
    },
    openIssue: async ({ title, body }) => issueFrom(object(await api("POST", inRepo("issues"), { title, body }), "the issue")),
    editIssue: async (number, body) => void (await api("PATCH", inRepo(`issues/${number}`), { body })),
    close: async (number) => void (await api("PATCH", inRepo(`pulls/${number}`), { state: "closed" })),
    async checks(commit) {
      const runs = await pages(`commits/${commit}/check-runs`, "check_runs");
      const statuses = await pages(`commits/${commit}/status`, "statuses");
      return [...runs.filter((entry) => !isSonar(entry)).map(checkFromRun), ...statuses.map(checkFromStatus)];
    },
    async merge({ number, commit, authorEmail, subject, body }) {
      await run([
        "pr", "merge", String(number), "--repo", `github.com/${repo}`, "--squash", "--match-head-commit", commit,
        "--author-email", authorEmail, "--subject", subject, "--body-file", "-",
      ], body);
    },
  };
}
