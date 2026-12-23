/*
 * The plain sentences of the report, each written once for the pages, `report.md` and the GitHub issue. They may hold
 * someone else's words and are not escaped here: whoever writes them out must do that. Causes are in simple words, except
 * in `describeSplit`, `describeRebuild`, `describeFlaky` and `describeFailing`, which only `report.md` uses.
 */
import type { CommandCount } from "./flaky-check.ts";
import type { FlakyFacts } from "./flaky-story.ts";
import { isGroup, SEVERITIES, updatesOf, type Job, type PackageChange, type PackageUpdate } from "./job.ts";
import { tellLimitPause } from "./limit-pause.ts";
import { localTime } from "./local-time.ts";
import { describeGone, duration, jobOf, LONGEST_GAP_MS, type Span, type StoryKind, type StoryStep } from "./log-story.ts";
import type { ChangeFacts, Check, PullGroup } from "./pull-facts.ts";
import { isReady, needsDecision, type FinishedJob, type OpenPull, type ReportFacts } from "./report-facts.ts";
import { tellRestart } from "./restart.ts";
import { describeOpinion, nameJob, namesIn, shownName, simplify, simplifyAll, type Place } from "./simple-words.ts";
import { count, oneLine, plainLine } from "./text.ts";
import { GROUP_GIVEN_UP, NO_TRY_USED, simpleMeaningOf, whyParked } from "./went-wrong.ts";

const MOST_STEPS = 5;
/** With more pull requests than this, a step tells how many there are instead of naming each. */
const MOST_NAMED = 3;
const LONGEST_REASON = 220;
const LONGEST_NAME = 120;
const MOST_OUTPUT_LINES = 15;

export const GROUPS: { group: PullGroup; name: string; meaning: string }[] = [
  { group: "ready", name: "Ready to merge", meaning: "Every check passed on exactly the version of the change that the pull request holds." },
  { group: "look", name: "Look first", meaning: "Nothing is known to be broken, but a person should decide." },
  { group: "not yet", name: "Do not merge yet", meaning: "A check failed, the AI reviewer refused it, or the project has changed in the same place since." },
  { group: "close", name: "Can be closed", meaning: "Its work is done, or another pull request does it." },
];

export const pullsIn = ({ open }: Pick<ReportFacts, "open">, group: PullGroup): OpenPull[] => open.filter((pull) => pull.group === group);

const said = (text: string, longest = LONGEST_REASON): string => oneLine(text, longest);

/** "a, b and c". */
function joinAnd(parts: readonly string[]): string {
  return parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)!}`;
}

const named = (pulls: readonly OpenPull[]): string =>
  `pull request${pulls.length === 1 ? "" : "s"} ${joinAnd(pulls.map(({ number }) => String(number)))}`;

const isFew = (pulls: readonly OpenPull[]): boolean => pulls.length <= MOST_NAMED;

export type Status = "finished" | "stopped" | "stopped by a person" | "given up" | "running" | "cut off";

/** The files cannot prove that a shift still runs. A running one writes a heartbeat, so a long silence speaks against it. */
export function statusOf({ record, stoppedBecause, guard, seenAt, lastSign }: Pick<ReportFacts, "record" | "stoppedBecause" | "guard" | "seenAt" | "lastSign">): Status {
  if (record.finished) {
    return "finished";
  }
  if (guard?.is === "stopped") {
    return "stopped by a person";
  }
  if (stoppedBecause !== undefined) {
    return "stopped";
  }
  if (guard?.is === "gave up" || guard?.is === "damaged") {
    return "given up";
  }
  return Date.parse(seenAt) - Date.parse(lastSign) > LONGEST_GAP_MS ? "cut off" : "running";
}

function statusSentence(facts: ReportFacts): string {
  const time = localTime(facts.lastSign);
  const texts: Record<Status, string> = {
    finished: "",
    stopped: `The shift stopped early at ${time}, because of a problem. ${simplify(facts.stoppedBecause, "shift")} `,
    "stopped by a person": `A person stopped the shift at ${localTime(facts.guard?.time ?? "")}. `,
    "given up": `The shift stopped before its end, and it does not start again by itself; its last sign of life is from ${time}. `,
    running: `The shift was still running when this was written; its latest sign of life is from ${time}. `,
    "cut off": `The shift was probably cut off, because its last sign of life is from ${time}. `,
  };
  return texts[statusOf(facts)];
}

function mergedPart({ merged, decided }: ReportFacts): string[] {
  const byPerson = decided.filter(({ how }) => how === "merged").length;
  const parts = [
    ...(merged.length === 0 ? [] : [`the crew merged ${merged.length}`]),
    ...(byPerson === 0 ? [] : [`a person already merged ${byPerson}`]),
  ];
  return parts.length === 0 ? ["nothing was merged"] : parts;
}

/** What waits for a person's answer in the approve command. */
export interface Questions {
  /** The jobs that have a suggested solution. */
  solutions: ReadonlySet<string>;
  /** How many undone changes could be made again. */
  undone: number;
}

export const NO_QUESTIONS: Questions = { solutions: new Set(), undone: 0 };

function questionParts({ solutions, undone }: Questions): string[] {
  const wait = (number: number): string => (number === 1 ? "waits" : "wait");
  return [
    ...(solutions.size === 0 ? [] : [`${count(solutions.size, "suggested solution")} ${wait(solutions.size)} for your answer`]),
    ...(undone === 0 ? [] : [`${count(undone, "undone change")} ${wait(undone)} for your answer`]),
  ];
}

/** The whole answer in one sentence. A shift that did not end by itself says so first. */
export function headline(facts: ReportFacts, questions = NO_QUESTIONS): string {
  const verbs: [PullGroup, string, string][] = [
    ["ready", "is ready to merge", "are ready to merge"],
    ["look", "needs a closer look", "need a closer look"],
    ["not yet", "should not be merged yet", "should not be merged yet"],
    ["close", "can be closed", "can be closed"],
  ];
  const found = verbs.map(([group, one, many]) => ({ number: pullsIn(facts, group).length, one, many })).filter(({ number }) => number > 0);
  const parts = found.map(({ number, one, many }, index) => `${index === 0 ? count(number, "change") : number} ${number === 1 ? one : many}`);
  const open = facts.parked.filter(needsDecision).length;
  const decisions = open === 0 ? [] : [`${count(open, "job")} without a pull request ${open === 1 ? "needs" : "need"} your decision`];
  return `${statusSentence(facts)}${joinAnd([...(parts.length === 0 ? ["No pull request waits for you"] : parts), ...decisions, ...questionParts(questions), ...mergedPart(facts)])}.`;
}

const GO_ON = "Start a shift again when it suits you. It goes on with the unfinished job first.";

/** A shift of the approve command goes on with that command, and any other one with a new shift. */
function statusStep(facts: ReportFacts): string[] {
  if (facts.record.only !== undefined && statusOf(facts) !== "finished" && statusOf(facts) !== "running") {
    return ["Run the approve command again when it suits you. It goes on with the unfinished work first."];
  }
  const steps: Record<Status, string[]> = {
    finished: [],
    stopped: ["Solve the problem that stopped the shift, then start a shift again. It goes on with the unfinished job first."],
    "stopped by a person": [GO_ON],
    "given up": [`Look at what stopped the shift, under "What went wrong", and solve it. ${GO_ON}`],
    running: ["Wait for the end of the shift if you can. What is below may still change."],
    "cut off": [GO_ON],
  };
  return steps[statusOf(facts)];
}

function mergeStep(clean: readonly OpenPull[], hasOthers: boolean): string[] {
  if (clean.length === 0) {
    return [];
  }
  if (isFew(clean)) {
    return [`Merge pull request ${clean.map(({ number }) => number).join(", then ")}.`];
  }
  return [`Merge the ${clean.length} that are ready${hasOthers ? " and do not conflict" : ""}, in the order of the cards.`];
}

const CONFLICT_HERE = "yes, when NightShift tried it";

/** The checks of a card by the name that `pull-facts.ts` gives them, also in older saved facts. */
const CHECK_NAMES: Record<Check["name"], string> = {
  Tests: "Tests", Skeptic: "AI reviewer", "Quality gate": "SonarQube's quality check", Conflict: "Conflict",
};
const CHECK_WORDS = new Map([
  ["passed", "passed"], ["failed", "failed"], ["ran out of time", "took too long"], ["approved", "approved"], ["rejected", "refused the change"], ["none", "none"],
  ["not run, because the packages could not be installed", "not run, because the packages could not be installed"],
  ["nobody reviewed this commit", "nobody reviewed its newest version"],
  ["approved, but code found something for you", "approved, but NightShift found something for you"],
  ["asks you to look", "asks you to look"],
  ["no result", "no answer"], ["no result in time", "no answer in time"],
  ["not waited for, because it was already merged", "not waited for, because it was already merged"],
  ["yes, with the base branch", "yes, the project has changed in the same place"],
  ["will conflict after the ones before it", "will conflict after the ones before it"],
  ["yes, when git tried it here", CONFLICT_HERE],
]);

/** One check in simple words. */
export function describeCheck({ name, words }: Check): { name: string; words: string } {
  const added = /^passed, with (\d{1,9}) new issues?$/.exec(words)?.[1];
  const known = added === undefined ? CHECK_WORDS.get(words) : `passed, but it found new things to improve: ${added}`;
  return { name: CHECK_NAMES[name] ?? "Another check", words: known ?? "not known" };
}

function conflictSteps(later: readonly OpenPull[], now: readonly OpenPull[]): string[] {
  const again = (pulls: readonly OpenPull[]): string => `the next shift tries to make ${pulls.length === 1 ? "it" : "them"} again`;
  const which = (pulls: readonly OpenPull[], mark: string): string =>
    (isFew(pulls) ? named(pulls) : `the ${pulls.length} ready ones whose card says "${mark}"`);
  return [
    ...(later.length === 0 ? [] : [`Leave ${which(later, "will conflict")} for now: after the others are merged, ${later.length === 1 ? "it conflicts" : "they conflict"}, and ${again(later)}.`]),
    ...(now.length === 0 ? [] : [`Leave ${which(now, CONFLICT_HERE)} for now: NightShift already found a conflict with the project when it tried, and ${again(now)}.`]),
  ];
}

const firstReason = ({ reasons, job }: OpenPull): string => simplify(reasons[0], "pull request", namesIn(job));

function lookSteps(look: readonly OpenPull[], notYet: readonly OpenPull[]): string[] {
  const steps: string[] = [];
  if (look.length === 1) {
    steps.push(`Look at ${named(look)} before you decide. ${firstReason(look[0]!)}`);
  } else if (look.length > 1) {
    steps.push(isFew(look)
      ? `Look at ${named(look)} before you decide. Each card says why.`
      : `Look at the ${look.length} under "Look first", in the order of the cards. Each card says why.`);
  }
  if (notYet.length === 1) {
    steps.push(`Do not merge ${named(notYet)} yet. ${firstReason(notYet[0]!)}`);
  } else if (notYet.length > 1) {
    steps.push(isFew(notYet)
      ? `Do not merge ${named(notYet)} yet. Each card says what is wrong.`
      : `Do not merge the ${notYet.length} under "Do not merge yet". Each card says what is wrong.`);
  }
  return steps;
}

function closeStep(close: readonly OpenPull[]): string[] {
  if (close.length === 0) {
    return [];
  }
  const which = isFew(close) ? named(close) : `the ${close.length} under "Can be closed"`;
  return [`Close ${which}: nobody needs ${close.length === 1 ? "it" : "them"} any more.`];
}

function decisionStep({ parked }: ReportFacts): string[] {
  const titles = parked.filter(needsDecision).map(({ state }) => `"${nameJob(state.job)}"`);
  if (titles.length === 0) {
    return [];
  }
  if (titles.length === 1) {
    return [`Decide about the job ${titles[0]!}, which has no pull request: make the change by hand, or leave it. Its reason is in report.md.`];
  }
  const which = titles.length <= MOST_NAMED ? `the jobs ${joinAnd(titles)}, which have no pull request` : `the ${titles.length} jobs without a pull request that need you`;
  return [`Decide about ${which}: make each change by hand, or leave it. Their reasons are in report.md.`];
}

function solutionStep({ solutions, undone }: Questions): string[] {
  const which = solutions.size === 1 ? "the suggested solution" : `the ${solutions.size} suggested solutions`;
  return [
    ...(solutions.size === 0 ? [] : [`Decide about ${which} under "Not solved, and what could help".`]),
    ...(undone === 0 ? [] : [`Decide whether ${undone === 1 ? "the change" : `the ${undone} changes`} under "Changes that you undid" may be made again.`]),
  ];
}

/** What the reader should do, in the order in which it works. */
export function stepsToTake(facts: ReportFacts, questions = NO_QUESTIONS): string[] {
  const ready = pullsIn(facts, "ready");
  const resultOf = (pull: OpenPull): string | undefined => facts.mergeOrder[facts.open.indexOf(pull)]?.result;
  const later = ready.filter((pull) => resultOf(pull) === "conflicts with the ones before it");
  const now = ready.filter((pull) => resultOf(pull) === "conflicts with the base branch");
  const clean = ready.filter((pull) => !later.includes(pull) && !now.includes(pull));
  const steps = [
    ...statusStep(facts),
    ...mergeStep(clean, clean.length < ready.length),
    ...conflictSteps(later, now),
    ...lookSteps(pullsIn(facts, "look"), pullsIn(facts, "not yet")),
    ...closeStep(pullsIn(facts, "close")),
    ...solutionStep(questions),
    ...decisionStep(facts),
    ...(facts.damaged.length === 0 ? [] : [`Look at ${count(facts.damaged.length, "saved job")} that cannot be read, named further down.`]),
  ];
  if (steps.length === 0) {
    return ["Nothing. No pull request and no saved job needs you."];
  }
  return steps.length <= MOST_STEPS ? steps : [...steps.slice(0, MOST_STEPS - 1), steps.slice(MOST_STEPS - 1).join(" ")];
}

/** Every package with its old and its new version. */
const listWith = (updates: readonly Pick<PackageUpdate, "name" | "from" | "to">[], show: (text: string) => string): string =>
  joinAnd(updates.map(({ name, from, to }) => `${show(name)} from ${show(from)} to ${show(to)}`));
/** For `report.md`, with every name as it is. */
export const listUpdates = (updates: readonly Pick<PackageUpdate, "name" | "from" | "to">[]): string => listWith(updates, (text) => said(text, LONGEST_NAME));
const showUpdates = (updates: readonly Pick<PackageUpdate, "name" | "from" | "to">[]): string => listWith(updates, (text) => shownName(text));

function describePackage(change: PackageChange): { what: string; why: string } {
  if (change.kind === "lockfile") {
    const worst = SEVERITIES.find((severity) => change.packages.some((one) => one.severity === severity));
    const names = change.packages.slice(0, MOST_NAMED).map(({ name }) => shownName(name));
    const left = change.packages.length - names.length;
    return {
      what: `Updates ${count(change.packages.length, "vulnerable package")} that other packages bring in: ${names.join(", ")}${left > 0 ? ` and ${left} more` : ""}.`,
      why: `It is made to fix known security holes, the worst of them rated "${worst ?? "not known"}".`,
    };
  }
  if (change.kind === "group") {
    const fixes = change.packages.filter(({ vulnerability }) => vulnerability !== null).length;
    return {
      what: `Updates ${count(change.packages.length, "package")} together: ${showUpdates(change.packages)}.`,
      why: `Keeps the packages up to date with small updates in one pull request. ${
        fixes === 0 ? "No security hole is known that they fix." : `${fixes} of them ${fixes === 1 ? "fixes" : "fix"} a known security hole.`}`,
    };
  }
  const { level, vulnerability, place } = change;
  if (place !== undefined) {
    return {
      what: `Updates the package ${showUpdates([change])}, with ${shownName(place.tool, "its package tool")}.`,
      why: `Keeps the package up to date (a ${level} update). Whether it fixes a known security hole was not checked.`,
    };
  }
  return {
    what: `Updates the package ${showUpdates([change])}.`,
    why: vulnerability === null
      ? `Keeps the package up to date (a ${level} update). No security hole is known that it fixes.`
      : `Fixes a known security hole, rated "${vulnerability.severity}".`,
  };
}

const TYPE_WORDS = new Map([
  ["BUG", "SonarQube calls this a bug, so the code may do something wrong."],
  ["VULNERABILITY", "SonarQube calls this a security weakness."],
  ["CODE_SMELL", "Makes the code easier to read and maintain. It is not a bug."],
]);

/** What a job changes and why that is worth it. SonarQube's own message and rule are for `report.md` and the log. */
export function describeChange(job: Job): { what: string; why: string } {
  const { file, rule, issues = [], sonarType, package: change } = job;
  if (change !== undefined) {
    return describePackage(change);
  }
  if (file === undefined || rule === undefined) {
    return { what: nameJob(job), why: "Why it is worth it is not known." };
  }
  const found = issues.length === 0 ? "what SonarQube found" : count(issues.length, "SonarQube issue");
  return { what: `Fixes ${found} in ${shownName(file, "a file")}.`, why: TYPE_WORDS.get(sonarType ?? "") ?? "What kind of issue it is, is not known." };
}

function whyInShort({ reasons }: OpenPull): string {
  const sentences = simplifyAll(reasons, "pull request");
  const left = sentences.length - MOST_NAMED;
  return `${sentences.slice(0, MOST_NAMED).join(" ")}${left > 0 ? ` There ${left === 1 ? "is" : "are"} ${count(left, "more reason")} under "Details".` : ""}`;
}

/** What to do with one pull request, and why. */
export function recommendation(pull: OpenPull): string {
  const conflict = pull.checks.find(({ name }) => name === "Conflict");
  if (isReady(pull)) {
    return conflict?.result === "good" || conflict === undefined
      ? "Merge it: the tests and SonarQube's quality check passed, the AI reviewer approved exactly this version of the change, and GitHub shows no conflict."
      : `Wait with it: every check passed, but there is a conflict to expect (${describeCheck(conflict).words}).`;
  }
  const starts: Record<PullGroup, string> = { ready: "", look: "Look at it first", "not yet": "Do not merge it yet", close: "You can close it" };
  return `${starts[pull.group]}. ${pull.group === "close" ? simplify(pull.closeBecause, "pull request") : whyInShort(pull)}`;
}

function describeFiles(change: ChangeFacts): string {
  const { files, packageFiles, testFiles, otherFiles } = change;
  if (hasOnlyPackageFiles(change)) {
    return "Only package files changed.";
  }
  if (testFiles === files) {
    return "Only tests changed.";
  }
  const kinds = [
    ...(otherFiles === 0 ? [] : ["code or other files"]),
    ...(testFiles === 0 ? [] : [count(testFiles, "test file")]),
    ...(packageFiles === 0 ? [] : [count(packageFiles, "package file")]),
  ];
  return kinds.length === 1 ? "Only code or other files changed, no tests and no package files." : `It changed ${joinAnd(kinds)}.`;
}

export function describeSize(change: ChangeFacts | null): string {
  if (change === null) {
    return "The size of the change and the kinds of files in it are not known.";
  }
  const { files, added, removed, binary } = change;
  const uncounted = binary === 0 ? "" : `, and ${count(binary, "file")} without countable lines`;
  return `${count(files, "file")}, ${count(added, "line")} added and ${removed} removed${uncounted}. ${describeFiles(change)}`;
}

const hasOnlyPackageFiles = ({ files, packageFiles }: ChangeFacts): boolean => packageFiles === files;

/** Each risk that code knows of, in a few words and as a sentence. */
function risksOf({ job, change, review }: OpenPull): { short: string; long: string }[] {
  const found: [boolean, string, string][] = [
    [updatesOf(job).some(({ level }) => level === "major"), "a major update", "It is a major update, which may change how the package works."],
    [job.risky === true, "an AI helper thought it risky", "An AI helper thought this fix risky."],
    [change !== null && change.testFiles > 0, "it changes tests", "It changes tests, so passed tests say less about it."],
    [change?.isLarge === true && !hasOnlyPackageFiles(change), "a large change", "It is a large change, so more can hide in it."],
    [change?.hasNoLimit === true && change.binary > 0, "a file that is not text", "It changes a file that is not text, so nobody can see what changed in it."],
    [review === null, "nobody reviewed it", "Nobody reviewed its newest version, not even the AI reviewer."],
    [change === null, "its files are not known", "Whether it is large or changes tests is not known."],
  ];
  return found.filter(([isThere]) => isThere).map(([, short, long]) => ({ short, long }));
}

/** The size of a package change warns of nothing, because no person and no model wrote most of it. */
const isLongLockfile = (change: ChangeFacts | null): boolean => change?.isLarge === true && hasOnlyPackageFiles(change);

/** What could go wrong, only as far as code knows it. */
export function describeRisks(pull: OpenPull): string[] {
  const isLong = isLongLockfile(pull.change);
  const risks = risksOf(pull).map(({ long }) => long);
  return [
    ...(risks.length > 0 ? risks : [`NightShift found none of these: a major update, a changed test, ${isLong || pull.change?.hasNoLimit === true ? "" : "a large change, "}a missing review.`]),
    ...(isLong ? ["It has many changed lines, but most of them are written automatically, so their number says little."] : []),
  ];
}

function kindOfFiles(change: ChangeFacts): string {
  const { files, testFiles, otherFiles } = change;
  if (hasOnlyPackageFiles(change)) {
    return "only package files";
  }
  if (testFiles === files) {
    return "only tests";
  }
  return otherFiles === files ? "no tests or package files" : "different kinds of files";
}

/** The size and what could go wrong on one short line. `describeSize` and `describeRisks` say it in full. */
export function describeInShort(pull: OpenPull): string {
  const { change } = pull;
  const risks = risksOf(pull).map(({ short }) => short);
  const size = change === null
    ? "Size not known"
    : `${count(change.files, "file")}, ${count(change.added + change.removed, "line")}, ${kindOfFiles(change)}${
      isLongLockfile(change) ? " (most lines are written automatically)" : ""}`;
  return `${size}. ${risks.length === 0 ? "Risks that NightShift checks for: none" : `What could go wrong: ${risks.join("; ")}`}.`;
}

/** Said once, where a page first speaks of one. */
export const PULL_REQUEST = "A pull request is a proposed change to the project on GitHub. The project only changes when someone accepts it, which is called merging.";

export const UNDO = "To undo a merge, press Revert at the bottom of that pull request's page on GitHub and merge the pull request that this makes.";

/** What the open pull requests fix, as their jobs say. One that can be closed fixes nothing that is still there or that no other one fixes. */
export function fixedByOpen(open: readonly OpenPull[]): { issues: number; packages: number } {
  const vulnerable = (job: Job): number => (job.package?.kind === "lockfile"
    ? job.package.packages.length
    : updatesOf(job).filter(({ vulnerability }) => vulnerability !== null).length);
  const counted = open.filter(({ isRebuilt, group }) => !isRebuilt && group !== "close");
  return {
    issues: counted.reduce((sum, { job }) => sum + (job.issues?.length ?? 0), 0),
    packages: counted.reduce((sum, { job }) => sum + vulnerable(job), 0),
  };
}

export type Rebuild = ReportFacts["rebuilds"][number];

interface Described {
  word: string;
  before: string;
  job?: string;
  pull?: { number: number; link: string };
  after: string;
}

export type Split = ReportFacts["splits"][number];

/** What became of a group that did not pass: the main word, then why and which packages it held. */
export function describeSplit({ outcome, why, packages, number }: Split): { word: string; after: string } {
  const held = `It held ${listUpdates(packages)}.`;
  if (outcome === "kept") {
    return { word: "not split up", after: `, so its pull request stays open: ${said(why)}. ${held}` };
  }
  const closed = number === undefined ? "It had no pull request." : "Its pull request was closed first.";
  const reason = said(why);
  return { word: "split up", after: `, so each package gets a job of its own. Why: ${reason}${reason.endsWith(".") ? "" : "."} ${closed} ${held}` };
}

/** The same for a pull request whose package has a newer version now. */
function describeOutdated({ outcome, newJobId, newNumber, newLink, why }: Rebuild): Described {
  const job = newJobId === undefined ? {} : { job: newJobId };
  const reason = said(why ?? "no reason was saved");
  switch (outcome) {
    case "planned":
      return { word: "outdated", before: ", because there is a newer version. Job ", ...job, after: " updates to that one and has not finished, so this one stays open" };
    case "replaced":
      return {
        word: "replaced", before: " by ", ...(newNumber === undefined || newLink === null ? {} : { pull: { number: newNumber, link: newLink } }),
        after: ", which updates to a newer version, and closed",
      };
    case "kept":
      return { word: "outdated", before: ", and job ", ...job, after: ` updates to a newer version, but this one stays open: ${reason}` };
    default:
      return { word: "outdated", before: "", after: `, because there is a newer version, but it was not replaced: ${reason}` };
  }
}

/** What became of a conflicting or outdated pull request: the main word, then the rest around a job or a pull request that it names. */
export function describeRebuild(rebuild: Rebuild): Described {
  const { outcome, newJobId, newNumber, newLink, why, because } = rebuild;
  if (because !== undefined) {
    return describeOutdated(rebuild);
  }
  const job = newJobId === undefined ? {} : { job: newJobId };
  const reason = said(why ?? "no reason was saved");
  switch (outcome) {
    case "planned":
      return { word: "rebuilt", before: " as job ", ...job, after: ", which has not finished, so this one stays open" };
    case "replaced":
      return {
        word: "replaced", before: " by ", ...(newNumber === undefined || newLink === null ? {} : { pull: { number: newNumber, link: newLink } }), after: " and closed",
      };
    case "kept":
      return { word: "rebuilt", before: " as job ", ...job, after: `, but this one stays open: ${reason}` };
    case "fixed":
      return { word: "already fixed", before: "", after: ": the scouts no longer find its work, so you can close it" };
    default:
      return { word: "not possible", before: "", after: `: ${reason}` };
  }
}

/** `describeSplit` for the pages and the issue. */
export function tellSplit({ outcome, why, packages, number }: Split): { word: string; after: string } {
  const reason = simplify(why, "again", packages.map(({ name }) => name));
  const held = packages.length === 0 ? "" : ` It held ${showUpdates(packages)}.`;
  if (outcome === "kept") {
    return { word: "not split up", after: `, so its pull request stays open. ${reason}${held}` };
  }
  const closed = number === undefined ? "It had no pull request." : "Its pull request was closed first.";
  return { word: "split up", after: `, so each package is updated on its own. ${reason} ${closed}${held}` };
}

/** `describeRebuild` for the pages and the issue. It names no job. */
export function tellRebuild(rebuild: Rebuild): Described {
  const { outcome, why, because } = rebuild;
  const isOutdated = because !== undefined;
  const reason = simplify(why, "again");
  switch (outcome) {
    case "planned":
      return isOutdated
        ? { word: "outdated", before: "", after: ", because there is a newer version. The update to that one has not finished, so this one stays open." }
        : { word: "being made again", before: "", after: ", because the project has changed in the same place. That has not finished, so this one stays open." };
    case "replaced": {
      const told = describeRebuild(rebuild);
      return { ...told, after: `${told.after}.` };
    }
    case "kept":
      return { word: "still open", before: "", after: `, although ${isOutdated ? "there is a newer version" : "its work was done again"}. ${reason}` };
    case "fixed":
      return { word: "no longer needed", before: "", after: ": NightShift no longer finds the problem that it solves, so you can close it." };
    default:
      return { word: isOutdated ? "outdated" : "not made again", before: "", after: `${isOutdated ? ", because there is a newer version, but it was not replaced" : ""}. ${reason}` };
  }
}

/** `describeFlaky` for the pages. */
export function tellFlaky({ checks, commits, failing, whyNone, lost }: FlakyFacts): string {
  if (whyNone !== null) {
    return `No repeated test run gave a result. ${simplifyAll(whyNone.split("; also, "), "repeated tests").join(" ")}`;
  }
  const noResult = lost === 0 ? "" : ` ${count(lost, "more try")} gave no result.`.replace("trys", "tries");
  const allPassed = failing.length === 0 ? " Every test run passed each time." : "";
  return `The same tests ran again ${count(checks, "time")} on ${count(commits, "unchanged version")} of the project, while there was nothing else to do.${noResult}${allPassed}`;
}

/** One group of tests that failed although nothing had changed. */
export function tellFailing({ passed, failed }: Pick<CommandCount, "passed" | "failed">): { word: string; after: string } {
  return passed > 0
    ? { word: "unreliable", after: `: on the same version of the project it passed ${count(passed, "time")} and failed ${count(failed, "time")}, so its result cannot be trusted.` }
    : { word: "broken", after: `: it failed ${count(failed, "time")} and never passed, although nothing had been changed.` };
}

export function describeFlaky({ checks, commits, failing, whyNone, lost }: FlakyFacts): string {
  if (whyNone !== null) {
    return `No flaky test check ran to its end: ${said(whyNone, 600)}.`;
  }
  const noResult = lost === 0 ? "" : ` ${count(lost, "more check")} gave no result.`;
  const allPassed = failing.length === 0 ? " Every test command passed each time." : "";
  return `The same tests ran again ${count(checks, "time")} on ${count(commits, "unchanged base commit")}, while there was nothing else to do. These are repeated runs and not jobs.${noResult}${allPassed}`;
}

/** One command that failed on an unchanged commit, with the end of its latest failure. */
export function describeFailing({ command, commit, passed, failed, failures }: CommandCount): { command: string; word: string; after: string; output: string } {
  const lines = (failures.at(-1)?.text ?? "(no output was saved)").split("\n");
  const end = lines.length > MOST_OUTPUT_LINES ? [lines[0]!, "[...]", ...lines.slice(-MOST_OUTPUT_LINES)] : lines;
  return {
    command: said(command.join(" "), LONGEST_NAME),
    word: passed > 0 ? "flaky" : "broken",
    after: `${passed > 0 ? "" : ", because it never passed"}: on base commit ${commit.slice(0, 10)} it passed ${count(passed, "time")} and failed ${count(failed, "time")}, counted over all shifts. The end of its latest failure:`,
    output: end.map((line) => plainLine(line)).join("\n"),
  };
}

/** How long a part of the night took. A restart after an unknown time has no length. */
export function describeLength({ kind, start, end }: Span): string {
  const ms = Date.parse(end) - Date.parse(start);
  if (Number.isNaN(ms) || (kind === "restart" && ms === 0)) {
    return "length not known";
  }
  return ms < 120_000 ? describeGone(ms) : duration(ms);
}

/** A pause, a restart or a gap: what it was, and what it means. */
export function describeStill({ kind, label, restart, limit }: Span): { what: string; means: string } {
  if (limit !== undefined) {
    return { what: "Pause", means: `${tellLimitPause(limit)} ${NO_TRY_USED}` };
  }
  if (kind === "pause") {
    const start = "pause: ";
    return { what: "Pause", means: `${simplify(label.startsWith(start) ? label.slice(start.length) : label, "pause")} ${simpleMeaningOf("pause").means}` };
  }
  if (kind === "restart") {
    return { what: "Restart", means: restart === undefined ? simpleMeaningOf("crash").means : tellRestart(restart) };
  }
  const { means, act } = simpleMeaningOf("gap");
  return { what: "No sign of life", means: `NightShift noted nothing in this time. ${means} ${act}` };
}

/** The job of a part of the night, or undefined if no file tells what it was. */
export function findJob(span: Span, { finished, unfinished = [] }: Pick<ReportFacts, "finished" | "unfinished">): Job | undefined {
  const { id } = jobOf(span);
  return finished.find(({ state }) => state.job.id === id)?.state.job ?? unfinished.find((job) => job.id === id);
}

export interface NamedPull {
  number: number;
  link: string | null;
}

/** How a job ended: the main words, then the rest around the pull requests that it names. */
export interface Ending {
  word: string;
  rest: (string | NamedPull)[];
}

const STILL_THERE = "The problem is still there.";

function endWithoutPull(one: FinishedJob): Ending {
  const { state } = one;
  const word = needsDecision(one) ? "No pull request, it needs your decision" : "Given up without a pull request";
  return { word, rest: [`. ${STILL_THERE} ${isGroup(state.job) ? `${GROUP_GIVEN_UP.means} ` : ""}${whyParked(state)}`] };
}

function endOfOpen(open: OpenPull): Ending {
  const solves = open.group === "close" ? "" : "It solves the problem once it is merged. ";
  return { word: "Pull request opened", rest: [": ", open, `. ${solves}${recommendation(open)}`] };
}

function endOfPull(one: FinishedJob, pull: NamedPull, facts: ReportFacts): Ending {
  const { id } = one.state.job;
  const open = facts.open.find(({ job }) => job.id === id);
  if (open !== undefined) {
    return endOfOpen(open);
  }
  const how = facts.decided.find(({ job }) => job.id === id)?.how;
  if (how !== undefined) {
    return how === "merged"
      ? { word: "Solved", rest: [": a person merged ", pull, "."] }
      : { word: "Closed without a merge", rest: [": a person closed ", pull, `. ${STILL_THERE}`] };
  }
  const rebuild = facts.rebuilds.find(({ number, outcome }) => number === pull.number && outcome === "replaced");
  if (rebuild !== undefined) {
    const { word, before, pull: newer, after } = describeRebuild(rebuild);
    return { word: "Replaced", rest: [": ", pull, ` was ${word}${before}`, newer ?? "another one", `${after}. The problem is solved once the newer one is merged.`] };
  }
  const split = facts.splits.find(({ number, outcome }) => number === pull.number && outcome === "split");
  return split === undefined
    ? { word: "Pull request opened", rest: [": ", pull, ". What became of it is not known."] }
    : { word: "Given up", rest: [": ", pull, ` was closed. ${STILL_THERE} ${GROUP_GIVEN_UP.means} ${simplify(split.why, "again")}`] };
}

const hasStep = ({ steps = [] }: Span, ...kinds: StoryKind[]): boolean => steps.some(({ kind }) => kinds.includes(kind));

/** A job that ended, but whose saved state is gone. Only the log tells about it. */
function endFromLog(span: Span): Ending {
  if (hasStep(span, "merged")) {
    return { word: "Solved", rest: [": the crew merged its pull request, whose number is not known."] };
  }
  if (hasStep(span, "opened", "updated")) {
    return { word: "Pull request opened", rest: [". Its number and what became of it are not known."] };
  }
  return { word: "How it ended is not known", rest: [`, because its saved notes are gone.${span.reason === undefined ? "" : ` ${simplify(span.reason, "job")}`}`] };
}

function endWithoutLine(facts: ReportFacts): Ending {
  const endings: Record<Status, Ending> = {
    finished: { word: "How it ended is not known", rest: [", because nothing was noted about it."] },
    running: { word: "Still running", rest: [" when this was written. The problem is not solved yet."] },
    stopped: { word: "Not finished", rest: [`, because the shift stopped. ${STILL_THERE} ${simplify(facts.stoppedBecause, "shift")}`] },
    "stopped by a person": { word: "Not finished", rest: [`, because a person stopped the shift. ${STILL_THERE} ${simpleMeaningOf("unfinished").act}`] },
    "given up": { word: "Not finished", rest: [`, because the shift stopped before its end. ${STILL_THERE} ${simpleMeaningOf("unfinished").act}`] },
    "cut off": { word: "Not finished", rest: [`, because the shift was probably cut off. ${STILL_THERE} ${simpleMeaningOf("unfinished").act}`] },
  };
  return endings[statusOf(facts)];
}

/** How a job ended in this part of the night. Only a merged change counts as solved. */
export function describeEnding(span: Span, facts: ReportFacts): Ending {
  const { id, how } = jobOf(span);
  switch (how) {
    case "finished":
      break;
    case "failed":
      return { word: "Stopped by a problem", rest: [`. ${STILL_THERE} ${simplify(span.reason, "job")}`] };
    case "unfinished":
      return { word: "Not finished", rest: [`. ${STILL_THERE} ${simpleMeaningOf("cut short").means}`] };
    case "cut off":
      return { word: "Cut off", rest: [", because NightShift stopped here. That says nothing about the change, and the job goes on from its last saved step."] };
    default:
      return endWithoutLine(facts);
  }
  const one = facts.finished.find(({ state }) => state.job.id === id);
  if (one === undefined) {
    return endFromLog(span);
  }
  const { state: { prNumber: number, outcome }, link } = one;
  if (number === null) {
    return endWithoutPull(one);
  }
  const pull = { number, link };
  return outcome === "merged" ? { word: "Solved", rest: [": the crew merged ", pull, "."] } : endOfPull(one, pull, facts);
}

const STEP_WORDS: Record<Exclude<StoryKind, "parked">, string> = {
  started: "Work started",
  "went on": "Work went on from its last saved step",
  "second try": "The second try started",
  changed: "The change was made",
  "not changed": "No usable change was made",
  "npm failed": "The new package versions could not be used",
  late: "The tests gave no result",
  "tests passed": "The tests passed",
  "tests failed": "The tests did not pass",
  approved: "The AI reviewer approved the change",
  "asks a person": "The AI reviewer asks you to look",
  rejected: "The AI reviewer refused the change",
  forbidden: "A fixed rule of NightShift refused the change",
  "no review": "The AI reviewer gave no usable answer",
  opened: "Pull request opened",
  updated: "The second version was pushed to the pull request",
  "not pushed": "The change was not pushed, because a person must look",
  "checks passed": "The checks of the pull request passed",
  "checks failed": "The checks of the pull request did not pass",
  merged: "The crew merged the pull request",
  stopped: "A problem stopped the work",
};

const OPINIONS: Partial<Record<StoryKind, string>> = { approved: "approve", "asks a person": "person", rejected: "reject" };
const STEP_PLACES: Partial<Record<StoryKind, Place>> = {
  "not changed": "change", "npm failed": "change", late: "tests", "tests failed": "tests", forbidden: "change", "no review": "review", "not pushed": "push",
  "checks failed": "checks",
};

function describeStep({ kind, reason, simple }: StoryStep, hasPull: boolean | undefined, changed: readonly string[]): string {
  const verdict = OPINIONS[kind];
  if (verdict !== undefined) {
    return describeOpinion(verdict, simple, reason);
  }
  if (kind !== "parked") {
    return `${STEP_WORDS[kind]}.${reason === undefined || kind === "no review" ? "" : ` ${simplify(reason, STEP_PLACES[kind] ?? "job", changed)}`}`;
  }
  if (hasPull === undefined) {
    return "The job ended without a merge.";
  }
  return hasPull ? "The job ended, and its pull request was left to a person." : "Given up without a pull request.";
}

/** The important steps of a job, one sentence for each. Null if they are not known. */
export function describeSteps(span: Span, { finished }: Pick<ReportFacts, "finished">): { time: string; text: string }[] | null {
  const { id } = jobOf(span);
  const state = finished.find((one) => one.state.job.id === id)?.state;
  const inState = state === undefined ? undefined : state.prNumber !== null;
  const hasPull = hasStep(span, "opened", "updated") || inState;
  return span.steps === undefined || span.steps.length === 0 ? null : span.steps.map((step) => ({ time: step.time, text: describeStep(step, hasPull, namesIn(state?.job)) }));
}
