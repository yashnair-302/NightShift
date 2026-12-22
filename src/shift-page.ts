import { details, html, link, linkToIndex, NOTHING, numberBox, writePage, type Html, type SectionId } from "./html.ts";
import { localTime, zoneOf } from "./local-time.ts";
import { duration, type DebtCount, type Span } from "./log-story.ts";
import type { Check, PullGroup } from "./pull-facts.ts";
import type { LeftOut, OpenPull, ReportFacts } from "./report-facts.ts";
import type { Paragraph } from "./report.ts";
import {
  describeChange, describeFailing, describeFlaky, describeInShort, describeRebuild, describeRisks, describeSize, describeSplit, fixedByOpen, GLOSSARY, GROUPS,
  headline, pullsIn, recommendation, statusOf, stepsToTake, UNDO, type Rebuild, type Split,
} from "./sentences.ts";
import { describeSpent, dollars } from "./spending.ts";
import { count, oneLine } from "./text.ts";
import { wentWrong, type Trouble } from "./went-wrong.ts";

/** What comes after these many entries is folded, so that the page stays readable. */
const MOST_SHOWN = 10;
const MOST_CARDS = 5;
const MOST_NAMES = 20;
const LONGEST_TEXT = 600;

const SIGNS: Record<Check["result"], string> = { good: "✓", bad: "✗", unsure: "!", unknown: "?" };

/** What is not known is as open as what is unsure, and only its sign differs. */
const COLOURS: Record<Check["result"], string> = { good: "good", bad: "bad", unsure: "unsure", unknown: "unsure" };

const SECTIONS: Record<PullGroup, SectionId> = { ready: "ready", look: "look", "not yet": "not-yet", close: "close" };

const said = (text: string): string => oneLine(text, LONGEST_TEXT);

/** A list whose later entries are folded away. */
function folded(items: readonly Html[], write: (items: readonly Html[]) => Html, most = MOST_SHOWN): Html {
  const rest = items.slice(most);
  return html`${write(items.slice(0, most))}${rest.length === 0 ? NOTHING : details(`${rest.length} more`, write(rest))}`;
}

const bullets = (items: readonly Html[]): Html => folded(items, (some) => html`<ul>${some.map((item) => html`<li>${item}</li>`)}</ul>`);

function writeCheck({ name, result, words }: Check): Html {
  return html`<li class="${COLOURS[result]}"><span class="sign" aria-hidden="true">${SIGNS[result]}</span>${name}: ${said(words)}</li>`;
}

function writeDetails(pull: OpenPull): Html {
  const { job, review, firstFailure, reasons, commit } = pull;
  const opinion = review === null
    ? html`<p>The Skeptic said nothing about this commit.</p>`
    : html`<p>The words of the Skeptic, an AI model, about this commit:</p><blockquote>${said(review.reason) || "(none)"}</blockquote>`;
  const facts = review === null || review.facts.length === 0 ? NOTHING : html`<p>What code found:</p>${bullets(review.facts.map((fact) => html`${said(fact)}`))}`;
  const advice = firstFailure?.brief?.cause ?? "";
  const failure = firstFailure === null
    ? html`<p>No failed first try is saved.</p>`
    : html`<p>What failed first: ${said(firstFailure.reason)}</p>${
      advice === "" ? NOTHING : html`<p>The likely cause, in the words of the babysitter, an AI model: ${said(advice)}</p>`}<p>What the second try changed:</p><pre>${
      (firstFailure.secondTry ?? "There was no second try, or it is not known.").split("\n").map((line) => `${oneLine(line, 300)}\n`)}</pre>`;
  return details("Details", html`<p>${describeSize(pull.change)}</p><p>What could go wrong: ${describeRisks(pull).join(" ")}</p><p>Job: <code>${job.id}</code>. Commit that the crew checked: <code>${commit ?? "not known"}</code></p>${
    reasons.length === 0 ? NOTHING : html`<p>Every reason to look:</p><ul>${reasons.map((reason) => html`<li>${said(reason)}</li>`)}</ul>`}${opinion}${facts}${failure}`);
}

function describePlace({ group }: OpenPull, place: number): string {
  if (group === "close") {
    return "Not in the merge order";
  }
  return group === "not yet" ? `Number ${place} in the merge order, but only once it is put right` : `Number ${place} in the merge order`;
}

function writeCard(pull: OpenPull, place: number): Html {
  const { what, why } = describeChange(pull.job);
  return html`<li class="card" id="pull-${pull.number}">
<p class="place">${describePlace(pull, place)}${pull.isFromEarlierNight ? ", from an earlier night" : ""}</p>
<h4>${what}</h4>
<p>${why}</p>
<p><strong>${recommendation(pull)}</strong></p>
<ul class="checks">${pull.checks.map(writeCheck)}</ul>
<p class="place">${describeInShort(pull)}</p>
<p>${link(pull.link, `Open pull request ${pull.number}`, "button")}</p>
${writeDetails(pull)}
</li>`;
}

function writeCards(facts: ReportFacts): Html {
  const { open, recheckedAt } = facts;
  if (open.length === 0) {
    return html`<p>There is no open pull request from the crew, as far as its files say.</p>`;
  }
  const checked = recheckedAt === null ? "They were not checked again at the end of the shift." : `They were last checked at ${localTime(recheckedAt)}. Later changes are not in here.`;
  const orderNote = open.length > 1 ? " The cards are in the order in which to merge them, which NightShift tried with git." : "";
  return html`<p>${checked}${orderNote}</p><p>${UNDO}</p>${GROUPS.map(({ group, name, meaning }) => {
    const pulls = pullsIn(facts, group);
    const cards = pulls.map((pull) => writeCard(pull, open.indexOf(pull) + 1));
    return pulls.length === 0 ? NOTHING : html`<h3 id="${SECTIONS[group]}">${name} (${pulls.length})</h3><p class="quiet">${meaning}</p>${
      folded(cards, (some) => html`<ol class="cards">${some}</ol>`, MOST_CARDS)}`;
  })}`;
}

const writeTrouble = ({ time, what, means, needsYou, act }: Trouble): Html =>
  html`${time === null ? "" : `${localTime(time)}: `}<strong>${what}</strong><br>${means}<br>${needsYou ? "This needs you: " : ""}${act}`;

function writeWrong(facts: ReportFacts): Html {
  const troubles = wentWrong(facts);
  const unknown = facts.notKnown.length === 0 ? NOTHING : html`<p>Not known for this shift: ${facts.notKnown.join("; ")}.</p>`;
  if (troubles.length === 0) {
    return html`<p>The log names nothing that went wrong.</p>${unknown}`;
  }
  const needs = troubles.filter(({ needsYou }) => needsYou).length;
  return html`<p>${count(troubles.length, "thing")} went wrong or took a wait. Of these, ${needs === 0 ? "none" : needs} need${needs === 1 ? "s" : ""} you.</p>${unknown}${
    bullets(troubles.map(writeTrouble))}`;
}

const LANES: { name: string; kinds: Span["kind"][]; style: string }[] = [
  { name: "Jobs", kinds: ["job"], style: "job" },
  { name: "Pauses", kinds: ["pause"], style: "still" },
  { name: "Restarts and gaps in the log", kinds: ["restart", "gap"], style: "still" },
];
const LANE_HEIGHT = 44;
const BAR_HEIGHT = 16;
/** In percent of the night. The next job often starts in the same second, and two bars would look like one. */
const JOB_GAP = 0.6;
const SHORTEST_BAR = 0.4;

const LEGEND = html`<p class="quiet"><svg class="key" aria-hidden="true"><rect class="job" width="100%" height="16"/></svg>Job
<svg class="key" aria-hidden="true"><rect class="parked" y="8" width="100%" height="8"/></svg>Job parked without a pull request</p>`;

function writeTimeline({ timeline, record, lastSign, parked }: ReportFacts): Html {
  const [from, to] = [record.start, record.finishedAt ?? lastSign];
  const [start, length] = [Date.parse(from), Date.parse(to) - Date.parse(from)];
  if (timeline.length === 0 || !(length > 0)) {
    return html`<p>When the jobs ran is not known, or no job ran: the log of this shift names no job, pause, restart or gap.</p>`;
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
  const rows = timeline.map((span) => {
    const { kind, start: first, end, label } = span;
    return html`<tr><td>${kind}</td><td>${localTime(first)}</td><td>${localTime(end)}</td><td>${duration(Date.parse(end) - Date.parse(first))}</td><td>${said(label)}${
      isParked(span) ? ", parked without a pull request" : ""}</td></tr>`;
  });
  return html`<svg role="img" aria-label="The night on one line of time. The table below holds the same.">${lanes}</svg>
<div class="ends"><span>${localTime(from)}</span><span>${localTime(to)}</span></div>
${LEGEND}
${details("The same as a table", html`<div class="scroll" tabindex="0" role="region" aria-label="The night as a table"><table><caption>Jobs, pauses, restarts and gaps, by their start</caption>
<thead><tr><th scope="col">What</th><th scope="col">From</th><th scope="col">To</th><th scope="col">Length</th><th scope="col">Which</th></tr></thead><tbody>${rows}</tbody></table></div>`)}`;
}

const known = (value: number | null | undefined): string => (value === null || value === undefined ? "not known" : String(value));

function expected(now: number | null | undefined, fixed: number): string {
  return now === null || now === undefined ? `not known, ${fixed} fewer than now` : `${Math.max(0, now - fixed)} expected, ${fixed} fewer`;
}

function writeBoxes(facts: ReportFacts): Html {
  const { debt: { end }, open, spent } = facts;
  const fixed = fixedByOpen(open);
  const troubles = wentWrong(facts);
  const needs = troubles.filter(({ needsYou }) => needsYou).length;
  const debtBox = (name: string, now: number | null | undefined, fixes: number): Html =>
    numberBox("numbers", known(now), `${name} now. Expected after all merges: ${now === null || now === undefined ? `${fixes} fewer` : Math.max(0, now - fixes)}`);
  return html`<ul class="boxes">${GROUPS.map(({ group, name }) => {
    const { length } = pullsIn(facts, group);
    return length === 0 ? NOTHING : numberBox(SECTIONS[group], String(length), name);
  })}${numberBox("wrong", String(troubles.length), `Went wrong or took a wait. ${needs === 0 ? "None needs you" : `${needs} ${needs === 1 ? "needs" : "need"} you`}`)}${
    debtBox("SonarQube issues", end?.openIssues, fixed.issues)}${debtBox("Vulnerable packages", end?.vulnerablePackages, fixed.packages)}${
    numberBox("numbers", dollars(spent.usd), `Estimated cost${spent.unknownRuns === 0 ? "" : `, without ${count(spent.unknownRuns, "run")} of unknown cost`}`)}</ul>`;
}

function writeNumbers({ debt: { start, end }, open, spent, sonarLink }: ReportFacts): Html {
  const fixed = fixedByOpen(open);
  const row = (name: string, read: (debt: DebtCount | undefined) => number | null | undefined, fixes: number): Html =>
    html`<tr><th scope="row">${name}</th><td>${known(read(start))}</td><td>${known(read(end))}</td><td>${expected(read(end), fixes)}</td></tr>`;
  const unknown = spent.unknownRuns === 0 ? "No run had an unknown cost." : `The cost of ${count(spent.unknownRuns, "run")} is not known.`;
  return html`<div class="scroll" tabindex="0" role="region" aria-label="Before and after"><table><caption>In the base branch of the project</caption>
<thead><tr><th scope="col"></th><th scope="col">At the start</th><th scope="col">At the end</th><th scope="col">Once all open pull requests are merged</th></tr></thead>
<tbody>${row("Open SonarQube issues", (debt) => debt?.openIssues, fixed.issues)}${row("Vulnerable packages", (debt) => debt?.vulnerablePackages, fixed.packages)}</tbody></table></div>
<p>The models cost ${describeSpent(spent)}. ${unknown}</p><p>${link(sonarLink, "Open the project on SonarQube Cloud")}</p>`;
}

function writeLeftOut(leftOut: LeftOut[] | null): Html {
  if (leftOut === null) {
    return html`<p>What was left out is not known for this shift.</p>`;
  }
  return leftOut.length === 0 ? html`<p>Nothing was left out.</p>` : bullets(leftOut.map(({ reason, names }) => {
    const left = names.length - MOST_NAMES;
    return html`${names.length}: ${said(reason)}${details("Which", html`<ul>${names.slice(0, MOST_NAMES).map((name) => html`<li>${said(name)}</li>`)}${
      left > 0 ? html`<li>and ${left} more</li>` : NOTHING}</ul>`)}`;
  }));
}

function writeRebuild(rebuild: Rebuild): Html {
  const { word, before, job, pull, after } = describeRebuild(rebuild);
  const name = job === undefined ? NOTHING : html`<code>${job}</code>`;
  const newer = pull === undefined ? NOTHING : link(pull.link, `pull request ${pull.number}`);
  return html`${link(rebuild.link, `Pull request ${rebuild.number}`)}, ${said(rebuild.title)}: <strong>${word}</strong>${before}${name}${newer}${after}`;
}

function writeSplit(split: Split): Html {
  const { word, after } = describeSplit(split);
  const place = split.link === null ? NOTHING : html`${link(split.link, `Pull request ${split.number}`)}, `;
  return html`${place}${said(split.title)}: <strong>${word}</strong>${after}`;
}

function writeFlaky({ flaky }: ReportFacts): Html {
  return html`<p>${describeFlaky(flaky)}</p>${flaky.whyNone === null ? flaky.failing.map((one) => {
    const { command, word, after, output } = describeFailing(one);
    return html`<p><code>${command}</code> is <strong>${word}</strong>${after}</p><pre>${output}</pre>`;
  }) : NOTHING}`;
}

function writeHead(facts: ReportFacts): Html {
  const { record, lastSign, ranMs, finished } = facts;
  const end = statusOf(facts) === "finished" ? localTime(record.finishedAt ?? lastSign) : `not ended by itself, last sign of life ${localTime(lastSign)}`;
  return html`<p class="quiet">Start: ${localTime(record.start)}. End: ${end}. It ran for ${duration(ranMs)} and finished ${count(finished.length, "job")}. Times are local (${zoneOf(record.start)}).</p>`;
}

const writeParagraph = (paragraph: Paragraph): Html => ("text" in paragraph
  ? html`<blockquote>${oneLine(paragraph.text, 1_000)}</blockquote><p class="quiet">Written by the reporter, an AI model. Code wrote everything else, apart from words that are marked.</p>`
  : NOTHING);

/** One shift as a whole page. */
export function writeShiftPage(facts: ReportFacts, paragraph: Paragraph): string {
  const { rebuilds, splits, leftOut } = facts;
  return writePage(`NightShift, ${localTime(facts.record.start)}`, html`<header>
<p>${linkToIndex("All shifts")}</p>
<h1>NightShift report, ${localTime(facts.record.start)}</h1>
<p class="answer">${headline(facts)}</p>
${writeBoxes(facts)}
${writeHead(facts)}
</header>
<main>
<h2>What to do now</h2>
<ol class="steps">${stepsToTake(facts).map((step) => html`<li>${step}</li>`)}</ol>
${writeParagraph(paragraph)}
<h2>The open pull requests</h2>
${writeCards(facts)}
<h2 id="wrong">What went wrong</h2>
${writeWrong(facts)}
<h2>The night as a timeline</h2>
${writeTimeline(facts)}
<h2 id="numbers">Before and after</h2>
${writeNumbers(facts)}
<h2>Left out and why</h2>
${writeLeftOut(leftOut)}
<h2>Flaky tests</h2>
${writeFlaky(facts)}
<h2>Rebuilt pull requests</h2>
${rebuilds.length === 0 ? html`<p>The log names no pull request that conflicted or was replaced by a newer version during this shift.</p>` : bullets(rebuilds.map(writeRebuild))}
${splits.length === 0 ? NOTHING : html`<h2>Groups that were split up</h2>${bullets(splits.map(writeSplit))}`}
<h2>What the words mean</h2>
<dl>${GLOSSARY.map(([word, meaning]) => html`<dt>${word}</dt><dd>${meaning}</dd>`)}</dl>
</main>`);
}
