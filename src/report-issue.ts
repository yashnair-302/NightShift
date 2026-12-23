import type { GitHub, Issue } from "./github.ts";
import { localTime } from "./local-time.ts";
import type { OpenPull, ReportFacts } from "./report-facts.ts";
import { sentence, writeAnswer } from "./report.ts";
import {
  describeChange, describeCheck, describeRisks, describeSize, GROUPS, NO_QUESTIONS, PULL_REQUEST, pullsIn, recommendation, tellRebuild, tellSplit,
  type Questions,
} from "./sentences.ts";
import type { ShiftRecord } from "./shift-record.ts";
import { nameWork } from "./simple-words.ts";
import type { Patiently } from "./temporary-problem.ts";
import { wentWrong } from "./went-wrong.ts";

/** GitHub takes at most 65,536 characters. */
const LONGEST_BODY = 60_000;

/** Invisible in the issue. It tells the crew's own issue about one shift from every other one. */
const markerOf = ({ folder, start }: ShiftRecord): string => `<!-- nightshift-report ${folder} ${start} -->`;

export const issueTitle = ({ record }: ReportFacts): string => `NightShift report, ${localTime(record.start)}`;

function writePull(pull: OpenPull): string {
  const { what, why } = describeChange(pull.job);
  const checks = pull.checks.map(describeCheck).map(({ name, words }) => `${name}: ${words}`).join("; ");
  return [
    `- [pull request ${pull.number}](${pull.link}): ${sentence(what)} ${sentence(why)}`,
    `  **${sentence(recommendation(pull))}**`,
    `  ${sentence(`${checks}. ${describeSize(pull.change)} What could go wrong: ${describeRisks(pull).join(" ")}`)}`,
  ].join("\n");
}

const section = (name: string, lines: readonly string[]): string[] => (lines.length === 0 ? [] : [`## ${name}`, ...lines]);

const writeRebuilds = ({ rebuilds }: ReportFacts): string[] => rebuilds.map((rebuild) => {
  const { word, before, pull, after } = tellRebuild(rebuild);
  const newer = pull === undefined ? "" : `[pull request ${pull.number}](${pull.link})`;
  return `- [pull request ${rebuild.number}](${rebuild.link}) ${sentence(nameWork(rebuild.title) ?? "")}: **${word}**${before}${newer}${after.startsWith(" ") ? " " : ""}${sentence(after)}`;
});

const writeSplits = ({ splits }: ReportFacts): string[] => splits.map((split) => {
  const { word, after } = tellSplit(split);
  const place = split.link === null ? "" : `[pull request ${split.number}](${split.link}) `;
  return `- ${place}${sentence(nameWork(split.title) ?? "A group of updates")}: **${word}**${sentence(after)}`;
});

/** Items 1 to 4 of the shift's page as Markdown, and what became of replaced pull requests and of groups. */
export function writeIssue(facts: ReportFacts, questions = NO_QUESTIONS): string {
  const troubles = wentWrong(facts, questions.solutions);
  const blocks = [
    markerOf(facts.record),
    writeAnswer(facts, questions).join("\n"),
    PULL_REQUEST,
    "## The open pull requests",
    ...(facts.open.length === 0 ? ["There is none from NightShift."] : []),
    ...GROUPS.flatMap(({ group, name }) => {
      const pulls = pullsIn(facts, group);
      return pulls.length === 0 ? [] : [`### ${name} (${pulls.length})`, ...pulls.map(writePull)];
    }),
    ...section("Rebuilt pull requests", writeRebuilds(facts)),
    ...section("Groups that were split up", writeSplits(facts)),
    "## What went wrong",
    ...(troubles.length === 0 ? ["NightShift noted nothing that went wrong."] : []),
    ...troubles.map(({ time, what, means, needsYou, act }) =>
      `- ${time === null ? "" : `${localTime(time)}: `}**${sentence(what)}** ${means} ${needsYou ? "This needs you: " : ""}${act}`),
    "The technical details are in report.md in the shift's folder.",
  ];
  const shown: string[] = [];
  let length = 0;
  for (const block of blocks) {
    length += block.length + 2;
    if (length > LONGEST_BODY) {
      shown.push("The rest does not fit here. It is in the shift's own report.");
      break;
    }
    shown.push(block);
  }
  return `${shown.join("\n\n")}\n`;
}

export interface IssueOptions {
  github: Pick<GitHub, "login" | "issues" | "openIssue" | "editIssue">;
  patiently: Patiently;
  /** Whether the shift's own issue gets the newest text if it is there and still open. */
  mayUpdate: boolean;
  /** What waits for an answer, as the shift's own page tells it. */
  questions?: Questions;
}

/**
 * Makes sure that the shift has exactly one issue, and says what it did. It looks before every try, because the answer
 * to an earlier one may have been lost. Only an issue of the signed-in user that starts with the shift's marker counts.
 */
export function ensureIssue(facts: ReportFacts, { github, patiently, mayUpdate, questions = NO_QUESTIONS }: IssueOptions): Promise<string> {
  const marker = markerOf(facts.record);
  const body = writeIssue(facts, questions);
  const isOwn = (login: string, issue: Issue): boolean => issue.author?.toLowerCase() === login.toLowerCase() && issue.body.startsWith(marker);
  return patiently(async () => {
    const login = await github.login();
    const own = (await github.issues(login, facts.record.start)).find((issue) => isOwn(login, issue));
    if (own === undefined) {
      return `opened issue ${(await github.openIssue({ title: issueTitle(facts), body })).number}`;
    }
    if (!mayUpdate || !own.isOpen || own.body.trim() === body.trim()) {
      return `issue ${own.number} is already there`;
    }
    await github.editIssue(own.number, body);
    return `updated issue ${own.number}`;
  });
}
