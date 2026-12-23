/*
 * Stands in for the GitHub CLI, so no test reaches GitHub:
 *   node fake-gh.ts <folder> <gh's own arguments>
 * github.json in the folder is what GitHub knows. Branches and merges are real, in the bare repo. Every call is
 * recorded in gh.jsonl before it does anything.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { text } from "node:stream/consumers";
import { GIT } from "../find-git.ts";

export interface FakePull {
  number: number;
  state: "open" | "closed";
  merged_at: string | null;
  merge_commit_sha: string | null;
  mergeable: boolean | null;
  draft: boolean;
  html_url: string;
  title: string;
  body: string;
  base: { ref: string; repo: { full_name: string } };
  head: { ref: string; sha: string; repo: { full_name: string } | null };
}

export interface FakeGitHub {
  origin: string;
  login: string;
  repo: { full_name: string; archived: boolean; default_branch: string; permissions: { push: boolean } };
  /** Its languages and their bytes; TypeScript alone by default. */
  languages?: Record<string, number>;
  pulls: FakePull[];
  /** The other checks at each reading; the last entry stays. */
  checkRuns: Record<string, unknown>[][];
  statuses: Record<string, unknown>[];
  /** Each is used once, by the first call whose arguments contain `on`. */
  failures: { on: string; stderr: string; exitCode?: number; afterwards?: boolean }[];
  /** Changes to every new pull request. */
  newPull: Partial<FakePull>;
  /** Someone pushes to the branch just before the merge. */
  moveHeadOnMerge?: boolean;
  /** The texts of the comments, by the number of the pull request. */
  comments?: Record<string, string[]>;
  /** The changed files, by the number of the pull request. */
  files?: Record<string, { filename: string; patch?: string }[]>;
  /** The repo's issues, apart from pull requests. */
  issues?: { number: number; state: string; user: { login: string }; title: string; body: string }[];
  /** Works out with real git whether an open pull request conflicts, instead of using its `mergeable`. */
  realConflicts?: boolean;
  /** Never end, once, at this moment. */
  hang?: "before open" | "after open" | "after merge" | "before comment" | "after comment" | "after close" | undefined;
}

export interface RecordedCall {
  args: string[];
  env: Record<string, string>;
  stdin: string;
}

const [folder = "", ...args] = process.argv.slice(2);
const file = path.join(folder, "github.json");
const state = JSON.parse(readFileSync(file, "utf8")) as FakeGitHub;
const save = (): void => writeFileSync(file, JSON.stringify(state));

function git(...command: string[]): string {
  const identity = ["-c", "user.name=GitHub", "-c", "user.email=noreply@github.com"];
  return execFileSync(GIT, [...identity, ...command], { cwd: state.origin, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function fail(stderr: string, exitCode = 1): never {
  process.stderr.write(`${stderr}\n`);
  process.exit(exitCode);
}

function headOf(branch: string): string | undefined {
  try {
    return git("rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);
  } catch {
    return undefined;
  }
}

function isMergeable({ base, head }: FakePull): boolean {
  try {
    git("merge-tree", "--write-tree", `refs/heads/${base.ref}`, `refs/heads/${head.ref}`);
    return true;
  } catch {
    return false;
  }
}

function withHead(pull: FakePull): FakePull {
  const sha = pull.state === "open" ? headOf(pull.head.ref) : undefined;
  const mergeable = state.realConflicts && sha !== undefined ? isMergeable(pull) : pull.mergeable;
  return { ...pull, mergeable, head: { ...pull.head, sha: sha ?? pull.head.sha } };
}

async function hangAt(moment: FakeGitHub["hang"]): Promise<void> {
  if (state.hang === moment) {
    delete state.hang;
    save();
    writeFileSync(path.join(folder, "hanging.txt"), String(moment));
    await new Promise((resolve) => setTimeout(resolve, 600_000));
  }
}

async function open(request: { title: string; body: string; head: string; base: string }): Promise<FakePull> {
  await hangAt("before open");
  if (state.pulls.some((pull) => pull.state === "open" && pull.head.ref === request.head)) {
    fail("gh: Validation Failed (HTTP 422)\nA pull request already exists");
  }
  const { full_name } = state.repo;
  const number = state.pulls.length + 1;
  const pull: FakePull = {
    number, state: "open", merged_at: null, merge_commit_sha: null, mergeable: true, draft: false,
    html_url: `https://github.com/${full_name}/pull/${number}`, title: request.title, body: request.body,
    base: { ref: request.base, repo: { full_name } },
    head: { ref: request.head, sha: headOf(request.head) ?? fail("gh: Validation Failed (HTTP 422)\nno such head"), repo: { full_name } },
    ...state.newPull,
  };
  state.pulls.push(pull);
  save();
  await hangAt("after open");
  return pull;
}

async function merge(number: number, message: string): Promise<void> {
  const pull = state.pulls.find((entry) => entry.number === number)!;
  const branch = `refs/heads/${pull.head.ref}`;
  if (state.moveHeadOnMerge) {
    git("update-ref", branch, git("commit-tree", `${branch}^{tree}`, "-p", branch, "-m", "Someone else"));
  }
  const head = headOf(pull.head.ref)!;
  if (args[args.indexOf("--match-head-commit") + 1] !== head) {
    fail("GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)");
  }
  const base = `refs/heads/${pull.base.ref}`;
  const tree = git("merge-tree", "--write-tree", base, head);
  const subject = args[args.indexOf("--subject") + 1]!;
  const commit = git("commit-tree", tree, "-p", base, "-m", subject, "-m", message);
  git("update-ref", base, commit);
  Object.assign(pull, { state: "closed", merged_at: "2026-12-21T18:00:00Z", merge_commit_sha: commit, head: { ...pull.head, sha: head } });
  save();
  await hangAt("after merge");
}

async function answer(method: string, address: string, stdin: string): Promise<unknown> {
  const [route = "", query = ""] = address.split("?");
  const inRepo = `repos/${state.repo.full_name}`;
  if (route === "user") {
    return { login: state.login };
  }
  if (route === inRepo) {
    return state.repo;
  }
  if (route === `${inRepo}/languages`) {
    return state.languages ?? { TypeScript: 1_000 };
  }
  if (route === `${inRepo}/pulls`) {
    if (method === "POST") {
      return open(JSON.parse(stdin) as Parameters<typeof open>[0]);
    }
    const wanted = new URLSearchParams(query);
    const branch = wanted.get("head")?.split(":")[1];
    if (branch === undefined && wanted.get("state") === "all") {
      const [size, page] = [Number(wanted.get("per_page")), Number(wanted.get("page"))];
      // As GitHub does, the list never says whether there is a conflict.
      return state.pulls.toSorted((one, other) => other.number - one.number).slice(size * (page - 1), size * page).map((pull) => ({ ...withHead(pull), mergeable: undefined }));
    }
    return state.pulls.filter((pull) => (branch === undefined ? pull.state === "open" : pull.head.ref === branch)).map(withHead);
  }
  if (route.startsWith(`${inRepo}/pulls/`) && route.endsWith("/files")) {
    return state.files?.[route.split("/").at(-2)!] ?? [];
  }
  if (route.startsWith(`${inRepo}/pulls/`)) {
    const pull = state.pulls.find(({ number }) => number === Number(route.split("/").at(-1))) ?? fail("gh: Not Found (HTTP 404)");
    if (method === "PATCH") {
      const { head } = withHead(pull);
      Object.assign(pull, { head }, JSON.parse(stdin));
      save();
      await (pull.state === "closed" ? hangAt("after close") : undefined);
    }
    return withHead(pull);
  }
  if (route === `${inRepo}/issues`) {
    const issues = state.issues ?? [];
    if (method === "GET") {
      return issues;
    }
    const issue = { number: 100 + issues.length, state: "open", user: { login: state.login }, ...(JSON.parse(stdin) as { title: string; body: string }) };
    state.issues = [...issues, issue];
    save();
    return issue;
  }
  if (route.startsWith(`${inRepo}/issues/`) && route.endsWith("/comments")) {
    const number = route.split("/").at(-2)!;
    const texts = state.comments?.[number] ?? [];
    if (method === "GET") {
      const [size, page] = ["per_page", "page"].map((name) => Number(new URLSearchParams(query).get(name))) as [number, number];
      return texts.slice(size * (page - 1), size * page).map((body) => ({ body }));
    }
    await hangAt("before comment");
    const { body } = JSON.parse(stdin) as { body: string };
    state.comments = { ...state.comments, [number]: [...texts, body] };
    save();
    await hangAt("after comment");
    return { body };
  }
  if (route.endsWith("/check-runs")) {
    const runs = state.checkRuns.length > 1 ? state.checkRuns.shift()! : state.checkRuns[0] ?? [];
    save();
    return { total_count: runs.length, check_runs: runs };
  }
  return route.endsWith("/status") ? { state: "pending", statuses: state.statuses } : fail("gh: Not Found (HTTP 404)");
}

const stdin = await text(process.stdin);
const call: RecordedCall = { args, env: process.env as Record<string, string>, stdin };
appendFileSync(path.join(folder, "gh.jsonl"), `${JSON.stringify(call)}\n`);

const planned = state.failures.findIndex(({ on }) => args.join(" ").includes(on));
const failure = planned === -1 ? undefined : state.failures.splice(planned, 1)[0];
save();
if (failure !== undefined && !failure.afterwards) {
  fail(failure.stderr, failure.exitCode);
}
if (args[0] === "api") {
  const result = await answer(args[args.indexOf("--method") + 1]!, args[5]!, stdin);
  if (failure === undefined) {
    process.stdout.write(JSON.stringify(result));
  }
} else if (args[0] === "pr" && args[1] === "merge") {
  await merge(Number(args[2]), stdin);
} else {
  fail(`unknown command ${args.join(" ")}`);
}
if (failure !== undefined) {
  fail(failure.stderr, failure.exitCode);
}
