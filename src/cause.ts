/*
 * Finds out why a job failed, and which solution of the fixed list fits. It asks nobody and reads only the job's saved state.
 * What npm or a model wrote is never copied into a solution: npm's words are read in one strict form, and the Skeptic's not at all.
 */
import { levelOf, parseVersion } from "./dependency-scout.ts";
import { isGroup, PERSON_DECIDES, type JobState } from "./job.ts";
import { isPackageName, LONGEST_TEST_SECONDS, type Approved, type RuleName } from "./solution.ts";

/** The other package of an update that npm refused, and what npm asks for. */
export interface NeededPackage {
  name: string;
  /** The installed version, as npm found it. */
  found: string;
  /** The oldest version that fits. A fitting one has the same first number. */
  least: string;
}

/** A solution, or for "together" what must still be looked up for one. */
export type Suggestion =
  | { kind: "together"; needed: NeededPackage }
  | { kind: "rule"; rule: RuleName; said?: NonNullable<Approved["said"]> }
  | { kind: "time"; seconds: number };

const OUTPUT = "The end of its output:";
const NPM_FAILED = ["npm could not make package-lock.json.", "The packages could not be installed."];
const REJECTED_BY_SKEPTIC = "The Skeptic, an AI model that reviews every change, rejected it.";
const ONLY_LATE = "the tests only ran out of time";
const NO_SECOND_CHANGE = "Nothing, because it was rejected: ";
const NOT_ALLOWED = /^this change is not allowed: |^the change is not allowed: /i;

/** A job whose work ended without a pull request, because the crew could not solve it. The packages of a group get jobs of their own. */
export const isUnsolved = ({ job, outcome, prNumber }: JobState): boolean => outcome === "parked" && prNumber === null && !isGroup(job);

/** "5", "5.1" and "5.1.2" as a whole version. */
function wholeVersion(text: string): string | undefined {
  const parts = text.split(".");
  const isFine = parts.length <= 3 && parts.every((part) => /^\d{1,9}$/.test(part));
  return isFine ? [...parts, "0", "0"].slice(0, 3).join(".") : undefined;
}

/** `typescript@">=5"`, with one lower end only. Any other range, such as one with two parts, is not read. */
function readNeeded(text: string): { name: string; least: string } | undefined {
  const at = text.indexOf('@"', 1);
  const [name, range] = [text.slice(0, Math.max(0, at)), text.slice(at + 2, -1)];
  const sign = [">=", "^"].find((one) => range.startsWith(one));
  const least = sign === undefined ? undefined : wholeVersion(range.slice(sign.length));
  // "^0.3" allows less than its first number says.
  const isFine = at !== -1 && text.endsWith('"') && isPackageName(name) && !(sign === "^" && least?.startsWith("0.") === true);
  return isFine && least !== undefined ? { name, least } : undefined;
}

/** The lines of npm's output without what npm puts before each. */
const linesOf = (output: string): string[] => output.split("\n").map((line) => {
  const text = line.trim();
  const start = ["npm error", "npm ERR!"].find((one) => text.startsWith(one));
  return start === undefined ? text : text.slice(start.length).trim();
});

/** Which other package npm asks for, if it says so exactly once and in the one form that is safe to read. */
export function readNeededPackage(reason: string, update: { name: string; to: string }): NeededPackage | undefined {
  const end = reason.indexOf(OUTPUT);
  const lines = end === -1 ? [] : linesOf(reason.slice(end + OUTPUT.length));
  const found = lines.filter((line) => line.startsWith("Found: "));
  const starts = lines.flatMap((line, index) => (line === "Could not resolve dependency:" ? [index] : []));
  if (!lines.some((line) => line.split(" ").includes("ERESOLVE")) || found.length !== 1 || starts.length !== 1) {
    return undefined;
  }
  const [kind = "", wanted = "", from = "", by = "", ...rest] = (lines[starts[0]! + 1] ?? "").split(" ");
  const isPeer = (kind === "peer" || kind === "peerOptional") && from === "from" && rest.length === 0 && by === `${update.name}@${update.to}`;
  const needed = readNeeded(wanted);
  const place = found[0]!.slice("Found: ".length);
  const [name, version] = [place.slice(0, place.lastIndexOf("@")), place.slice(place.lastIndexOf("@") + 1)];
  const isOther = needed !== undefined && needed.name === name && name !== update.name;
  return isPeer && isOther && parseVersion(version)?.prerelease === false && levelOf(version, needed.least) !== undefined
    ? { name, found: version, least: needed.least }
    : undefined;
}

/** How the change policy says each kind of refusal. A file name may come before it, so the end or a fixed middle counts. */
const REFUSALS: [fits: (reason: string) => boolean, rule: RuleName][] = [
  [(reason) => reason.startsWith("a forbidden file was changed: ") || reason === "a SonarQube or quality gate setting was changed", "only this work"],
  [(reason) => reason.endsWith(", which hides a problem instead of solving it"), "solve it"],
  [(reason) => reason.includes(" disables tests with skip, only, todo or similar: ") || reason.includes(" has fewer tests than before: "), "tests stay strict"],
  [(reason) => reason.startsWith("the test file ") && reason.endsWith(" was deleted"), "tests stay strict"],
  [(reason) => reason.startsWith("package.json changes more than the version of ") || reason.startsWith("package.json asks for "), "only these versions"],
  [(reason) => reason.includes(" was added to or removed from ") || reason.includes(" was changed, but only a package job may ")
    || reason.includes(" was changed, but this job may only change "), "only these versions"],
];

/** Only what code found about the refused change chooses the sentence. The Skeptic's own words are passed on as data. */
function ruleAfterReview({ reviews = [] }: JobState, reason: string): Suggestion {
  const review = reviews.findLast((one) => one.verdict === "reject" && reason.includes(JSON.stringify(one.reason)));
  const facts = review?.facts ?? [];
  const has = (start: string, part = ""): boolean => facts.some((fact) => fact.startsWith(start) && fact.includes(part));
  const forTests: RuleName = has("the test file ", " has fewer assertions than before: ") || has("the test file ", " was changed, but the job is not about it")
    ? "tests stay strict"
    : "follow the review";
  return {
    kind: "rule", rule: has("the test, compiler or lint configuration ") ? "checks stay on" : forTests,
    ...(review === undefined ? {} : { said: { reason: review.reason, advice: review.advice } }),
  };
}

function suggestFor(reason: string, state: JobState, testSeconds: number): Suggestion | undefined {
  const { package: change } = state.job;
  if (reason.startsWith(ONLY_LATE)) {
    return testSeconds < LONGEST_TEST_SECONDS ? { kind: "time", seconds: Math.min(testSeconds * 2, LONGEST_TEST_SECONDS) } : undefined;
  }
  // npm alone makes the change of a lockfile job, so there is nobody who could follow a rule. The fixed list has nothing for other tools.
  if (change?.kind === "lockfile" || (change?.kind === "update" && change.place !== undefined && NPM_FAILED.some((start) => reason.startsWith(start)))) {
    return undefined;
  }
  if (reason.startsWith(REJECTED_BY_SKEPTIC)) {
    return ruleAfterReview(state, reason);
  }
  if (NPM_FAILED.some((start) => reason.startsWith(start))) {
    const needed = change?.kind === "update" ? readNeededPackage(reason, change) : undefined;
    return needed === undefined ? undefined : { kind: "together", needed };
  }
  const refusal = reason.replace(NOT_ALLOWED, "").split("\n")[0]!;
  const rule = REFUSALS.find(([fits]) => fits(refusal))?.[1];
  return rule === undefined ? undefined : { kind: "rule", rule };
}

/** The reasons that can be the cause, the last one first. The first failure counts if nothing new was tried after it. */
function reasonsOf({ parkReason, firstFailure }: JobState): string[] {
  const isDecision = parkReason?.startsWith(PERSON_DECIDES) === true;
  const counts = isDecision || firstFailure?.secondTry?.startsWith(NO_SECOND_CHANGE) === true;
  return [...(parkReason === null || isDecision ? [] : [parkReason]), ...(counts && firstFailure ? [firstFailure.reason] : [])];
}

/** The reason that a solution is for, else the last one, and the solution of the fixed list that fits it. */
export function findCause(state: JobState, testSeconds: number): { reason: string | null; suggestion: Suggestion | undefined } {
  for (const reason of reasonsOf(state)) {
    const suggestion = suggestFor(reason, state, testSeconds);
    if (suggestion !== undefined) {
      return { reason, suggestion };
    }
  }
  return { reason: state.parkReason, suggestion: undefined };
}
