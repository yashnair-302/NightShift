/*
 * The plain sentences of the report, each written once for the pages, `report.md` and the GitHub issue. They may hold
 * someone else's words and are not escaped here: whoever writes them out must do that.
 */
import type { CommandCount } from "./flaky-check.ts";
import type { FlakyFacts } from "./flaky-story.ts";
import { SEVERITIES, updatesOf, type Job, type PackageChange, type PackageUpdate } from "./job.ts";
import { localTime } from "./local-time.ts";
import { LONGEST_GAP_MS } from "./log-story.ts";
import type { ChangeFacts, PullGroup } from "./pull-facts.ts";
import { isReady, needsDecision, type OpenPull, type ReportFacts } from "./report-facts.ts";
import { count, oneLine, plainLine } from "./text.ts";

const MOST_STEPS = 5;
/** With more pull requests than this, a step tells how many there are instead of naming each. */
const MOST_NAMED = 3;
const LONGEST_REASON = 220;
const LONGEST_NAME = 120;
const MOST_OUTPUT_LINES = 15;

export const GROUPS: { group: PullGroup; name: string; meaning: string }[] = [
  { group: "ready", name: "Ready to merge", meaning: "Every check passed on exactly the commit that the pull request holds." },
  { group: "look", name: "Look first", meaning: "Nothing is known to be broken, but a person should decide." },
  { group: "not yet", name: "Do not merge yet", meaning: "A check failed, the Skeptic rejected it, or it has a conflict." },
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

export type Status = "finished" | "stopped" | "running" | "cut off";

/** The files cannot prove that a shift still runs. A running one writes a heartbeat, so a long silence speaks against it. */
export function statusOf({ record, stoppedBecause, seenAt, lastSign }: Pick<ReportFacts, "record" | "stoppedBecause" | "seenAt" | "lastSign">): Status {
  if (record.finished) {
    return "finished";
  }
  if (stoppedBecause !== undefined) {
    return "stopped";
  }
  return Date.parse(seenAt) - Date.parse(lastSign) > LONGEST_GAP_MS ? "cut off" : "running";
}

function statusSentence(facts: ReportFacts): string {
  const time = localTime(facts.lastSign);
  const texts: Record<Status, string> = {
    finished: "",
    stopped: `The shift stopped early at ${time}, because of a problem: ${said(facts.stoppedBecause ?? "")}. `,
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

/** The whole answer in one sentence. A shift that did not end by itself says so first. */
export function headline(facts: ReportFacts): string {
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
  return `${statusSentence(facts)}${joinAnd([...(parts.length === 0 ? ["No pull request waits for you"] : parts), ...decisions, ...mergedPart(facts)])}.`;
}

function statusStep(facts: ReportFacts): string[] {
  const steps: Record<Status, string[]> = {
    finished: [],
    stopped: ["Solve the problem that stopped the shift, then start a shift again. It goes on with the unfinished job first."],
    running: ["Wait for the end of the shift if you can. What is below may still change."],
    "cut off": ["Start a shift again when it suits you. It goes on with the unfinished job first."],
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

function conflictSteps(later: readonly OpenPull[], now: readonly OpenPull[]): string[] {
  const again = (pulls: readonly OpenPull[]): string => `the next shift tries to make ${pulls.length === 1 ? "it" : "them"} again`;
  const which = (pulls: readonly OpenPull[], mark: string): string =>
    (isFew(pulls) ? named(pulls) : `the ${pulls.length} ready ones whose card says "${mark}"`);
  return [
    ...(later.length === 0 ? [] : [`Leave ${which(later, "will conflict")} for now: after the others are merged, ${later.length === 1 ? "it conflicts" : "they conflict"}, and ${again(later)}.`]),
    ...(now.length === 0 ? [] : [`Leave ${which(now, "yes, when git tried it here")} for now: git already found a conflict with the base branch when it tried, and ${again(now)}.`]),
  ];
}

const firstReason = ({ reasons }: OpenPull): string => said(reasons[0] ?? "no reason was saved");

function lookSteps(look: readonly OpenPull[], notYet: readonly OpenPull[]): string[] {
  const steps: string[] = [];
  if (look.length === 1) {
    steps.push(`Look at ${named(look)} before you decide: ${firstReason(look[0]!)}.`);
  } else if (look.length > 1) {
    steps.push(isFew(look)
      ? `Look at ${named(look)} before you decide. Each card says why.`
      : `Look at the ${look.length} under "Look first", in the order of the cards. Each card says why.`);
  }
  if (notYet.length === 1) {
    steps.push(`Do not merge ${named(notYet)} yet: ${firstReason(notYet[0]!)}.`);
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
  const titles = parked.filter(needsDecision).map(({ state }) => `"${said(state.job.title, LONGEST_NAME)}"`);
  if (titles.length === 0) {
    return [];
  }
  if (titles.length === 1) {
    return [`Decide about the job ${titles[0]!}, which has no pull request: make the change by hand, or leave it. Its reason is further down.`];
  }
  const which = titles.length <= MOST_NAMED ? `the jobs ${joinAnd(titles)}, which have no pull request` : `the ${titles.length} jobs without a pull request that need you`;
  return [`Decide about ${which}: make each change by hand, or leave it. Their reasons are further down.`];
}

/** What the reader should do, in the order in which it works. */
export function stepsToTake(facts: ReportFacts): string[] {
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
    ...decisionStep(facts),
    ...(facts.damaged.length === 0 ? [] : [`Look at ${count(facts.damaged.length, "saved job")} that cannot be read, named further down.`]),
  ];
  if (steps.length === 0) {
    return ["Nothing. No pull request and no saved job needs you."];
  }
  return steps.length <= MOST_STEPS ? steps : [...steps.slice(0, MOST_STEPS - 1), steps.slice(MOST_STEPS - 1).join(" ")];
}

/** Every package with its old and its new version. */
export const listUpdates = (updates: readonly Pick<PackageUpdate, "name" | "from" | "to">[]): string =>
  joinAnd(updates.map(({ name, from, to }) => `${said(name, LONGEST_NAME)} from ${said(from, LONGEST_NAME)} to ${said(to, LONGEST_NAME)}`));

function describePackage(change: PackageChange): { what: string; why: string } {
  if (change.kind === "lockfile") {
    const worst = SEVERITIES.find((severity) => change.packages.some((one) => one.severity === severity));
    const names = change.packages.slice(0, MOST_NAMED).map(({ name }) => said(name, LONGEST_NAME));
    const left = change.packages.length - names.length;
    return {
      what: `Updates ${count(change.packages.length, "vulnerable package")} that other packages bring in: ${names.join(", ")}${left > 0 ? ` and ${left} more` : ""}.`,
      why: `It is made to fix known security holes, the worst of them rated "${worst ?? "not known"}" by npm.`,
    };
  }
  if (change.kind === "group") {
    const fixes = change.packages.filter(({ vulnerability }) => vulnerability !== null).length;
    return {
      what: `Updates ${count(change.packages.length, "package")} together: ${listUpdates(change.packages)}.`,
      why: `Keeps the packages up to date with small updates in one pull request. ${
        fixes === 0 ? "npm named no known security hole that they fix." : `${fixes} of them ${fixes === 1 ? "fixes" : "fix"} a known security hole.`}`,
    };
  }
  const { level, vulnerability } = change;
  return {
    what: `Updates the package ${listUpdates([change])}.`,
    why: vulnerability === null
      ? `Keeps the package up to date (a ${level} update). npm named no known security hole that it fixes.`
      : `Fixes a known security hole that npm rates "${vulnerability.severity}".`,
  };
}

const TYPE_WORDS = new Map([
  ["BUG", "SonarQube calls this a bug, so the code may do something wrong."],
  ["VULNERABILITY", "SonarQube calls this a security weakness."],
  ["CODE_SMELL", "Makes the code easier to maintain. SonarQube does not call it a bug."],
]);

/** What a job changes and why that is worth it, as the job itself says. */
export function describeChange({ title, file, rule, issues = [], sonarType, package: change }: Job): { what: string; why: string } {
  if (change !== undefined) {
    return describePackage(change);
  }
  if (file === undefined || rule === undefined) {
    return { what: said(title, LONGEST_NAME), why: "Why it is worth it is not known: the job names no package and no SonarQube issue." };
  }
  const found = issues.length === 0 ? "what SonarQube found" : count(issues.length, "SonarQube issue");
  const message = issues[0] === undefined ? "" : ` SonarQube says: "${said(issues[0].message)}"`;
  return {
    what: `Fixes ${found} in ${said(file, LONGEST_NAME)}.`,
    why: `${TYPE_WORDS.get(sonarType ?? "") ?? "What kind of issue it is, is not known."}${message}`,
  };
}

function whyInShort({ reasons }: OpenPull): string {
  const left = reasons.length - MOST_NAMED;
  return `${reasons.slice(0, MOST_NAMED).map((reason) => said(reason)).join("; ")}${left > 0 ? `; and ${count(left, "more reason")}` : ""}`;
}

/** What to do with one pull request, and why. */
export function recommendation(pull: OpenPull): string {
  const conflict = pull.checks.find(({ name }) => name === "Conflict");
  if (isReady(pull)) {
    return conflict?.result === "good" || conflict === undefined
      ? "Merge it: the tests and the quality gate passed, the Skeptic, an AI model, approved exactly this commit, and GitHub shows no conflict."
      : `Wait with it: every check passed, but there is a conflict to expect (${conflict.words}).`;
  }
  const starts: Record<PullGroup, string> = { ready: "", look: "Look at it first", "not yet": "Do not merge it yet", close: "You can close it" };
  return `${starts[pull.group]}: ${pull.group === "close" ? pull.closeBecause : whyInShort(pull)}.`;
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
    [job.risky === true, "the debt scout, an AI model, thought it risky", "The debt scout, an AI model, thought this fix risky."],
    [change !== null && change.testFiles > 0, "it changes tests", "It changes tests, so passed tests say less about it."],
    [change?.isLarge === true && !hasOnlyPackageFiles(change), "a large change", "It is a large change, so more can hide in it."],
    [review === null, "nobody reviewed it", "Nobody reviewed the commit that it holds now, not even an AI model."],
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
    ...(risks.length > 0 ? risks : [`Code found none of these: a major update, a changed test, ${isLong ? "" : "a large change, "}a missing review.`]),
    ...(isLong ? ["It has many changed lines, but npm writes most of package-lock.json, so their number says little."] : []),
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
      isLongLockfile(change) ? " (npm writes most of package-lock.json)" : ""}`;
  return `${size}. ${risks.length === 0 ? "Risks that code checks for: none" : `What could go wrong: ${risks.join("; ")}`}.`;
}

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

export const GLOSSARY: [string, string][] = [
  ["Pull request", "A proposed change on GitHub that does nothing until a person merges it."],
  ["Base branch", "The main version of the code, into which pull requests are merged."],
  ["Conflict", "Two changes touch the same lines, so git cannot put them together by itself."],
  ["Quality gate", "SonarQube's pass or fail for the new code, for example for new bugs and missing tests."],
  ["Skeptic", "An AI model that reads each change and looks for reasons to reject it; it can be wrong."],
  ["Lockfile", "The file package-lock.json, in which npm writes down the exact version of every package."],
  ["Rebase", "Doing a change again on top of the newest code; NightShift makes a new pull request instead."],
  ["Flaky test", "A test that sometimes passes and sometimes fails although the code is the same."],
];
