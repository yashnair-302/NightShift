import { isSmall, type ChangeReader, type ChangeSize, type FileChange, type SizeLimits } from "./diff.ts";
import type { CheckResults, Job } from "./job.ts";
import type { Summaries } from "./ports.ts";
import { plainLine } from "./text.ts";

const MOST_CHANGED_LINES = 60;
const MOST_ISSUES = 20;
const MOST_NOTE_LINES = 15;
const NONE = "000000";
/** Every number is limited, so the pattern cannot become slow. */
const HUNK = /^@@ -(\d{1,9})(?:,(\d{1,9}))? \+(\d{1,9})(?:,(\d{1,9}))? @@/;

export interface SummaryOptions {
  changes: ChangeReader;
  limits: SizeLimits;
  /** False while the skeptic is a stand-in, so that the summary does not claim a review. */
  hasRealSkeptic: boolean;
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

function describeJob({ id, title, file, rule, issues = [] }: Job): string[] {
  const left = issues.length - MOST_ISSUES;
  return [
    `Job: ${plainLine(title)} (${id})`,
    ...(file === undefined ? [] : [`File: ${plainLine(file)}`]),
    ...(rule === undefined ? [] : [`Rule: ${plainLine(rule)}`]),
    ...(issues.length === 0 ? [] : ["Issues it fixes:"]),
    ...issues.slice(0, MOST_ISSUES).map(({ line, message }) => `- ${line === null ? "whole file" : `line ${line}`}: ${plainLine(message)}`),
    ...(left > 0 ? [`- and ${left} more`] : []),
  ];
}

function describeSize(size: ChangeSize, limits: SizeLimits): string {
  const { files, added, removed } = size;
  const limit = `the limit of ${count(limits.maxMergeFiles, "file")} and ${count(limits.maxMergeLines, "changed line")}`;
  const verdict = isSmall(size, limits) ? `Small: within ${limit}.` : `Large: over ${limit}, or not a text file.`;
  return `Size: ${count(files, "file")}, ${count(removed, "line")} removed, ${count(added, "line")} added. ${verdict}`;
}

function describeChecks({ tests, skeptic, gate, others }: CheckResults, hasRealSkeptic: boolean): string[] {
  const waiting = "no result yet";
  return [
    "Checks:",
    `- Tests in the container: ${tests ?? waiting}`,
    `- Skeptic: ${hasRealSkeptic ? skeptic ?? waiting : "not built yet, so nobody reviewed this change"}`,
    `- SonarQube quality gate: ${gate ?? waiting}`,
    `- Other GitHub checks: ${others ?? waiting}`,
  ];
}

export function createSummaries({ changes, limits, hasRealSkeptic }: SummaryOptions): Summaries {
  const describeLines = async (from: string, to: string, size: ChangeSize): Promise<string[]> => {
    const shown: string[] = [];
    let room = MOST_CHANGED_LINES;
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
    const left = size.added + size.removed - MOST_CHANGED_LINES;
    return left > 0 ? [...shown, `(${count(left, "more changed line")} left out)`] : shown;
  };

  return {
    async write({ job, baseCommit, commit, checks }, note) {
      const size = await changes.size(baseCommit, commit);
      return [
        ...describeJob(job),
        `Commit: ${commit}`,
        describeSize(size, limits),
        ...(await describeLines(baseCommit, commit, size)),
        "",
        ...describeChecks(checks, hasRealSkeptic),
        ...(note === undefined ? [] : ["", ...note.split("\n").slice(0, MOST_NOTE_LINES).map((line) => plainLine(line, 500))]),
      ].join("\n");
    },
  };
}
