import { systemClock, type Clock } from "./clock.ts";
import { SetupError } from "./setup-error.ts";

const SONAR_URL = "https://sonarcloud.io";
const REQUEST_LIMIT_MS = 30_000;
const TRIES = 5;
const FIRST_WAIT_MS = 2_000;
const LONGEST_WAIT_MS = 60_000;
const PAGE_SIZE = 500;
/** SonarQube refuses to list more issues than this. */
const MOST_ISSUES = 10_000;

export interface SonarIssue {
  key: string;
  rule: string;
  type: string;
  message: string;
  /** Null for an issue about the project as a whole. */
  file: string | null;
  /** Null for an issue about the file as a whole. */
  line: number | null;
}

export interface GateCondition {
  metric: string;
  failed: boolean;
  actual: string;
  threshold: string;
}

export interface Gate {
  status: "OK" | "ERROR" | "NONE";
  conditions: GateCondition[];
}

export interface PullRequestAnalysis {
  number: string;
  /** Null until SonarQube names the commit it analysed. */
  commit: string | null;
  date: string | null;
}

/** Reads from SonarQube Cloud. It has no way to change anything there. */
export interface SonarClient {
  /** The open issues of the main branch, or the new open issues of a pull request. */
  openIssues(pullRequest?: number): Promise<SonarIssue[]>;
  pullRequests(): Promise<PullRequestAnalysis[]>;
  /** The latest analysis of the main branch, or undefined if there is none. */
  latestAnalysis(): Promise<{ key: string; commit: string | null } | undefined>;
  gate(pullRequest: number): Promise<Gate>;
}

export interface SonarOptions {
  projectKey: string;
  token?: string | undefined;
  clock?: Clock;
}

type Json = Record<string, unknown>;

function wrongShape(where: string, expected: string): Error {
  return new Error(`SonarQube sent an unexpected answer: ${where} is not ${expected}.`);
}

function object(value: unknown, where: string): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw wrongShape(where, "an object");
  }
  return value as Json;
}

function list(value: unknown, where: string): Json[] {
  if (!Array.isArray(value)) {
    throw wrongShape(where, "a list");
  }
  return value.map((item) => object(item, where));
}

function text(value: unknown, where: string): string {
  if (typeof value !== "string" || value === "") {
    throw wrongShape(where, "a text");
  }
  return value;
}

function wholeNumber(value: unknown, where: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw wrongShape(where, "a whole number");
  }
  return value as number;
}

const optional = <T>(value: unknown, where: string, check: (value: unknown, where: string) => T): T | null =>
  value === undefined || value === null ? null : check(value, where);

/** The optional token. Its value is never part of a message. */
export function readSonarToken(): string | undefined {
  const token = process.env["SONAR_TOKEN"]?.trim();
  if (token === undefined || token === "") {
    return undefined;
  }
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new SetupError("SONAR_TOKEN holds characters that no SonarQube token has.");
  }
  return token;
}

/** Only the error's code is kept, because its text could repeat a header. */
function networkProblem(error: unknown): string {
  const { name, cause } = error as Error & { cause?: { code?: unknown } };
  return name === "TimeoutError" ? "no answer in time" : `network error ${String(cause?.code ?? name)}`;
}

/** The answer, or why it is worth asking again. */
type Reply = { body: string } | { trouble: string; waitMs?: number };

function explainRefusal(status: number, path: string, hasToken: boolean): Error {
  if (status === 401) {
    return new SetupError("SonarQube refused the sign-in (401). Check SONAR_TOKEN.");
  }
  if (status === 403) {
    return new SetupError(`SonarQube does not allow this (403): ${path}. ${
      hasToken ? "SONAR_TOKEN has no access to the project." : "A private project needs SONAR_TOKEN."
    }`);
  }
  if (status === 404) {
    return new SetupError('SonarQube cannot find the project (404). Check "sonarProjectKey".');
  }
  return new Error(`SonarQube answered ${path} with status ${status}.`);
}

function retryAfterMs(response: Response): { waitMs?: number } {
  const seconds = Number(response.headers.get("retry-after") ?? Number.NaN);
  return seconds > 0 ? { waitMs: Math.min(seconds * 1_000, LONGEST_WAIT_MS) } : {};
}

function createReader({ token, clock = systemClock }: SonarOptions) {
  const headers = { accept: "application/json", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) };

  const ask = async (path: string, query: URLSearchParams): Promise<Reply> => {
    let response: Response;
    let body: string;
    try {
      // A redirect is not followed, so the token cannot travel to another site.
      const signal = AbortSignal.timeout(REQUEST_LIMIT_MS);
      response = await fetch(`${SONAR_URL}/${path}?${query}`, { method: "GET", headers, redirect: "manual", signal });
      body = await response.text();
    } catch (error) {
      return { trouble: networkProblem(error) };
    }
    if (response.status === 429 || response.status >= 500) {
      return { trouble: `status ${response.status}`, ...retryAfterMs(response) };
    }
    if (response.status !== 200) {
      throw explainRefusal(response.status, path, token !== undefined);
    }
    return { body };
  };

  return async (path: string, parameters: Record<string, string>): Promise<Json> => {
    const query = new URLSearchParams(parameters);
    for (let attempt = 1; ; attempt += 1) {
      const reply = await ask(path, query);
      if ("body" in reply) {
        let value: unknown;
        try {
          value = JSON.parse(reply.body);
        } catch {
          throw wrongShape(path, "JSON");
        }
        return object(value, path);
      }
      if (attempt >= TRIES) {
        throw new Error(`SonarQube did not answer ${path} after ${TRIES} tries: ${reply.trouble}.`);
      }
      await clock.sleep(reply.waitMs ?? FIRST_WAIT_MS * 2 ** (attempt - 1));
    }
  };
}

function gateStatus(value: unknown): Gate["status"] {
  if (value !== "OK" && value !== "ERROR" && value !== "NONE") {
    throw wrongShape("the gate status", "OK, ERROR or NONE");
  }
  return value;
}

export function createSonarClient(options: SonarOptions): SonarClient {
  const { projectKey } = options;
  const read = createReader(options);

  const issueFrom = (issue: Json): SonarIssue => {
    const component = text(issue["component"], "an issue's component");
    const prefix = `${projectKey}:`;
    return {
      key: text(issue["key"], "an issue's key"),
      rule: text(issue["rule"], "an issue's rule"),
      type: text(issue["type"], "an issue's type"),
      message: text(issue["message"], "an issue's message"),
      file: component.startsWith(prefix) ? component.slice(prefix.length) : null,
      line: optional(issue["line"], "an issue's line", wholeNumber),
    };
  };

  return {
    async openIssues(pullRequest) {
      const issues = new Map<string, SonarIssue>();
      for (let page = 1; ; page += 1) {
        const answer = await read("api/issues/search", {
          componentKeys: projectKey,
          resolved: "false",
          ps: String(PAGE_SIZE),
          p: String(page),
          ...(pullRequest === undefined ? {} : { pullRequest: String(pullRequest) }),
        });
        const total = wholeNumber(object(answer["paging"], "paging")["total"], "the number of issues");
        if (total > MOST_ISSUES) {
          throw new Error(`The project has ${total} open issues, but SonarQube lists no more than ${MOST_ISSUES}.`);
        }
        const found = list(answer["issues"], "issues").map(issueFrom);
        for (const issue of found) {
          issues.set(issue.key, issue);
        }
        if (issues.size >= total) {
          return [...issues.values()];
        }
        if (found.length === 0 || page * PAGE_SIZE >= total) {
          throw new Error("The list of issues changed while it was read. Run this again.");
        }
      }
    },
    async pullRequests() {
      const answer = await read("api/project_pull_requests/list", { project: projectKey });
      return list(answer["pullRequests"], "pullRequests").map((entry) => ({
        number: text(entry["key"], "a pull request's key"),
        commit: optional(optional(entry["commit"], "a pull request's commit", object)?.["sha"], "a commit id", text),
        date: optional(entry["analysisDate"], "an analysis date", text),
      }));
    },
    async latestAnalysis() {
      const answer = await read("api/project_analyses/search", { project: projectKey, ps: "1" });
      const [latest] = list(answer["analyses"], "analyses");
      return latest === undefined ? undefined : {
        key: text(latest["key"], "an analysis key"),
        commit: optional(latest["revision"], "an analysed commit", text),
      };
    },
    async gate(pullRequest) {
      const answer = await read("api/qualitygates/project_status", { projectKey, pullRequest: String(pullRequest) });
      const project = object(answer["projectStatus"], "projectStatus");
      return {
        status: gateStatus(project["status"]),
        conditions: list(project["conditions"], "the gate conditions").map((condition) => ({
          metric: text(condition["metricKey"], "a condition's metric"),
          failed: condition["status"] === "ERROR",
          actual: optional(condition["actualValue"], "a condition's value", text) ?? "unknown",
          threshold: optional(condition["errorThreshold"], "a condition's threshold", text) ?? "unknown",
        })),
      };
    },
  };
}
