import { html, linkToShift, writePage, type Html } from "./html.ts";
import { localTime } from "./local-time.ts";
import { duration } from "./log-story.ts";
import { needsDecision, type ReportFacts } from "./report-facts.ts";
import { headline, PULL_REQUEST, type Questions } from "./sentences.ts";
import { OPEN_APP } from "./shift-page.ts";
import { count } from "./text.ts";
import { wentWrong } from "./went-wrong.ts";

/** One shift in the list. Without facts, its folder could not be read. */
export interface ListedShift {
  folder: string;
  facts: ReportFacts | undefined;
  /** What waits for an answer, as the shift's own page tells it. */
  questions?: Questions;
}

function writeShift({ folder, facts, questions }: ListedShift): Html {
  if (facts === undefined) {
    return html`<li class="card"><h2>${folder}</h2><p>What happened in this shift is not known, because its files cannot be read.</p></li>`;
  }
  const { record, ranMs, finished, parked, merged } = facts;
  const troubles = wentWrong(facts).length;
  const givenUp = parked.filter((one) => !needsDecision(one)).length;
  return html`<li class="card"><h2>${linkToShift(folder, localTime(record.start))}</h2>
<p>${headline(facts, questions)}</p>
<p class="quiet">Ran for ${duration(ranMs)}. ${count(finished.length, "piece")} of work done, ${givenUp} given up without a pull request, ${merged.length} merged by NightShift, ${
    count(troubles, "thing")} under "What went wrong".</p></li>`;
}

/** All shifts, in the order in which they are given. */
export function writeIndexPage(shifts: readonly ListedShift[]): string {
  return writePage("NightShift, all shifts", html`<header>
<h1>NightShift, all shifts</h1>
<p class="answer">${shifts.length === 0 ? "There is no shift yet." : `${count(shifts.length, "shift")}, the newest first.`}</p>
<p class="quiet">${OPEN_APP}</p>
<p class="quiet">${PULL_REQUEST}</p>
<p class="quiet">Each line says how things stood when that shift was last looked at. The newest shift knows best which pull requests are still open.</p>
</header>
<main>
<ul class="plain-list">${shifts.map(writeShift)}</ul>
<p>The technical details of each shift are in report.md in its folder.</p>
</main>`);
}
