import { systemClock, type Clock } from "./clock.ts";
import type { FoundIssue, NewIssues } from "./job.ts";
import type { Verdict } from "./ports.ts";
import type { Gate, SonarClient, SonarIssue } from "./sonar.ts";
import { shorten } from "./text.ts";

const POLL_MS = 30_000;
/** The reason becomes part of Tirion's task, so it must not grow without limit. */
const MOST_ISSUES_IN_REASON = 50;
const MOST_NEW_ISSUES = 20;
const LONGEST_MESSAGE = 300;

export interface GateCheckOptions {
  sonar: SonarClient;
  timeLimitSeconds: number;
  clock?: Clock;
}

/** A passed gate can still come with new issues. They do not reject the change. */
export type GateResult = { passed: true; newIssues: NewIssues } | Extract<Verdict, { passed: false }>;

export type WaitForGate = (pullRequest: number, commit: string) => Promise<GateResult>;

function newIssuesFrom(issues: readonly SonarIssue[]): NewIssues {
  const first = issues.slice(0, MOST_NEW_ISSUES);
  return {
    total: issues.length,
    issues: first.map(({ rule, file, line, message }) => ({ rule, file, line, message: shorten(message, LONGEST_MESSAGE) })),
  };
}

export function describeIssue({ rule, file, line, message }: FoundIssue): string {
  const place = line === null ? "" : `, line ${line}`;
  return `- ${rule} in ${file ?? "the project"}${place}: ${message}`;
}

function failureReason({ conditions }: Gate, issues: readonly SonarIssue[]): string {
  const failing = conditions.filter(({ failed }) => failed);
  const left = issues.length - MOST_ISSUES_IN_REASON;
  return [
    "The SonarQube quality gate failed.",
    "Failing conditions:",
    ...failing.map(({ metric, actual, threshold }) => `- ${metric}: is ${actual}, the limit is ${threshold}`),
    `New open issues in this pull request: ${issues.length}`,
    ...issues.slice(0, MOST_ISSUES_IN_REASON).map(describeIssue),
    ...(left > 0 ? [`- and ${left} more`] : []),
  ].join("\n");
}

/**
 * Waits for the gate of a pull request on exactly this commit. It only reads, and a result for any other commit
 * is never used, so it can be repeated at any time.
 */
export function createGateCheck({ sonar, timeLimitSeconds, clock = systemClock }: GateCheckOptions): WaitForGate {
  const analysisOf = async (pullRequest: number) =>
    (await sonar.pullRequests()).find(({ number }) => number === String(pullRequest));

  /** Undefined means that there is no result for this commit yet. */
  const readOnce = async (pullRequest: number, commit: string): Promise<GateResult | undefined> => {
    const before = await analysisOf(pullRequest);
    if (before?.commit !== commit) {
      return undefined;
    }
    const gate = await sonar.gate(pullRequest);
    if (gate.status === "NONE") {
      return undefined;
    }
    const issues = await sonar.openIssues(pullRequest);
    // A scan that finished in between may have changed the gate or the issues, so what was read may not belong together.
    const after = await analysisOf(pullRequest);
    if (after?.commit !== commit || after.date !== before.date) {
      return undefined;
    }
    return gate.status === "OK"
      ? { passed: true, newIssues: newIssuesFrom(issues) }
      : { passed: false, reason: failureReason(gate, issues) };
  };

  return async (pullRequest, commit) => {
    if (!/^[0-9a-f]{40}$/.test(commit)) {
      throw new Error(`The gate check needs a full commit id, not ${JSON.stringify(commit)}.`);
    }
    const deadline = clock.now().getTime() + timeLimitSeconds * 1_000;
    for (;;) {
      const verdict = await readOnce(pullRequest, commit);
      if (verdict !== undefined) {
        return verdict;
      }
      const left = deadline - clock.now().getTime();
      if (left <= 0) {
        return {
          passed: false,
          // Tirion cannot make SonarQube answer.
          isFinal: true,
          reason: `The SonarQube quality gate gave no result for commit ${commit} within ${timeLimitSeconds} seconds.`,
        };
      }
      await clock.sleep(Math.min(POLL_MS, left));
    }
  };
}
