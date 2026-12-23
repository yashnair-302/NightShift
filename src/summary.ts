import { describeLimits, isSmall, type ChangeReader, type ChangeSize, type FileChange, type SizeLimits } from "./diff.ts";
import { describeIssue } from "./gate.ts";
import type { FirstFailure, Job, NewIssues, PackageUpdate, ReplacedPull } from "./job.ts";
import type { Change, Summaries } from "./ports.ts";
import { spokenDay } from "./local-time.ts";
import { describeReview, reviewOf } from "./review.ts";
import { plainLine } from "./text.ts";

const MOST_CHANGED_LINES = 60;
const MOST_ISSUES = 20;
const MOST_NOTE_LINES = 15;
const MOST_COMPARED_LINES = 20;
/** A failure starts with what failed, and test output ends with why. */
const REASON_START_LINES = 3;
const REASON_END_LINES = 5;
const LONGEST_ADVICE = 2_000;
const LONGEST_REVIEW = 1_000;
const NONE = "000000";
/** Every number is limited, so the pattern cannot become slow. */
const HUNK = /^@@ -(\d{1,9})(?:,(\d{1,9}))? \+(\d{1,9})(?:,(\d{1,9}))? @@/;

export interface SummaryOptions {
  changes: ChangeReader;
  limits: SizeLimits;
}

const count = (number: number, word: string): string => `${number} ${word}${number === 1 ? "" : "s"}`;

function lineRange(start: number, length: number): string {
  return length === 1 ? `line ${start}` : `lines ${start}-${start + length - 1}`;
}

function describePlace(oldStart: number, oldLength: number, newStart: number, newLength: number): string {
  if (oldLength === 0) {
    return `added as ${lineRange(newStart, newLength)}`;
  }
  return newLength === 0
    ? `removed ${lineRange(oldStart, oldLength)}`
    : `${lineRange(oldStart, oldLength)}, now ${lineRange(newStart, newLength)}`;
}

/** The changed lines of one file, each hunk under the lines it is about. */
function readPatch(patch: string): { heading: string; lines: string[] }[] {
  const hunks: { heading: string; lines: string[] }[] = [];
  let left = 0;
  for (const line of patch.split("\n")) {
    // Inside a hunk a line may look like a heading, so the promised number of lines decides.
    const found = left > 0 ? null : HUNK.exec(line);
    if (found !== null) {
      const [oldStart, oldLength, newStart, newLength] = [found[1], found[2] ?? "1", found[3], found[4] ?? "1"].map(Number) as [number, number, number, number];
      left = oldLength + newLength;
      hunks.push({ heading: describePlace(oldStart, oldLength, newStart, newLength), lines: [] });
    } else if (left > 0 && (line.startsWith("+") || line.startsWith("-"))) {
      left -= 1;
      hunks.at(-1)!.lines.push(`${line[0]} ${plainLine(line.slice(1))}`);
    }
  }
  return hunks;
}

function describeFile({ path, oldMode, mode }: FileChange, isBinary: boolean): string {
  const notes = [
    ...(oldMode === NONE ? ["new file"] : []),
    ...(mode === NONE ? ["deleted"] : []),
    ...(oldMode !== NONE && mode !== NONE && oldMode !== mode ? [`file mode ${oldMode}, now ${mode}`] : []),
    ...(isBinary ? ["not a text file, so its lines are not shown"] : []),
  ];
  return `${plainLine(path)}${notes.length === 0 ? "" : ` (${notes.join(", ")})`}`;
}

const describeUpdate = ({ name, from, to, level, releasedAt }: PackageUpdate): string =>
  `${plainLine(name)} from ${plainLine(from)} to ${plainLine(to)} (${level} update, released ${releasedAt ?? "at an unknown time"})`;

function describePackage(change: Job["package"]): string[] {
  if (change === undefined) {
    return [];
  }
  if (change.kind === "lockfile") {
    const names = change.packages.map(({ name, severity }) => `${plainLine(name)} (${severity})`).join(", ");
    return [
      "Made by npm, not by Tirion: \"npm audit fix --package-lock-only --ignore-scripts\" in the container, which changes only package-lock.json.",
      `Vulnerable packages that are not direct: ${names}`,
    ];
  }
  const made = "Tirion changed package.json; npm made package-lock.json from it in the container.";
  if (change.kind === "group") {
    return [
      `Packages, all in this one pull request: ${change.packages.length}`,
      ...change.packages.map((update) => `- ${describeUpdate(update)}${update.vulnerability === null ? "" : `, fixes a known vulnerability: ${update.vulnerability.severity}`}`),
      made,
    ];
  }
  if (change.place !== undefined) {
    const { tool, folder } = change.place;
    return [
      `Package: ${describeUpdate(change)}`,
      `Known vulnerability fixed: not checked for ${plainLine(tool)}`,
      `${plainLine(tool)} changed the package files${folder === "" ? "" : ` in ${plainLine(folder)}`} in the container; Tirion changed only code that the update needs.`,
    ];
  }
  const { vulnerability } = change;
  const advisories = vulnerability?.advisories.map((advisory) => `, ${plainLine(advisory)}`).join("") ?? "";
  return [
    `Package: ${describeUpdate(change)}`,
    `Known vulnerability fixed: ${vulnerability?.severity ?? "none"}${advisories}`,
    made,
  ];
}

function describeReplaced({ number, url, because }: ReplacedPull): string {
  const start = `Replaces pull request ${number} (${plainLine(url)}), which`;
  return because === undefined
    ? `${start} conflicted with the base branch. The work was done again from the latest base commit.`
    : `${start} was outdated, because there is a newer version now. The work was done again from the latest base commit.`;
}

/** Where this work comes from, if a person had something to do with it before. */
function describeEarlier({ approved, undone }: Job): string[] {
  if (approved?.solution.kind === "again") {
    return [`This change was made before, and a person undid it on ${spokenDay(approved.solution.at)}. A person then asked for it again, so a person must merge it.`];
  }
  return [
    ...(approved === undefined ? [] : ["A person approved a solution for this work, which had failed before. This pull request was made from it."]),
    ...(undone === undefined ? [] : [`An earlier version of this update, ${plainLine(undone.version)}, was undone by a person on ${spokenDay(undone.at)}.`]),
  ];
}

function describeJob(job: Job): string[] {
  const { id, title, file, rule, issues = [], package: change, replaces } = job;
  const left = issues.length - MOST_ISSUES;
  return [
    `Job: ${plainLine(title)} (${id})`,
    ...(replaces === undefined ? [] : [describeReplaced(replaces)]),
    ...describeEarlier(job),
    ...describePackage(change),
    ...(file === undefined ? [] : [`File: ${plainLine(file)}`]),
    ...(rule === undefined ? [] : [`Rule: ${plainLine(rule)}`]),
    ...(issues.length === 0 ? [] : ["Issues it fixes:"]),
    ...issues.slice(0, MOST_ISSUES).map(({ line, message }) => `- ${line === null ? "whole file" : `line ${line}`}: ${plainLine(message)}`),
    ...(left > 0 ? [`- and ${left} more`] : []),
  ];
}

function describeSize(size: ChangeSize, limits: SizeLimits): string {
  const { files, added, removed } = size;
  const start = `Size: ${count(files, "file")}, ${count(removed, "line")} removed, ${count(added, "line")} added.`;
  const limit = describeLimits(limits);
  if (limit === undefined) {
    return size.binaryFiles.length === 0 ? start : `${start} A file that is not text was changed, so a person must look.`;
  }
  return `${start} ${isSmall(size, limits) ? `Small: within the limit of ${limit}.` : `Large: over the limit of ${limit}, or not a text file.`}`;
}

function describeSkeptic(change: Change): string {
  const review = reviewOf(change);
  if (review !== undefined) {
    return plainLine(describeReview(review), LONGEST_REVIEW);
  }
  return change.checks.skeptic === "failed" ? "not asked, because a rule in code rejected the change" : "no review of this commit";
}

/** What code found about this commit, and what the Skeptic said about an earlier one. */
function describeReviews(change: Change): string[] {
  const { commit, reviews = [] } = change;
  const facts = reviewOf(change)?.facts ?? [];
  const earlier = reviews.filter((review) => review.commit !== commit);
  return [
    ...(facts.length === 0 ? [] : ["", "Facts from code, so a person must merge:", ...facts.map((fact) => `- ${plainLine(fact, 600)}`)]),
    ...earlier.flatMap((review) => [
      "",
      `Skeptic (an AI model) on try ${review.attempt}: ${plainLine(describeReview(review), LONGEST_REVIEW)}`,
      ...review.facts.map((fact) => `- ${plainLine(fact, 600)}`),
    ]),
  ];
}

function describeChecks(change: Change): string[] {
  const { tests, gate, others } = change.checks;
  const waiting = "no result yet";
  return [
    "Checks:",
    `- Tests in the container: ${tests ?? waiting}`,
    `- Skeptic (an AI model): ${describeSkeptic(change)}`,
    `- SonarQube quality gate: ${gate ?? waiting}`,
    `- Other GitHub checks: ${others ?? waiting}`,
  ];
}

function describeNewIssues({ total, issues }: NewIssues): string[] {
  const left = total - issues.length;
  return total === 0 ? [] : [
    "",
    `New SonarQube issues, although the gate passed: ${total}`,
    ...issues.map((issue) => plainLine(describeIssue(issue), 600)),
    ...(left > 0 ? [`- and ${left} more`] : []),
  ];
}

function shortReason(reason: string): string[] {
  const lines = reason.split("\n");
  const left = lines.length - REASON_START_LINES - REASON_END_LINES;
  return left <= 0
    ? lines
    : [...lines.slice(0, REASON_START_LINES), `(${count(left, "line")} left out)`, ...lines.slice(-REASON_END_LINES)];
}

function describeFirstFailure({ reason, brief, secondTry }: FirstFailure): string[] {
  const said = brief === null ? [] : [["likely cause", brief.cause], ["advice", brief.advice]];
  return [
    "",
    "What went wrong first:",
    ...shortReason(reason).map((line) => plainLine(line)),
    ...said.filter(([, text]) => text !== "").map(([name, text]) => `Babysitter (an AI model), ${name}: ${plainLine(text!, LONGEST_ADVICE)}`),
    ...(secondTry === null ? [] : ["What the second try changed:", ...secondTry.split("\n").map((line) => plainLine(line, 500))]),
  ];
}

export function createSummaries({ changes, limits }: SummaryOptions): Summaries {
  const describeLines = async (from: string, to: string, size: ChangeSize, most: number): Promise<string[]> => {
    const shown: string[] = [];
    let room = most;
    const files = await changes.files(from, to);
    for (const [index, file] of files.entries()) {
      if (room <= 0) {
        shown.push(`(${count(files.length - index, "more file")})`);
        break;
      }
      const isBinary = size.binaryFiles.includes(file.path);
      shown.push("", describeFile(file, isBinary));
      for (const { heading, lines } of isBinary ? [] : readPatch(await changes.patch(from, to, file.path))) {
        if (room > 0) {
          shown.push(`  ${heading}`, ...lines.slice(0, room).map((line) => `  ${line}`));
          room -= lines.length;
        }
      }
    }
    const left = size.added + size.removed - most;
    return left > 0 ? [...shown, `(${count(left, "more changed line")} left out)`] : shown;
  };

  return {
    async compare(from, to) {
      const lines = await describeLines(from, to, await changes.size(from, to), MOST_COMPARED_LINES);
      return lines.length === 0 ? "Nothing: it made the same change again." : lines.slice(1).join("\n");
    },
    async write(change, note) {
      const { job, baseCommit, commit, newIssues, firstFailure } = change;
      const size = await changes.size(baseCommit, commit);
      return [
        ...describeJob(job),
        `Commit: ${commit}`,
        describeSize(size, limits),
        ...(await describeLines(baseCommit, commit, size, MOST_CHANGED_LINES)),
        "",
        ...describeChecks(change),
        ...describeReviews(change),
        ...(newIssues ? describeNewIssues(newIssues) : []),
        ...(firstFailure ? describeFirstFailure(firstFailure) : []),
        ...(note === undefined ? [] : ["", ...note.split("\n").slice(0, MOST_NOTE_LINES).map((line) => plainLine(line, 500))]),
      ].join("\n");
    },
  };
}
