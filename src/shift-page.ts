import type { Marks } from "./marks.ts";
import {
  ALREADY_SOLVED, APPROVE_COMMAND, APPROVE_HINT, countSolved, findNotSolved, isSolvedNow, NOT_SOLVED, questionsIn, stillToDo, tellPull, tellUndone, UNDONE, type NotSolved,
} from "./not-solved.ts";
import { MERGED, mergesFrom, tellMerge, type Merge } from "./merged.ts";
import { details, html, link, linkToAppShift, linkToIndex, linkToOtherShift, linkToStart, NOTHING, numberBox, reword, writePage, type Html, type SectionId } from "./html.ts";
import type { Job } from "./job.ts";
import { localClock, localDate, localTime, spokenDay, spokenTime, zoneOf } from "./local-time.ts";
import { duration, type DebtCount, type Span } from "./log-story.ts";
import type { Check, PullGroup } from "./pull-facts.ts";
import type { LeftOut, OpenPull, ReportFacts } from "./report-facts.ts";
import type { Paragraph } from "./report.ts";
import {
  describeChange, describeCheck, describeEnding, describeInShort, describeLength, describeRisks, describeSize, describeSteps, describeStill, findJob, fixedByOpen,
  GROUPS, headline, PULL_REQUEST, pullsIn, recommendation, statusOf, stepsToTake, tellFailing, tellFlaky, tellRebuild, tellSplit, UNDO, type Questions, type Rebuild, type Split,
} from "./sentences.ts";
import { describeOpinion, isTechnical, namesIn, nameWork, simplify, simplifyAll } from "./simple-words.ts";
import { describeSpent, dollars } from "./spending.ts";
import { count, oneLine } from "./text.ts";
import { wentWrong, type Trouble } from "./went-wrong.ts";

/** What comes after these many entries is folded, so that the page stays readable. */
const MOST_SHOWN = 10;
const MOST_CARDS = 5;
const MOST_NAMES = 20;

/** What a page knows beside the facts of its own shift. */
export interface PageView {
  /** The newest answers about what the page names, or undefined before the first check. */
  marks?: Marks | undefined;
  /** The folder of the newest shift, only on the page of an older one. */
  newest?: string | undefined;
  /** Only in the app: the buttons for a problem, by its job, or for an undone change, by the key of its answer. */
  app?: { buttonsFor: (about: { jobId: string } | { key: string }) => Html };
}

export const OPEN_APP = "Open NightShift to use the buttons and to see the newest state.";

/** The app has buttons where the saved pages name a command. */
const APP_WORDS = [
  ["Decide about it with the approve command.", "Decide about it with the buttons on its card."],
  [" To apply it, run the approve command.", ""],
  ["To apply it, run the approve command.", "Choose what to do."],
  ["To answer, run the approve command. Without a clear yes it is not made again.", "Without a clear yes it is not made again."],
  ["Run the approve command again when it suits you. It goes on with the unfinished work first.", "Press Solve now again when it suits you. It goes on with the unfinished work first."],
] as const;

const SIGNS: Record<Check["result"], string> = { good: "✓", bad: "✗", unsure: "!", unknown: "?" };

/** What is not known is as open as what is unsure, and only its sign differs. */
const COLOURS: Record<Check["result"], string> = { good: "good", bad: "bad", unsure: "unsure", unknown: "unsure" };

const SECTIONS: Record<PullGroup, SectionId> = { ready: "ready", look: "look", "not yet": "not-yet", close: "close" };

/** A list whose later entries are folded away. */
function folded(items: readonly Html[], write: (items: readonly Html[]) => Html, most = MOST_SHOWN): Html {
  const rest = items.slice(most);
  return html`${write(items.slice(0, most))}${rest.length === 0 ? NOTHING : details(`${rest.length} more`, write(rest))}`;
}

const bullets = (items: readonly Html[]): Html => folded(items, (some) => html`<ul>${some.map((item) => html`<li>${item}</li>`)}</ul>`);

function writeCheck(check: Check): Html {
  const { result } = check;
  const { name, words } = describeCheck(check);
  return html`<li class="${COLOURS[result]}"><span class="sign" aria-hidden="true">${SIGNS[result]}</span>${name}: ${words}</li>`;
}

/** What the first try failed on, and whether there was a second one. The change itself is in `report.md`. */
function describeFirstTry({ firstFailure, job }: OpenPull): string {
  if (firstFailure === null) {
    return "No failed first try is known.";
  }
  const { reason, secondTry } = firstFailure;
  const wasUseless = secondTry?.startsWith("Nothing, because it was rejected: ") === true;
  const second = wasUseless ? "A second try gave no usable change." : "A second try was made after that.";
  return `The first try did not work. ${simplify(reason, "job", namesIn(job))} ${secondTry === null ? "There was no second try, or it is not known." : second}`;
}

function writeDetails(pull: OpenPull): Html {
  const { review, reasons } = pull;
  const opinion = review === null ? "The AI reviewer has not looked at this version of the change." : describeOpinion(review.verdict, review.simple, review.reason);
  return details("Details", html`<p>${describeSize(pull.change)}</p><p>What could go wrong: ${describeRisks(pull).join(" ")}</p>${
    reasons.length === 0 ? NOTHING : html`<p>Every reason to look:</p><ul>${simplifyAll(reasons, "pull request").map((reason) => html`<li>${reason}</li>`)}</ul>`}<p>${
    opinion}</p><p>${describeFirstTry(pull)}</p>`);
}

function describePlace({ group }: OpenPull, place: number): string {
  if (group === "close") {
    return "Not in the merge order";
  }
  return group === "not yet" ? `Number ${place} in the merge order, but only once it is put right` : `Number ${place} in the merge order`;
}

/** The address of another pull request of the same project. */
const otherPull = (address: string, number: number): string => `${address.slice(0, address.lastIndexOf("/") + 1)}${number}`;

function writeNow(pull: OpenPull, { marks, newest }: PageView): Html {
  const told = tellPull(marks, pull.number);
  const small = html`<p>${link(pull.link, `Pull request ${pull.number}`)}</p>`;
  if (told?.isDone === true) {
    return html`<p><strong>${told.text}</strong>${told.by === undefined ? NOTHING : html` ${link(otherPull(pull.link, told.by), `Open pull request ${told.by}`)}`}</p>${small}`;
  }
  return html`<p>${newest === undefined ? "" : "Advice at that time: "}<strong>${recommendation(pull)}</strong></p>${
    told === undefined ? NOTHING : html`<p class="quiet">${told.text}</p>`}
<p>${link(pull.link, `Open pull request ${pull.number}`, "button")}</p>`;
}

/** What a person had to do with this work before. */
function writeEarlier({ approved, undone }: Job): Html {
  if (approved?.solution.kind === "again") {
    return html`<p>You undid this change on ${spokenDay(approved.solution.at)}, and then you asked for it again.</p>`;
  }
  return html`${approved === undefined ? NOTHING : html`<p>It was made from a solution that you approved.</p>`}${
    undone === undefined ? NOTHING : html`<p>You undid an earlier version of this update, ${undone.version}, on ${spokenDay(undone.at)}.</p>`}`;
}

function writeCard(pull: OpenPull, place: number, view: PageView): Html {
  const { what, why } = describeChange(pull.job);
  return html`<li class="card" id="pull-${pull.number}">
<p class="place">${describePlace(pull, place)}${pull.isFromEarlierNight ? ", from an earlier night" : ""}</p>
<h4>${what}</h4>
<p>${why}</p>
${writeEarlier(pull.job)}${writeNow(pull, view)}
<ul class="checks">${pull.checks.map(writeCheck)}</ul>
<p class="place">${describeInShort(pull)}</p>
${writeDetails(pull)}
</li>`;
}

function writeCards(facts: ReportFacts, view: PageView): Html {
  const { open, recheckedAt } = facts;
  if (open.length === 0) {
    return html`<p>There is no open pull request from NightShift, as far as it knows.</p>`;
  }
  const checked = recheckedAt === null ? "They were not checked again at the end of the shift." : `They were last checked at ${localTime(recheckedAt)}. Later changes are not in here.`;
  const orderNote = open.length > 1 ? " The cards are in the order in which to merge them, which NightShift tried out." : "";
  return html`<p>${checked}${orderNote}</p><p>${UNDO}</p>${GROUPS.map(({ group, name, meaning }) => {
    const pulls = pullsIn(facts, group);
    const cards = pulls.map((pull) => writeCard(pull, open.indexOf(pull) + 1, view));
    return pulls.length === 0 ? NOTHING : html`<h3 id="${SECTIONS[group]}">${name} (${pulls.length})</h3><p class="quiet">${meaning}</p>${
      folded(cards, (some) => html`<ol class="cards">${some}</ol>`, MOST_CARDS)}`;
  })}`;
}

const writeTrouble = ({ time, what, means, needsYou, act, jobId }: Trouble, { marks }: PageView): Html => (isSolvedNow(marks, jobId)
  ? html`<strong>${what}</strong><br>${ALREADY_SOLVED}`
  : html`${time === null ? "" : `${localTime(time)}: `}<strong>${what}</strong><br>${means}<br>${needsYou ? "This needs you: " : ""}${act}`);

/** That undone changes wait too. They are no trouble, so the number does not count them. */
const tellUndoneToo = (undone: number): string => (undone === 0 ? "" : `. ${count(undone, "undone change")} ${undone === 1 ? "needs" : "need"} you too`);

function writeWrong(facts: ReportFacts, view: PageView, questions: Questions): Html {
  const troubles = wentWrong(facts, questions.solutions);
  const unknown = facts.notKnown.length === 0 ? NOTHING : html`<p>Not known for this shift: ${facts.notKnown.join("; ")}.</p>`;
  if (troubles.length === 0) {
    return html`<p>NightShift noted nothing that went wrong.</p>${unknown}`;
  }
  const needs = troubles.filter(({ needsYou }) => needsYou).length;
  return html`<p>${count(troubles.length, "thing")} went wrong or took a wait. Of these, ${needs === 0 ? "none" : needs} need${needs === 1 ? "s" : ""} you${tellUndoneToo(questions.undone)}.</p>${unknown}${
    bullets(troubles.map((trouble) => writeTrouble(trouble, view)))}`;
}

function writeNotSolved(found: readonly NotSolved[], { app }: PageView): Html {
  const command = app === undefined ? html`<p>The approve command: <code>${APPROVE_COMMAND}</code><br>${APPROVE_HINT}</p>` : NOTHING;
  const cards = found.map(({ jobId, title, problem, suggestion, risk, note }) => html`<li class="card">
<h3>${title}</h3>
<p>The problem: ${problem}</p>
${suggestion === undefined ? NOTHING : html`<p>Suggested solution: ${suggestion}</p>`}${risk === undefined ? NOTHING : html`<p>What could go wrong: ${risk}</p>`}
<p><strong>${note}</strong></p>${app?.buttonsFor({ jobId }) ?? NOTHING}
</li>`);
  return found.length === 0 ? NOTHING : html`<h2>${NOT_SOLVED}</h2>
${found.some(({ canApprove }) => canApprove) ? command : NOTHING}${folded(cards, (some) => html`<ul class="plain-list">${some}</ul>`, MOST_CARDS)}`;
}

function writeMerge(merge: Merge, { marks, app }: PageView): Html {
  const { what, why, undone, files, commit, unknown, pull, undo } = tellMerge(merge, marks);
  const list = files.length === 0 ? NOTHING : html`<p>Changed files:</p><ul>${files.map((file) => html`<li>${file}</li>`)}</ul>`;
  const place = commit === undefined
    ? html`<p>${unknown ?? ""}</p>`
    : html`<p>${link(commit.link, "See exactly what changed")}</p><p>The commit to revert: ${link(commit.link, commit.short)}</p>`;
  return html`<li class="card">
<h3>${what}</h3>${undone === undefined ? NOTHING : html`<p><strong>${undone}</strong></p>`}
<p>${why}</p>
${list}${place}
<p>${link(pull.link, `Open pull request ${pull.number}`)}</p>
${undo.map((line) => html`<p>${line}</p>`)}${commit === undefined || undone !== undefined || app !== undefined ? NOTHING : details("Details", html`<p>For developers: <code>${commit.command}</code></p>`)}
</li>`;
}

function writeMerges(facts: ReportFacts, view: PageView): Html {
  const merges = facts.merges ?? mergesFrom(facts.merged);
  return merges.length === 0 ? NOTHING : html`<h2>${MERGED}</h2>
${folded(merges.map((merge) => writeMerge(merge, view)), (some) => html`<ul class="plain-list">${some}</ul>`, MOST_CARDS)}`;
}

/** Only on the newest page, because the questions are about now. */
function writeUndone({ marks, newest, app }: PageView): Html {
  const cards = newest === undefined ? tellUndone(marks).map(({ key, title, question, what, link: address, note }) => html`<li class="card">
<h3>${title}</h3>
<p>${question}</p><p>${what}</p><p>${link(address, "See the change that was undone")}</p>
<p><strong>${note}</strong></p>${app?.buttonsFor({ key }) ?? NOTHING}
</li>`) : [];
  return cards.length === 0 ? NOTHING : html`<h2>${UNDONE}</h2>
${app === undefined ? html`<p>The approve command: <code>${APPROVE_COMMAND}</code><br>${APPROVE_HINT}</p>` : NOTHING}${folded(cards, (some) => html`<ul class="plain-list">${some}</ul>`, MOST_CARDS)}`;
}

const LANES: { name: string; kinds: Span["kind"][]; style: string }[] = [
  { name: "Work", kinds: ["job"], style: "job" },
  { name: "Pauses", kinds: ["pause"], style: "still" },
  { name: "Restarts and times without a sign of life", kinds: ["restart", "gap"], style: "still" },
];
const LANE_HEIGHT = 44;
const BAR_HEIGHT = 16;
/** In percent of the night. The next job often starts in the same second, and two bars would look like one. */
const JOB_GAP = 0.6;
const SHORTEST_BAR = 0.4;

const LEGEND = html`<p class="quiet"><svg class="key" aria-hidden="true"><rect class="job" width="100%" height="16"/></svg>Work
<svg class="key" aria-hidden="true"><rect class="parked" y="8" width="100%" height="8"/></svg>Work given up without a pull request</p>`;

function writeBars({ timeline, record, lastSign, parked }: ReportFacts): Html {
  const [from, to] = [record.start, record.finishedAt ?? lastSign];
  const [start, length] = [Date.parse(from), Date.parse(to) - Date.parse(from)];
  if (!(length > 0)) {
    return NOTHING;
  }
  const percent = (time: string): number => Math.min(100, Math.max(0, ((Date.parse(time) - start) / length) * 100));
  // As `log-story.ts` names the part of the night in which a job came to its end.
  const parkedLabels = new Set(parked.map(({ state }) => `job ${state.job.id} (finished)`));
  const isParked = ({ kind, label }: Span): boolean => kind === "job" && parkedLabels.has(label);
  const bar = (span: Span, next: Span | undefined, y: number, style: string): Html => {
    const x = percent(span.start);
    const end = span.kind === "job" && next !== undefined ? Math.min(percent(span.end), percent(next.start) - JOB_GAP) : percent(span.end);
    const width = Math.max(SHORTEST_BAR, end - x).toFixed(2);
    // Half as high, so that it does not differ by its colour alone.
    const height = isParked(span) ? BAR_HEIGHT / 2 : BAR_HEIGHT;
    return html`<rect class="${isParked(span) ? "parked" : style}" x="${x.toFixed(2)}%" y="${y + BAR_HEIGHT - height}" width="${width}%" height="${height}"/>`;
  };
  const lanes = LANES.map(({ name, kinds, style }, index) => {
    const y = index * LANE_HEIGHT;
    const spans = timeline.filter(({ kind }) => kinds.includes(kind));
    return html`<text x="0" y="${y + 14}">${name}</text><rect class="track" x="0" y="${y + 20}" width="100%" height="${BAR_HEIGHT}"/>${
      spans.map((span, place) => bar(span, spans[place + 1], y + 20, style))}`;
  });
  return html`<svg role="img" aria-label="The night on one line of time. The list below tells what each part of it was.">${lanes}</svg>
<div class="ends"><span>${localTime(from)}</span><span>${localTime(to)}</span></div>
${LEGEND}`;
}

/** What is known now about a job of the night that was not solved then. */
function writeSince(job: Job | undefined, { finished }: ReportFacts, { marks }: PageView): Html {
  const merged = finished.find(({ state }) => state.job.id === job?.id && state.outcome === "merged")?.state.prNumber ?? null;
  const undone = merged === null ? undefined : marks?.pulls[merged]?.undone;
  if (undone !== undefined) {
    return html`<p>Since then: Undone on ${spokenTime(undone)}.</p>`;
  }
  const number = finished.find(({ state }) => state.job.id === job?.id && state.outcome !== "merged")?.state.prNumber ?? null;
  const told = number === null ? undefined : tellPull(marks, number);
  if (told?.isDone === true) {
    return html`<p>Since then: ${told.text}</p>`;
  }
  return isSolvedNow(marks, job?.id) ? html`<p>Since then: ${ALREADY_SOLVED}</p>` : NOTHING;
}

function writeJob(span: Span, facts: ReportFacts, view: PageView): Html {
  const job = findJob(span, facts);
  const { what, why } = job === undefined ? { what: "What this work was is not known.", why: "Not known." } : describeChange(job);
  const { word, rest } = describeEnding(span, facts);
  const ending = rest.map((part) => (typeof part === "string" ? html`${part}` : link(part.link ?? "", `pull request ${part.number}`)));
  const steps = describeSteps(span, facts);
  const list = steps === null
    ? html`<p>Its steps are not known.</p>`
    : html`<ol>${steps.map(({ time, text }) => html`<li>${localClock(time)} ${text}</li>`)}</ol>`;
  return html`<h3>${what}</h3><p>Why: ${why}</p><p><strong>${word}</strong>${ending}</p>${writeSince(job, facts, view)}${details("Details", list)}`;
}

function writeStill(span: Span): Html {
  const { what, means } = describeStill(span);
  return html`<h3>${what}</h3><p>${means}</p>`;
}

/** One part of the night. Its date is only there if the part before it started on another day. */
function writePart(span: Span, before: Span | undefined, facts: ReportFacts, view: PageView): Html {
  const day = localDate(span.start);
  const date = before !== undefined && localDate(before.start) === day ? "" : `${day} `;
  return html`<li><p class="quiet">${date}${localClock(span.start)} to ${localClock(span.end)}, ${describeLength(span)}</p>${
    span.kind === "job" ? writeJob(span, facts, view) : writeStill(span)}</li>`;
}

function writeTimeline(facts: ReportFacts, view: PageView): Html {
  const { timeline } = facts;
  if (timeline.length === 0) {
    return html`<p>When NightShift worked is not known, or there was no work: it noted no work, pause or restart.</p>`;
  }
  return html`${writeBars(facts)}
<ol class="story">${timeline.map((span, index) => writePart(span, timeline[index - 1], facts, view))}</ol>`;
}

const known = (value: number | null | undefined): string => (value === null || value === undefined ? "not known" : String(value));

function expected(now: number | null | undefined, fixed: number): string {
  return now === null || now === undefined ? `not known, ${fixed} fewer than now` : `${Math.max(0, now - fixed)} expected, ${fixed} fewer`;
}

function writeBoxes(facts: ReportFacts, questions: Questions): Html {
  const { debt: { end }, open, spent } = facts;
  const fixed = fixedByOpen(open);
  const troubles = wentWrong(facts, questions.solutions);
  const needs = troubles.filter(({ needsYou }) => needsYou).length;
  const debtBox = (name: string, now: number | null | undefined, fixes: number): Html =>
    numberBox("numbers", known(now), `${name} now. Expected after all merges: ${now === null || now === undefined ? `${fixes} fewer` : Math.max(0, now - fixes)}`);
  return html`<ul class="boxes">${GROUPS.map(({ group, name }) => {
    const { length } = pullsIn(facts, group);
    return length === 0 ? NOTHING : numberBox(SECTIONS[group], String(length), name);
  })}${numberBox("wrong", String(troubles.length), `Went wrong or took a wait. ${needs === 0 ? "None needs you" : `${needs} ${needs === 1 ? "needs" : "need"} you`}${tellUndoneToo(questions.undone)}`)}${
    debtBox("SonarQube issues", end?.openIssues, fixed.issues)}${debtBox("Vulnerable packages", end?.vulnerablePackages, fixed.packages)}${
    numberBox("numbers", dollars(spent.usd), `Estimated cost${spent.unknownRuns === 0 ? "" : `, without ${count(spent.unknownRuns, "run")} of unknown cost`}`)}</ul>`;
}

function writeNumbers({ debt: { start, end }, open, spent, sonarLink, project }: ReportFacts): Html {
  const fixed = fixedByOpen(open);
  const row = (name: string, read: (debt: DebtCount | undefined) => number | null | undefined, fixes: number): Html =>
    html`<tr><th scope="row">${name}</th><td>${known(read(start))}</td><td>${known(read(end))}</td><td>${expected(read(end), fixes)}</td></tr>`;
  const unknown = spent.unknownRuns === 0 ? "No run had an unknown cost." : `The cost of ${count(spent.unknownRuns, "run")} is not known.`;
  return html`<div class="scroll" tabindex="0" role="region" aria-label="Before and after"><table><caption>In the project itself, without the open pull requests</caption>
<thead><tr><th scope="col"></th><th scope="col">At the start</th><th scope="col">At the end</th><th scope="col">Once all open pull requests are merged</th></tr></thead>
<tbody>${row("Open SonarQube issues", (debt) => debt?.openIssues, fixed.issues)}${row("Vulnerable packages", (debt) => debt?.vulnerablePackages, fixed.packages)}</tbody></table></div>
<p>The AI cost ${describeSpent(spent)}. ${unknown}</p><p>${link(sonarLink, "Open the project on SonarQube Cloud")}</p>${project === undefined ? NOTHING : html`<p>${project.text}</p>`}`;
}

function writeLeftOut(leftOut: LeftOut[] | null): Html {
  if (leftOut === null) {
    return html`<p>What was left out is not known for this shift.</p>`;
  }
  // Different technical reasons can mean the same to the reader.
  const groups = new Map<string, (string | undefined)[]>();
  for (const { reason, names, titles = names } of leftOut) {
    const sentence = simplify(reason, "left out");
    groups.set(sentence, [...(groups.get(sentence) ?? []), ...titles.map(nameWork)]);
  }
  return leftOut.length === 0 ? html`<p>Nothing was left out.</p>` : bullets([...groups].map(([sentence, found]) => {
    const titles = found.filter((title) => title !== undefined);
    const left = found.length - Math.min(titles.length, MOST_NAMES);
    const list = html`<ul>${titles.slice(0, MOST_NAMES).map((title) => html`<li>${title}</li>`)}${left > 0 ? html`<li>and ${left} more</li>` : NOTHING}</ul>`;
    return html`${found.length}: ${sentence}${titles.length === 0 ? NOTHING : details("Which", list)}`;
  }));
}

function writeRebuild(rebuild: Rebuild): Html {
  const { word, before, pull, after } = tellRebuild(rebuild);
  const newer = pull === undefined ? NOTHING : link(pull.link, `pull request ${pull.number}`);
  return html`${link(rebuild.link, `Pull request ${rebuild.number}`)}, ${nameWork(rebuild.title) ?? "whose work has no name here"}: <strong>${word}</strong>${before}${newer}${after}`;
}

function writeSplit(split: Split): Html {
  const { word, after } = tellSplit(split);
  const place = split.link === null ? NOTHING : html`${link(split.link, `Pull request ${split.number}`)}, `;
  return html`${place}${nameWork(split.title) ?? "A group of updates"}: <strong>${word}</strong>${after}`;
}

function writeFlaky({ flaky }: ReportFacts): Html {
  return html`<p>${tellFlaky(flaky)}</p>${flaky.whyNone === null ? flaky.failing.map((one) => {
    const { word, after } = tellFailing(one);
    return html`<p>One part of the tests is <strong>${word}</strong>${after}</p>`;
  }) : NOTHING}`;
}

function writeHead(facts: ReportFacts): Html {
  const { record, lastSign, ranMs, finished } = facts;
  const end = statusOf(facts) === "finished" ? localTime(record.finishedAt ?? lastSign) : `not ended by itself, last sign of life ${localTime(lastSign)}`;
  return html`<p class="quiet">Start: ${localTime(record.start)}. End: ${end}. It ran for ${duration(ranMs)} and finished ${count(finished.length, "piece")} of work. Times are local (${zoneOf(record.start)}).</p>`;
}

/** The reporter is told to use simple words. If it did not, only `report.md` shows its paragraph. */
const writeParagraph = (paragraph: Paragraph): Html => ("text" in paragraph && !isTechnical(paragraph.text)
  ? html`<blockquote>${oneLine(paragraph.text, 1_000)}</blockquote>`
  : NOTHING);

/** That the report is old, and how much of it is solved since then. */
function writeNote(facts: ReportFacts, { marks, newest, app }: PageView): Html {
  const solved = countSolved(facts, marks);
  const old = newest === undefined ? NOTHING : html`This is an old report. Things may have changed since then. ${(app === undefined ? linkToOtherShift : linkToAppShift)(newest, "Open the newest report")}`;
  const between = newest === undefined || solved === undefined ? NOTHING : html`<br>`;
  return newest === undefined && solved === undefined ? NOTHING : html`<p class="note">${old}${between}${solved ?? ""}</p>`;
}

function writeChecked({ marks }: PageView): Html {
  if (marks === undefined) {
    return NOTHING;
  }
  const { checkedAt, triedAt } = marks;
  const last = checkedAt === null ? "It has not been checked yet what changed since then." : `Checked last at ${localTime(checkedAt)}.`;
  const failed = checkedAt === triedAt ? "" : ` The check at ${localTime(triedAt)} did not reach everything, so some of this is only what was known last.`;
  return html`<p class="quiet">${last}${failed}</p>`;
}

/** The page in pieces, each with a name, so that the app can bring one up to date and leave the others alone. */
function writePieces(facts: ReportFacts, paragraph: Paragraph, view: PageView): { head: Html; pieces: [id: string, body: Html][] } {
  const { rebuilds, splits, leftOut } = facts;
  const notSolved = findNotSolved(facts, view.marks);
  const questions = questionsIn(facts, view.marks, view.newest === undefined);
  const steps = stepsToTake(stillToDo(facts, view.marks), questions);
  const head = html`<p>${view.app === undefined ? linkToIndex("All shifts") : linkToStart("Back to the start page")}</p>
${view.app === undefined ? html`<p class="quiet">${OPEN_APP}</p>` : NOTHING}${writeNote(facts, view)}
<h1>NightShift report, ${localTime(facts.record.start)}</h1>
<p class="answer">${headline(facts, questions)}</p>
<p class="quiet">${PULL_REQUEST}</p>
${writeBoxes(facts, questions)}
${writeHead(facts)}${view.app === undefined ? writeChecked(view) : NOTHING}`;
  const pieces: [string, Html][] = [
    ["steps", html`<h2>${view.newest === undefined ? "What to do now" : "What to do then"}</h2>
<ol class="steps">${steps.map((step) => html`<li>${step}</li>`)}</ol>`],
    ["merges", writeMerges(facts, view)],
    ["words", writeParagraph(paragraph)],
    ["undone", writeUndone(view)],
    ["not-solved", writeNotSolved(notSolved, view)],
    ["open", html`<h2>The open pull requests</h2>
${writeCards(facts, view)}`],
    ["went-wrong", html`<h2 id="wrong">What went wrong</h2>
${writeWrong(facts, view, questions)}`],
    ["timeline", html`<h2>The night as a timeline</h2>
${writeTimeline(facts, view)}`],
    ["before-after", html`<h2 id="numbers">Before and after</h2>
${writeNumbers(facts)}`],
    ["left-out", html`<h2>Left out and why</h2>
${writeLeftOut(leftOut)}`],
    ["again", html`<h2>Tests that were run again</h2>
${writeFlaky(facts)}`],
    ["rebuilt", html`<h2>Rebuilt pull requests</h2>
${rebuilds.length === 0 ? html`<p>No pull request was made again or replaced by a newer version during this shift, as far as NightShift noted.</p>` : bullets(rebuilds.map(writeRebuild))}
${splits.length === 0 ? NOTHING : html`<h2>Groups that were split up</h2>${bullets(splits.map(writeSplit))}`}
<p>The technical details are in report.md in the same folder.</p>`],
  ];
  return { head, pieces };
}

/** One shift as a whole page, which works without the app and without a script. */
export function writeShiftPage(facts: ReportFacts, paragraph: Paragraph, view: PageView = {}): string {
  const { head, pieces } = writePieces(facts, paragraph, view);
  return writePage(`NightShift, ${localTime(facts.record.start)}`, html`<header>
${head}
</header>
<main>
${pieces.map(([, body]) => html`${body}
`)}</main>`);
}

/** The same page for the app, in pieces. */
export function writeShiftPieces(facts: ReportFacts, paragraph: Paragraph, view: PageView): [id: string, body: Html][] {
  const { head, pieces } = writePieces(facts, paragraph, view);
  return [["head", head] as [string, Html], ...pieces].map(([id, body]) => [id, reword(body, APP_WORDS)]);
}
