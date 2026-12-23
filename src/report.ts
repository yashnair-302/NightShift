import type { CommandCount } from "./flaky-check.ts";
import { updatesOf, type Job } from "./job.ts";
import { localTime, zoneOf } from "./local-time.ts";
import { duration, type DebtCount } from "./log-story.ts";
import type { Marks } from "./marks.ts";
import { MERGED, mergesFrom, tellMerge } from "./merged.ts";
import { APPROVE_COMMAND, APPROVE_HINT, findNotSolved, NOT_SOLVED, questionsIn, tellUndone, UNDONE, type NotSolved } from "./not-solved.ts";
import { needsDecision, type FinishedJob, type OpenPull, type ReportFacts } from "./report-facts.ts";
import { tellRestart } from "./restart.ts";
import { describeFailing, describeFlaky, describeRebuild, describeSplit, fixedByOpen, GROUPS, headline, listUpdates, NO_QUESTIONS, pullsIn, stepsToTake } from "./sentences.ts";
import { describeSpent, dollars } from "./spending.ts";
import { codeBlock, count, safeWords } from "./text.ts";
import { DECISION, LONGEST_PARK_REASON, meaningOf } from "./went-wrong.ts";

const MOST_LINES = 15;
const MOST_NAMES = 5;
const LONGEST_TITLE = 120;
const LONGEST_REASON = 220;
const LONGEST_CHANGE = 1_000;
/** Our own sentences hold short pieces of someone else's words, which are cut already. */
const LONGEST_SENTENCE = 4_000;
const MOST_FAILING = 5;

/** What became of the reporter's paragraph. */
export type Paragraph = { text: string } | { why: string };

/** A sentence of `sentences.ts` as Markdown, in which nothing from outside works as a mark, a mention or a link. */
export const sentence = (text: string): string => safeWords(text, LONGEST_SENTENCE);

/** Items 1 and 2 of the page, which `report.md` and the issue start with. */
export function writeAnswer(facts: ReportFacts, questions = NO_QUESTIONS): string[] {
  return [`**${sentence(headline(facts, questions))}**`, "", "## What to do now", "", ...stepsToTake(facts, questions).map((step, index) => `${index + 1}. ${sentence(step)}`)];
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

/** The same, and for a group every package with its old and new version. */
const describeWhole = (job: Job, link: string | null): string =>
  `${describeJob(job, link)}${job.package?.kind === "group" ? `, with ${sentence(listUpdates(updatesOf(job)))}` : ""}`;

function describeEnd({ record, stoppedBecause, guard, lastSign }: ReportFacts): string {
  if (record.finishedAt !== null) {
    return localTime(record.finishedAt);
  }
  return stoppedBecause === undefined
    ? `${guard?.is === "stopped" ? "a person stopped the shift" : "not recorded, because the shift still runs or was cut off"}; the last line in its log is from ${localTime(lastSign)}`
    : `stopped early at ${localTime(lastSign)}: ${reasonText(stoppedBecause)}`;
}

function glance(facts: ReportFacts): string[] {
  const { record, ranMs, finished, open, parked, merged, decided, spent, capReachedAt, isCapAssumed } = facts;
  const waiting = open.filter(({ isFromEarlierNight }) => !isFromEarlierNight).length;
  const earlier = open.length - waiting;
  const decisions = parked.filter(needsDecision).length;
  return bullets([
    `Start: ${localTime(record.start)}. End: ${describeEnd(facts)}. Planned end: ${localTime(record.end)}. Times are local (${zoneOf(record.start)}).`,
    `It ran for ${duration(ranMs)}.`,
    ...(facts.project === undefined ? [] : [sentence(facts.project.text)]),
    `${count(finished.length, "job")} done: ${waiting} waiting for you, ${parked.length} parked${
      decisions === 0 ? "" : ` (${decisions} of them ${decisions === 1 ? "needs" : "need"} your decision)`}, ${merged.length} merged by the crew${
      decided.length === 0 ? "" : `, ${decided.length} already decided by a person`}.${
      earlier === 0 ? "" : ` From earlier nights, ${count(earlier, "pull request")} may still wait for you.`}`,
    `The models cost ${describeSpent(spent)}.`,
    ...(capReachedAt === null ? [] : [`The spending cap was reached at ${localTime(capReachedAt)}, so no new job started after that.${
      isCapAssumed ? " A part of the amount was assumed, for the runs with cost unknown." : ""}`]),
  ]);
}

const describeSecond = (secondTry: string | null): string => (secondTry === null ? "" : `; the second try changed: ${safeWords(secondTry, LONGEST_CHANGE)}`);

/** What the pages leave out: why the Skeptic approved it, and what failed before the second try. The reasons to look name the rest. */
function describeTechnical({ review, firstFailure }: OpenPull): string {
  const cause = firstFailure?.brief?.cause ?? "";
  return [
    review?.verdict === "approve" ? `; the Skeptic, an AI model, approved it: ${reasonText(review.reason)}` : "",
    firstFailure === null ? "" : `; first ${reasonText(firstFailure.reason)}${describeSecond(firstFailure.secondTry)}`,
    cause === "" ? "" : `; the babysitter, an AI model, saw as cause: ${reasonText(cause)}`,
  ].join("");
}

function describeOpen(pull: OpenPull): string {
  const { job, link, reasons, isFromEarlierNight } = pull;
  const why = reasons.length === 0 ? "" : `: ${reasons.map(reasonText).join("; ")}`;
  return `${describeWhole(job, link)}${isFromEarlierNight ? ", from an earlier night" : ""}${job.approved === undefined ? "" : ", made from a solution that you approved"}${why}${describeTechnical(pull)}`;
}

const describeParked = ({ state }: FinishedJob): string =>
  `${describeWhole(state.job, null)}: ${safeWords(state.parkReason ?? "no reason was saved", LONGEST_PARK_REASON)}`;

function needsYou(facts: ReportFacts): string[] {
  const { open, parked, damaged, recheckedAt } = facts;
  if (open.length + parked.length + damaged.length === 0) {
    return ["Nothing needs you."];
  }
  const group = (name: string, lines: readonly string[]) => (lines.length === 0 ? [] : [`**${name}**`, "", ...foldRest(lines.map((line) => `- ${line}`)), ""]);
  return [
    ...(open.length === 0 ? [] : [
      recheckedAt === null ? "The pull requests were not checked again at the end." : `The pull requests were checked again at ${localTime(recheckedAt)}.`, "",
    ]),
    ...GROUPS.flatMap(({ group: one, name }) => group(name, pullsIn(facts, one).map(describeOpen))),
    ...group("Needs your decision, without a pull request", parked.filter(needsDecision).map((one) => `${describeParked(one)} *${DECISION.act}*`)),
    ...group("Parked without a pull request", parked.filter((one) => !needsDecision(one)).map(describeParked)),
    ...group("Held back, with a file that cannot be read", damaged.map(({ jobId, reason }) => `\`${safeWords(jobId, LONGEST_TITLE)}\`: ${reasonText(reason)}`)),
  ].slice(0, -1);
}

function mergeOrder({ open, mergeOrder: tries }: ReportFacts): string[] {
  // Those that can be closed come last in `open` and were not tried.
  const lines = tries.map(({ result, problem }, index) => {
    const { job, link } = open[index]!;
    const note = problem === null ? "" : `, because ${reasonText(problem)}`;
    return `${index + 1}. ${describeJob(job, link)}: ${result === "clean" ? "no conflict" : result}${note}`;
  });
  return [
    "The ones that are ready to merge come first. Tried with git on the base branch as the shift last saw it. One with a conflict is left out of the tries after it.", "",
    ...foldRest(lines),
  ];
}

function describeSecondTry({ state, link }: FinishedJob): string {
  const { reason, brief, secondTry } = state.firstFailure!;
  const cause = brief === null ? "" : `; the babysitter, an AI model, saw as cause: ${reasonText(brief.cause)}`;
  return `${describeJob(state.job, link)}: first ${reasonText(reason)}${cause}; result: every check passed, ${
    state.outcome === "merged" ? "merged" : "the pull request waits for a person"}${describeSecond(secondTry)}`;
}

const known = (value: number | null | undefined): string => (value === null || value === undefined ? "not known" : String(value));
const timeOf = (debt: DebtCount | undefined): string => (debt === undefined ? "not read" : localTime(debt.time));

/** One line for each group that did not pass. */
export function writeSplits({ splits }: ReportFacts): string[] {
  return splits.map((split) => {
    const { word, after } = describeSplit(split);
    const place = split.link === null ? "" : `[pull request ${split.number}](${split.link}) `;
    return `- ${place}${safeWords(split.title, LONGEST_TITLE)} (\`${split.jobId}\`): **${word}**${sentence(after)}`;
  });
}

/** One line for each conflicting or outdated pull request. */
export function writeRebuilds({ rebuilds }: ReportFacts): string[] {
  return rebuilds.map((rebuild) => {
    const { word, before, job, pull, after } = describeRebuild(rebuild);
    const name = job === undefined ? "" : `\`${job}\``;
    const newer = pull === undefined ? "" : `[pull request ${pull.number}](${pull.link})`;
    // `sentence` would drop the spaces at the edges, which are our own.
    const end = after.startsWith(" ") ? ` ${sentence(after)}` : sentence(after);
    return `- [pull request ${rebuild.number}](${rebuild.link}) ${safeWords(rebuild.title, LONGEST_TITLE)}: **${word}**${before}${name}${newer}${end}`;
  });
}

function writeFailing(failing: CommandCount): string[] {
  const { command, word, after, output } = describeFailing(failing);
  return ["", `${sentence(command)} is **${word}**${after}`, "", codeBlock(output)];
}

function writeFlaky({ flaky }: ReportFacts): string[] {
  const failing = flaky.whyNone === null ? flaky.failing : [];
  const left = failing.length - MOST_FAILING;
  return [
    sentence(describeFlaky(flaky)),
    ...failing.slice(0, MOST_FAILING).flatMap(writeFailing),
    ...(left > 0 ? ["", `And ${count(left, "more command")} that failed.`] : []),
  ];
}

function writeLeftOut({ leftOut }: ReportFacts): string[] {
  if (leftOut === null) {
    return ["What was left out is not known for this shift."];
  }
  return leftOut.length === 0 ? ["Nothing was left out."] : bullets(leftOut.map(({ reason, names }) => {
    const left = names.length - MOST_NAMES;
    const shown = names.slice(0, MOST_NAMES).map((name) => safeWords(name, LONGEST_TITLE)).join(", ");
    return `${names.length}: ${reasonText(reason)} (${shown}${left > 0 ? ` and ${left} more` : ""})`;
  }));
}

function numbers({ debt, open, roles, finished, jobMs, project }: ReportFacts): string[] {
  const { start, end } = debt;
  const fixes = fixedByOpen(open);
  return [
    `| | Start (${timeOf(start)}) | End (${timeOf(end)}) | Fixed once you merge the open pull requests |`,
    "| --- | --- | --- | --- |",
    `| Open SonarQube issues | ${known(start?.openIssues)} | ${known(end?.openIssues)} | ${fixes.issues} |`,
    `| Vulnerable packages | ${known(start?.vulnerablePackages)} | ${known(end?.vulnerablePackages)} | ${fixes.packages} |`,
    "",
    ...(project?.hasNpm === false ? [] : ["npm is asked at most once an hour for the same commit, so its number at the end can be up to an hour old.", ""]),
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

function writeNotSolved(found: readonly NotSolved[]): string[] {
  const command = found.some(({ canApprove }) => canApprove) ? [`The approve command: \`${APPROVE_COMMAND}\`. ${APPROVE_HINT}`, ""] : [];
  return found.length === 0 ? [] : [...command, ...foldRest(found.map(({ jobId, title, problem, suggestion, risk, note }) => [
    `- **${sentence(title)}** (\`${jobId}\`)`,
    `  - The problem: ${sentence(problem)}`,
    ...(suggestion === undefined ? [] : [`  - Suggested solution: ${sentence(suggestion)}`]),
    ...(risk === undefined ? [] : [`  - What could go wrong: ${sentence(risk)}`]),
    `  - ${sentence(note)}`,
  ].join("\n")))];
}

/** A link of our own making. Its address comes from code, and its words are safe. */
const linkTo = (address: string, label: string): string => `[${label}](${address})`;

function writeMerges(facts: ReportFacts, marks: Marks | undefined): string[] {
  return foldRest((facts.merges ?? mergesFrom(facts.merged)).map((merge) => {
    const { what, why, undone, files, commit, unknown, pull, undo } = tellMerge(merge, marks);
    return [
      `- **${sentence(what)}**${undone === undefined ? "" : ` **${undone}**`}`,
      `  ${sentence(why)}`,
      ...files.map((file) => `  - ${sentence(file)}`),
      ...(commit === undefined ? [] : [`  - ${linkTo(commit.link, "See exactly what changed")}`, `  - The commit to revert: ${linkTo(commit.link, commit.short)}`]),
      ...(unknown === undefined ? [] : [`  - ${unknown}`]),
      `  - ${linkTo(pull.link, `Open pull request ${pull.number}`)}`,
      ...undo.map((line) => `  - ${sentence(line)}`),
      ...(commit === undefined || undone !== undefined ? [] : [`  - Details: \`${commit.command}\``]),
    ].join("\n");
  }));
}

const writeUndone = (marks: Marks | undefined): string[] => foldRest(tellUndone(marks).map(({ title, question, what, link, note }) => [
  `- **${sentence(title)}**`, `  - ${sentence(question)}`, `  - ${sentence(what)}`, `  - ${linkTo(link, "See the change that was undone")}`, `  - ${sentence(note)}`,
].join("\n")));

/** The whole report as Markdown. */
export function writeMarkdown(facts: ReportFacts, paragraph: Paragraph, marks?: Marks): string {
  const notSolved = findNotSolved(facts, marks);
  const { open, merged, decided, rejected, secondTry, troubles } = facts;
  const mergedLines = [
    ...merged.map(({ state, link }) => `${describeWhole(state.job, link)}: ${reasonText(state.undo ?? "how to undo it was not saved")}`),
    ...decided.map(({ job, link, how }) => `${describeWhole(job, link)}: ${how} by a person`),
  ];
  const sections: [string, string[]][] = [
    [UNDONE, writeUndone(marks)],
    [NOT_SOLVED, writeNotSolved(notSolved)],
    ["At a glance", glance(facts)],
    ["Needs you", needsYou(facts)],
    ["Merge in this order", open.length === 0 ? [] : mergeOrder(facts)],
    [merged.length === 0 && decided.length > 0 ? "Decided by a person" : "Merged", bullets(mergedLines)],
    ["Rebuilt pull requests", foldRest(writeRebuilds(facts))],
    ["Groups that were split up", foldRest(writeSplits(facts))],
    ["Rejected", rejected.length === 0 ? ["No change was refused by a rule in code or by the Skeptic."] : bullets(rejected.map(({ jobId, title, attempt, by, reason }) =>
      `${safeWords(title, LONGEST_TITLE)} (\`${jobId}\`), try ${attempt}, by ${by}: ${reasonText(reason)}`))],
    ["Fixed on the second try", secondTry.length === 0 ? ["None."] : bullets(secondTry.map(describeSecondTry))],
    ["Went wrong", troubles.length === 0 ? ["Nothing went wrong."] : bullets(troubles.map(({ time, kind, text, restart }) => {
      const { means, act } = meaningOf(kind);
      return `${localTime(time)}: ${restart === undefined ? "" : `${sentence(tellRestart(restart))} `}${reasonText(text)}. *${means} ${act}*`;
    }))],
    ["Flaky tests", writeFlaky(facts)],
    ["Left out", writeLeftOut(facts)],
    ["Numbers", numbers(facts)],
  ];
  const merges = writeMerges(facts, marks);
  return [
    `# NightShift report, ${localTime(facts.record.start)}`,
    "",
    ...writeAnswer(facts, questionsIn(facts, marks)),
    "",
    ...(merges.length === 0 ? [] : [`## ${MERGED}`, "", ...merges, ""]),
    ...describeParagraph(paragraph),
    ...sections.filter(([, lines]) => lines.length > 0).flatMap(([name, lines]) => ["", `## ${name}`, "", ...lines]),
    "",
  ].join("\n");
}
