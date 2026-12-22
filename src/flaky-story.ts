import type { CommandCount } from "./flaky-check.ts";
import type { LoggedEntry } from "./step-log.ts";

/** What the flaky test checks of one shift showed. */
export interface FlakyFacts {
  /** The checks of this shift that gave a result. */
  checks: number;
  /** The base commits that they ran on. */
  commits: number;
  /** Commands that ever failed on one of those commits, with the counts of every shift. */
  failing: CommandCount[];
  /** Why no check gave a result, or null if one did. */
  whyNone: string | null;
  /** Checks that gave no result, for example because the container was restarted. */
  lost: number;
}

function whyNone(own: readonly LoggedEntry[], isFinished: boolean): string {
  if (own.length === 0) {
    return "the log of this shift says nothing about such checks, so it ran without them";
  }
  const lost = own.findLast(({ event }) => event === "failed");
  if (lost !== undefined) {
    return lost.detail ?? "a check gave no result";
  }
  if (own.some(({ event }) => event === "started")) {
    return "a check was started, but the shift stopped before it ended";
  }
  const reasons = [...new Set(own.map(({ data }) => data?.["why"]).filter((why) => typeof why === "string"))];
  if (reasons.length > 0) {
    return reasons.join("; also, ");
  }
  return isFinished ? "the shift had other work until its end" : "the shift stopped before it had nothing else to do";
}

export function flakyFactsIn(entries: readonly LoggedEntry[], counts: readonly CommandCount[], isFinished: boolean): FlakyFacts {
  const own = entries.filter(({ step }) => step === "flaky-tests");
  const checked = own.map(({ data }) => data?.["commit"]).filter((commit) => typeof commit === "string");
  const commits = new Set(checked);
  return {
    checks: checked.length,
    commits: commits.size,
    failing: counts.filter(({ commit, failed }) => failed > 0 && commits.has(commit)),
    whyNone: checked.length === 0 ? whyNone(own, isFinished) : null,
    lost: own.filter(({ event }) => event === "failed").length,
  };
}
