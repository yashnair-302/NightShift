import type { CommandCount } from "./flaky-check.ts";
import type { Job } from "./job.ts";
import { duration, type DebtCount } from "./log-story.ts";
import { isReady, type FinishedJob, type OpenPull, type ReportFacts } from "./report-facts.ts";
import { describeSpent, dollars } from "./spending.ts";
import { codeBlock, count, plainLine, safeWords } from "./text.ts";

const MOST_LINES = 15;
const MOST_NAMES = 5;
const LONGEST_TITLE = 120;
const LONGEST_REASON = 220;
const MOST_FAILING = 5;
const MOST_OUTPUT_LINES = 15;

/** What became of the reporter's paragraph. */
export type Paragraph = { text: string } | { why: string };

const two = (value: number): string => String(value).padStart(2, "0");

/** Local time, as in "2026-12-22 22:00". */
export function localTime(time: string): string {
  const date = new Date(time);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

function zoneOf(time: string): string {
  const minutes = -new Date(time).getTimezoneOffset();
  const size = Math.abs(minutes);
  return `UTC${minutes < 0 ? "-" : "+"}${two(Math.floor(size / 60))}:${two(size % 60)}`;
}

const reasonText = (reason: string): string => safeWords(reason, LONGEST_REASON);

/** A list that stays short enough for one page. */
function bullets(lines: readonly string[]): string[] {
  const left = lines.length - MOST_LINES;
  return [...lines.slice(0, MOST_LINES).map((line) => `- ${line}`), ...(left > 0 ? [`- and ${left} more`] : [])];
}

/** Every line, for what a person must act on. Those after the first ones are folded, so that the page stays short. */
function foldRest(lines: readonly string[]): string[] {
  const rest = lines.slice(MOST_LINES);
  return [
    ...lines.slice(0, MOST_LINES),
    // The empty lines make GitHub read what is inside as Markdown.
    ...(rest.length === 0 ? [] : ["", "<details>", `<summary>${rest.length} more</summary>`, "", ...rest, "", "</details>"]),
  ];
}

function describeJob({ id, title }: Job, link: string | null): string {
  const place = link === null ? "" : `[pull request ${link.slice(link.lastIndexOf("/") + 1)}](${link}) `;
  return `${place}${safeWords(title, LONGEST_TITLE)} (\`${id}\`)`;
}

function describeEnd({ record, stoppedBecause, lastSign }: ReportFacts): string {
  if (record.finishedAt !== null) {
    return localTime(record.finishedAt);
  }
  return stoppedBecause === undefined
    ? `not recorded, because the shift still runs or was cut off; the last line in its log is from ${localTime(lastSign)}`
    : `stopped early at ${localTime(lastSign)}: ${reasonText(stoppedBecause)}`;
}

function glance(facts: ReportFacts): string[] {
  const { record, ranMs, finished, open, parked, merged, decided, spent, capReachedAt, isCapAssumed } = facts;
  const waiting = open.filter(({ isFromEarlierNight }) => !isFromEarlierNight).length;
  const earlier = open.length - waiting;
  return bullets([
    `Start: ${localTime(record.start)}. End: ${describeEnd(facts)}. Planned end: ${localTime(record.end)}. Times are local (${zoneOf(record.start)}).`,
    `It ran for ${duration(ranMs)}.`,
    `${count(finished.length, "job")} done: ${waiting} waiting for you, ${parked.length} parked, ${merged.length} merged by the crew${
      decided.length === 0 ? "" : `, ${decided.length} already decided by a person`}.${
      earlier === 0 ? "" : ` From earlier nights, ${count(earlier, "pull request")} may still wait for you.`}`,
    `The models cost ${describeSpent(spent)}.`,
    ...(capReachedAt === null ? [] : [`The spending cap was reached at ${localTime(capReachedAt)}, so no new job started after that.${
      isCapAssumed ? " A part of the amount was assumed, for the runs with cost unknown." : ""}`]),
  ]);
}

function describeOpen({ job, link, reasons, isFromEarlierNight }: OpenPull): string {
  const why = reasons.length === 0 ? "" : `: ${reasons.map(reasonText).join("; ")}`;
  return `${describeJob(job, link)}${isFromEarlierNight ? ", from an earlier night" : ""}${why}`;
}

function needsYou({ open, parked, damaged, recheckedAt }: ReportFacts): string[] {
  if (open.length + parked.length + damaged.length === 0) {
    return ["Nothing needs you."];
  }
  const group = (name: string, lines: readonly string[]) => (lines.length === 0 ? [] : [`**${name}**`, "", ...foldRest(lines.map((line) => `- ${line}`)), ""]);
  return [
    ...(open.length === 0 ? [] : [
      recheckedAt === null ? "The pull requests were not checked again at the end." : `The pull requests were checked again at ${localTime(recheckedAt)}.`, "",
    ]),
    ...group("Ready to merge", open.filter(isReady).map(describeOpen)),
    ...group("Look first", open.filter((pull) => !isReady(pull)).map(describeOpen)),
    ...group("Parked without a pull request", parked.map(({ state }) => `${describeJob(state.job, null)}: ${reasonText(state.parkReason ?? "no reason was saved")}`)),
    ...group("Held back, with a file that cannot be read", damaged.map(({ jobId, reason }) => `\`${safeWords(jobId, LONGEST_TITLE)}\`: ${reasonText(reason)}`)),
  ].slice(0, -1);
}

function mergeOrder({ open, mergeOrder: tries }: ReportFacts): string[] {
  const lines = open.map(({ job, link }, index) => {
    const { result, problem } = tries[index]!;
    const note = problem === null ? "" : `, because ${reasonText(problem)}`;
    return `${index + 1}. ${describeJob(job, link)}: ${result === "clean" ? "no conflict" : result}${note}`;
  });
  return [
    "The ones that are ready to merge come first. Tried with git on the base branch as the shift last saw it. One with a conflict is left out of the tries after it.", "",
    ...foldRest(lines),
  ];
}

function describeSecondTry({ state, link }: FinishedJob): string {
  const { reason, brief } = state.firstFailure!;
  const cause = brief === null ? "" : `; the babysitter, an AI model, saw as cause: ${reasonText(brief.cause)}`;
  return `${describeJob(state.job, link)}: first ${reasonText(reason)}${cause}; result: every check passed, ${
    state.outcome === "merged" ? "merged" : "the pull request waits for a person"}`;
}

const known = (value: number | null | undefined): string => (value === null || value === undefined ? "not known" : String(value));
const timeOf = (debt: DebtCount | undefined): string => (debt === undefined ? "not read" : localTime(debt.time));

/** What the open pull requests fix, as their jobs say. */
export function fixedByOpen(open: readonly OpenPull[]): { issues: number; packages: number } {
  const vulnerable = ({ package: change }: Job): number => {
    if (change?.kind === "lockfile") {
      return change.packages.length;
    }
    return change === undefined || change.vulnerability === null ? 0 : 1;
  };
  const counted = open.filter(({ isRebuilt }) => !isRebuilt);
  return {
    issues: counted.reduce((sum, { job }) => sum + (job.issues?.length ?? 0), 0),
    packages: counted.reduce((sum, { job }) => sum + vulnerable(job), 0),
  };
}

/** One line for each conflicting pull request. */
function describeRebuilds({ rebuilds }: ReportFacts): string[] {
  return rebuilds.map(({ outcome, number, newJobId, newNumber, why, title, link, newLink }) => {
    const texts = {
      planned: `**rebuilt** as job \`${newJobId}\`, which has not finished, so this one stays open`,
      replaced: `**replaced** by [pull request ${newNumber}](${newLink}) and closed`,
      kept: `**rebuilt** as job \`${newJobId}\`, but this one stays open: ${reasonText(why ?? "")}`,
      fixed: "**already fixed**: the scouts no longer find its work, so you can close it",
      left: `**not possible**: ${reasonText(why ?? "")}`,
    };
    return `- [pull request ${number}](${link}) ${safeWords(title, LONGEST_TITLE)}: ${texts[outcome]}`;
  });
}

function describeFailing({ command, commit, passed, failed, failures }: CommandCount): string[] {
  const kind = passed > 0 ? "is **flaky**" : "is **broken**, because it never passed";
  const output = (failures.at(-1)?.text ?? "(no output was saved)").split("\n");
  const end = output.length > MOST_OUTPUT_LINES ? [output[0]!, "[...]", ...output.slice(-MOST_OUTPUT_LINES)] : output;
  return [
    "",
    `${safeWords(command.join(" "), LONGEST_TITLE)} ${kind}: on base commit ${commit.slice(0, 10)} it passed ${count(passed, "time")} and failed ${count(failed, "time")}, counted over all shifts. The end of its latest failure:`,
    "",
    codeBlock(end.map((line) => plainLine(line)).join("\n")),
  ];
}

function describeFlaky({ flaky }: ReportFacts): string[] {
  const { checks, commits, failing, whyNone, lost } = flaky;
  if (whyNone !== null) {
    return [`No flaky test check ran to its end: ${safeWords(whyNone, 600)}.`];
  }
  const noResult = lost === 0 ? "" : ` ${count(lost, "more check")} gave no result.`;
  const runs = `The same tests ran again ${count(checks, "time")} on ${count(commits, "unchanged base commit")}, while there was nothing else to do. These are repeated runs and not jobs.${noResult}`;
  if (failing.length === 0) {
    return [`${runs} Every test command passed each time.`];
  }
  const left = failing.length - MOST_FAILING;
  return [runs, ...failing.slice(0, MOST_FAILING).flatMap(describeFailing), ...(left > 0 ? ["", `And ${count(left, "more command")} that failed.`] : [])];
}

function numbers({ debt, open, roles, finished, jobMs }: ReportFacts): string[] {
  const { start, end } = debt;
  const fixes = fixedByOpen(open);
  return [
    `| | Start (${timeOf(start)}) | End (${timeOf(end)}) | Fixed once you merge the open pull requests |`,
    "| --- | --- | --- | --- |",
    `| Open SonarQube issues | ${known(start?.openIssues)} | ${known(end?.openIssues)} | ${fixes.issues} |`,
    `| Vulnerable packages | ${known(start?.vulnerablePackages)} | ${known(end?.vulnerablePackages)} | ${fixes.packages} |`,
    "",
    "npm is asked at most once an hour for the same commit, so its number at the end can be up to an hour old.",
    "",
    ...(roles.length === 0 ? ["No model was asked."] : [
      "| Role | Runs | Input tokens | Output tokens | Estimated cost at list prices |",
      "| --- | --- | --- | --- | --- |",
      ...roles.map(({ role, runs, inputTokens, outputTokens, runsWithoutTokens, spent }) => {
        const missing = runsWithoutTokens === 0 ? "" : ` (${runsWithoutTokens} without a count)`;
        const unknown = spent.unknownRuns === 0 ? "" : `, ${spent.unknownRuns} with cost unknown`;
        return `| ${safeWords(role, 40)} | ${runs}${missing} | ${inputTokens} | ${outputTokens} | ${dollars(spent.usd)}${unknown} |`;
      }),
    ]),
    "",
    finished.length === 0 ? "No job ended, so there is no average time per job." : `Average time per job, with its pauses: ${duration(jobMs / finished.length)}.`,
  ];
}

function describeParagraph(paragraph: Paragraph): string[] {
  return "text" in paragraph
    ? [`> ${safeWords(paragraph.text, 1_000)}`, ">", "> *Written by the reporter, an AI model. Code wrote everything else.*"]
    : [`*There is no paragraph by the reporter, an AI model: ${reasonText(paragraph.why)}*`];
}

/** The whole report as Markdown. */
export function writeMarkdown(facts: ReportFacts, paragraph: Paragraph): string {
  const { open, merged, decided, rejected, secondTry, troubles, leftOut } = facts;
  const mergedLines = [
    ...merged.map(({ state, link }) => `${describeJob(state.job, link)}: ${reasonText(state.undo ?? "how to undo it was not saved")}`),
    ...decided.map(({ job, link, how }) => `${describeJob(job, link)}: ${how} by a person`),
  ];
  const sections: [string, string[]][] = [
    ["At a glance", glance(facts)],
    ["Needs you", needsYou(facts)],
    ["Merge in this order", open.length === 0 ? [] : mergeOrder(facts)],
    [merged.length === 0 && decided.length > 0 ? "Decided by a person" : "Merged", bullets(mergedLines)],
    ["Rebuilt pull requests", foldRest(describeRebuilds(facts))],
    ["Rejected", rejected.length === 0 ? ["No change was refused by a rule in code or by the Skeptic."] : bullets(rejected.map(({ jobId, title, attempt, by, reason }) =>
      `${safeWords(title, LONGEST_TITLE)} (\`${jobId}\`), try ${attempt}, by ${by}: ${reasonText(reason)}`))],
    ["Fixed on the second try", secondTry.length === 0 ? ["None."] : bullets(secondTry.map(describeSecondTry))],
    ["Went wrong", troubles.length === 0 ? ["Nothing went wrong."] : bullets(troubles.map(({ time, text }) => `${localTime(time)}: ${reasonText(text)}`))],
    ["Flaky tests", describeFlaky(facts)],
    ["Left out", leftOut.length === 0 ? ["Nothing was left out."] : bullets(leftOut.map(({ reason, names }) => {
      const left = names.length - MOST_NAMES;
      const shown = names.slice(0, MOST_NAMES).map((name) => safeWords(name, LONGEST_TITLE)).join(", ");
      return `${names.length}: ${reasonText(reason)} (${shown}${left > 0 ? ` and ${left} more` : ""})`;
    }))],
    ["Numbers", numbers(facts)],
  ];
  return [
    `# NightShift report, ${localTime(facts.record.start)}`,
    "",
    ...describeParagraph(paragraph),
    ...sections.filter(([, lines]) => lines.length > 0).flatMap(([name, lines]) => ["", `## ${name}`, "", ...lines]),
    "",
  ].join("\n");
}
